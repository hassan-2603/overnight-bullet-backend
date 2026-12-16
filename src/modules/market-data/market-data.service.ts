import { IndexSymbol, TradeChartData } from '../../shared/types';
import { STRATEGY_CONSTANTS } from '../../shared/constants';
import { store } from '../../database/store';
import { expandDayCandles } from '../../database/report-parser';

export interface IndexSignalQuote {
  index: IndexSymbol;
  tradingDate: string;
  open0915: number;
  close1519: number;
  source: string;
}

export class MarketDataService {
  private connected = true;
  private liveQuotes = new Map<string, number>();

  public isConnected(): boolean {
    return this.connected;
  }

  public setConnected(connected: boolean): void {
    this.connected = connected;
  }

  public setSimulatedOptionQuote(contractSymbol: string, premium: number): void {
    this.liveQuotes.set(contractSymbol, Number(premium.toFixed(2)));
  }

  public getOptionPremium(contractSymbol: string, index: IndexSymbol): number | null {
    if (this.liveQuotes.has(contractSymbol)) {
      return this.liveQuotes.get(contractSymbol)!;
    }
    // Fallback to latest historical median/sample premium only for preview estimations
    const trades = store.getRawHistoricalTrades().filter((t) => t.ix === index);
    if (!trades.length) return null;
    return trades[trades.length - 1].v[0].in;
  }

  public getSamplePreviewPremium(index: IndexSymbol): number {
    const trades = store.getRawHistoricalTrades().filter((t) => t.ix === index);
    if (!trades.length) return index === 'NIFTY' ? 120 : 380;
    const premiums = trades.map((t) => t.v[0].in).sort((a, b) => a - b);
    return premiums[Math.floor(premiums.length / 2)];
  }

  /**
   * Reads real 09:15 open and 15:19 close from stored 1-minute index candles.
   * Returns null if candles are missing (never fabricates values).
   */
  public getSignalQuoteFromCandles(index: IndexSymbol, tradingDate: string): IndexSignalQuote | null {
    const day = store.getIndexDayCandles(index, tradingDate);
    if (!day) return null;
    const open0915 = day.o[0];
    // 15:19 is minuteIndex 364 (09:15 + 364m = 15:19)
    const close1519 = day.c[364] ?? day.c[360];
    if (open0915 == null || close1519 == null) return null;
    return {
      index,
      tradingDate,
      open0915,
      close1519,
      source: day.src || 'fyers',
    };
  }

  /**
   * Builds the exact two-session 1-minute candlestick chart payload for a trade.
   * Strictly matches trade.index (NIFTY or SENSEX) and NEVER fabricates missing candles.
   */
  public getTradeChartData(tradeId: string): TradeChartData | null {
    const allTrades = [
      ...store.getState().liveTrades,
      ...store.simulateHistoricalTrades(),
    ];
    const trade = allTrades.find((t) => t.id === tradeId);
    if (!trade) return null;

    const entryRaw = store.getIndexDayCandles(trade.index, trade.tradingDate);
    const exitRaw = store.getIndexDayCandles(trade.index, trade.exitDate);

    const entrySession = expandDayCandles(
      trade.tradingDate,
      entryRaw,
      STRATEGY_CONSTANTS.ENTRY_SESSION_MINUTES
    );
    const exitSession = expandDayCandles(
      trade.exitDate,
      exitRaw,
      STRATEGY_CONSTANTS.EXIT_SESSION_MINUTES
    );

    let dataWarning: string | null = null;
    if (!entrySession.complete && !exitSession.complete) {
      dataWarning = `Historical 1-minute ${trade.index} index candles are unavailable for ${trade.tradingDate} and ${trade.exitDate}. No fabricated candles are shown.`;
    } else if (!entrySession.complete) {
      dataWarning = `Entry session (${trade.tradingDate}) 1-minute ${trade.index} candles are unavailable.`;
    } else if (!exitSession.complete) {
      dataWarning = `Next-day exit session (${trade.exitDate}) 1-minute ${trade.index} candles are unavailable.`;
    } else if (trade.tradingDate >= '2026-08-03') {
      dataWarning =
        'Note: From 3 Aug 2026 in the source dataset, index values stop updating after 15:15 while options continue trading, so the 15:20 signal uses the last available index close.';
    }

    const settings = store.getState().settings;

    return {
      tradeId: trade.id,
      index: trade.index,
      entryDate: trade.tradingDate,
      exitDate: trade.exitDate,
      optionContract: trade.optionContract,
      optionType: trade.optionType,
      strike: trade.strike,
      expiry: trade.expiry,
      entryTimeIst: trade.entryTimeIst,
      exitTimeIst: trade.exitTimeIst,
      entryPremium: trade.buyingPremium,
      stopLossPremium: trade.stopLossPremium,
      stopLossPct: settings.stopLossPct,
      exitPremium: trade.sellingPremium,
      exitReason: trade.exitReason,
      points: trade.optionPoints,
      dayOpenIndex: trade.dayOpenPrice,
      signalSpotIndex: trade.indexSpotPrice,
      entrySession: {
        date: trade.tradingDate,
        source: entrySession.source,
        complete: entrySession.complete,
        candles: entrySession.candles,
      },
      exitSession: {
        date: trade.exitDate,
        source: exitSession.source,
        complete: exitSession.complete,
        candles: exitSession.candles,
      },
      dataWarning,
    };
  }
}

export const marketDataService = new MarketDataService();
