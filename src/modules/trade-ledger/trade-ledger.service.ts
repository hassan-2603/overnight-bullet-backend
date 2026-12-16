import { ExitReason, IndexSymbol, OptionType, TradeLedgerRow } from '../../shared/types';
import { store } from '../../database/store';
import { marketDataService } from '../market-data/market-data.service';

export interface TradeLedgerQuery {
  page?: number;
  pageSize?: number;
  index?: 'ALL' | IndexSymbol;
  optionType?: 'ALL' | OptionType;
  exitReason?: 'ALL' | ExitReason;
  outcome?: 'ALL' | 'WIN' | 'LOSS';
  search?: string;
  startDate?: string;
  endDate?: string;
  sortBy?: keyof TradeLedgerRow;
  sortDir?: 'asc' | 'desc';
  source?: 'ALL' | 'HISTORICAL_REPORT' | 'PAPER' | 'LIVE';
}

export class TradeLedgerService {
  public listTrades(query: TradeLedgerQuery = {}) {
    const state = store.getState();
    const historical = store.simulateHistoricalTrades();
    let rows: TradeLedgerRow[] = [...state.liveTrades, ...historical];

    if (query.index && query.index !== 'ALL') {
      rows = rows.filter((r) => r.index === query.index);
    }
    if (query.optionType && query.optionType !== 'ALL') {
      rows = rows.filter((r) => r.optionType === query.optionType);
    }
    if (query.exitReason && query.exitReason !== 'ALL') {
      rows = rows.filter((r) => r.exitReason === query.exitReason);
    }
    if (query.outcome === 'WIN') {
      rows = rows.filter((r) => r.netPnl > 0);
    } else if (query.outcome === 'LOSS') {
      rows = rows.filter((r) => r.netPnl <= 0);
    }
    if (query.source && query.source !== 'ALL') {
      rows = rows.filter((r) => r.executionSource === query.source);
    }
    if (query.startDate) {
      rows = rows.filter((r) => r.tradingDate >= query.startDate!);
    }
    if (query.endDate) {
      rows = rows.filter((r) => r.tradingDate <= query.endDate!);
    }
    if (query.search && query.search.trim()) {
      const q = query.search.trim().toLowerCase();
      rows = rows.filter(
        (r) =>
          r.optionContract.toLowerCase().includes(q) ||
          r.tradingDate.includes(q) ||
          r.exitDate.includes(q) ||
          r.expiry.includes(q) ||
          r.index.toLowerCase().includes(q) ||
          r.exitReason.toLowerCase().includes(q)
      );
    }

    const sortBy = query.sortBy || 'tradingDate';
    const sortDir = query.sortDir || 'desc';
    rows.sort((a, b) => {
      const av = a[sortBy];
      const bv = b[sortBy];
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === 'number' && typeof bv === 'number') {
        return sortDir === 'asc' ? av - bv : bv - av;
      }
      return sortDir === 'asc'
        ? String(av).localeCompare(String(bv))
        : String(bv).localeCompare(String(av));
    });

    const total = rows.length;
    const pageSize = Math.min(200, Math.max(1, Number(query.pageSize) || 25));
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(totalPages, Math.max(1, Number(query.page) || 1));
    const start = (page - 1) * pageSize;
    const items = rows.slice(start, start + pageSize);

    const summary = {
      totalTrades: total,
      winningTrades: rows.filter((r) => r.netPnl > 0).length,
      losingTrades: rows.filter((r) => r.netPnl <= 0).length,
      totalGrossPnl: Number(rows.reduce((s, r) => s + r.grossPnl, 0).toFixed(2)),
      totalCharges: Number(rows.reduce((s, r) => s + r.totalCharges, 0).toFixed(2)),
      totalNetPnl: Number(rows.reduce((s, r) => s + r.netPnl, 0).toFixed(2)),
    };

    return {
      items,
      pagination: { page, pageSize, total, totalPages },
      summary,
    };
  }

  public getTradeDetails(tradeId: string) {
    const state = store.getState();
    const all = [...state.liveTrades, ...store.simulateHistoricalTrades()];
    const trade = all.find((t) => t.id === tradeId);
    if (!trade) return null;

    const chart = marketDataService.getTradeChartData(tradeId);
    const matchingOrders = state.orders.filter(
      (o) => o.contractSymbol.includes(String(trade.strike)) && o.index === trade.index
    );

    return {
      trade,
      chart,
      orders: matchingOrders,
      skippedDays: store.getSkippedDays(),
    };
  }
}

export const tradeLedgerService = new TradeLedgerService();
