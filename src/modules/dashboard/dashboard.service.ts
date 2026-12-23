import { DashboardSummaryDTO, IndexEngineStatus, IndexSymbol } from '../../shared/types';
import { store } from '../../database/store';
import { prisma } from '../../database/prisma';
import { executionEngine } from '../execution/execution.engine';
import { zebuLiveEngine } from '../execution/zebu-execution.engine';
import { zebuSessionService } from '../broker/zebu-session.service';
import { realtimeCandleService } from '../market-data/realtime-candle.service';
import { calculatePositionSizing } from '../strategy/strategy-rules';
import {
  EXCHANGE_HOLIDAYS,
  getIstParts,
  getNextScheduledEvent,
  isTradingDay,
  nextTradingDay,
} from '../../common/time';

export class DashboardService {
  public async getDashboardSummary(): Promise<DashboardSummaryDTO> {
    const state = store.getState();
    const settings = state.settings;
    const liveDbPositions = await zebuLiveEngine.getLiveOpenPositionsFromDb();
    const paperPositions = executionEngine.getOpenPositions();
    const openPositions = [...liveDbPositions, ...paperPositions];
    const ist = getIstParts();
    const zebu = await zebuSessionService.getStatus();

    // Dashboard uses ONLY real live Zebu margin once connected (0 when disconnected — no fake defaults)
    const liveMargin =
      zebu.connected && zebu.availableMargin != null
        ? zebu.availableMargin
        : zebu.connected
        ? settings.totalCapital
        : 0;

    const niftyAllocAmt =
      zebu.connected && settings.niftyEnabled
        ? Number(((liveMargin * settings.niftyAllocationPct) / 100).toFixed(2))
        : 0;
    const sensexAllocAmt =
      zebu.connected && settings.sensexEnabled
        ? Number(((liveMargin * settings.sensexAllocationPct) / 100).toFixed(2))
        : 0;
    const combinedAllocAmt = Number((niftyAllocAmt + sensexAllocAmt).toFixed(2));
    const unusedCapitalAmt = Number(Math.max(0, liveMargin - combinedAllocAmt).toFixed(2));

    const buildIndexStatus = (index: IndexSymbol): IndexEngineStatus => {
      const rt = state.engineStates[index];
      const pos =
        openPositions.find((p) => p.index === index && (p.exitTimeIst || '09:16') === '09:16') ||
        null;
      const allocAmt = index === 'NIFTY' ? niftyAllocAmt : sensexAllocAmt;
      const allocPct =
        index === 'NIFTY' ? settings.niftyAllocationPct : settings.sensexAllocationPct;
      const lotSize = state.lotSizes[index];

      // Strictly live market data only (never historical Strategy_Report.html premiums)
      const liveOpen = zebu.connected
        ? realtimeCandleService.getOfficial0915Open(index, ist.dateStr)
        : null;
      const liveLtp = zebu.connected ? realtimeCandleService.getLatestSpotLtp(index) : null;
      const liveOptPrem = zebu.connected ? rt.currentOptionPremium : null;

      let affordableLots = 0;
      if (zebu.connected && liveOptPrem != null && liveOptPrem > 0 && liveMargin > 0) {
        const sizing = calculatePositionSizing({
          currentCapital: liveMargin,
          startingCapital: liveMargin,
          allocationPct: allocPct,
          sizingMode: settings.sizingMode,
          optionPremium: liveOptPrem,
          lotSize,
        });
        affordableLots = sizing.affordableLots;
      }

      return {
        index,
        enabled: index === 'NIFTY' ? settings.niftyEnabled : settings.sensexEnabled,
        state: zebu.connected ? rt.state : 'WAITING',
        tradingDate: ist.dateStr,
        dayOpen0915: liveOpen ? liveOpen.toNumber() : null,
        close1519: zebu.connected ? rt.close1519 ?? (liveLtp ? liveLtp.toNumber() : null) : null,
        signalDirection: zebu.connected ? rt.signalDirection : null,
        selectedStrike: zebu.connected ? rt.selectedStrike : null,
        selectedExpiry: zebu.connected ? rt.selectedExpiry : null,
        contractSymbol: zebu.connected ? rt.contractSymbol : null,
        lotSize,
        currentOptionPremium: liveOptPrem,
        allocationAmount: allocAmt,
        affordableLots,
        position: pos,
        lastUpdatedUtc: rt.lastUpdatedUtc,
        lastError: zebu.connected ? rt.lastError : null,
      };
    };

    const unrealizedPnl = Number(
      openPositions.reduce((s, p) => s + p.unrealizedPnl, 0).toFixed(2)
    );

    // Strictly real executed trades only (PostgreSQL + in-memory, NEVER historical report trades)
    // Uses grossPnl (exact (sell - buy) * qty, zero broker/statutory charge deduction)
    let dbExecuted: Array<{ id: string; exitDate: string; grossPnl: number }> = [];
    try {
      const rows = await prisma.tradeRecord.findMany({
        where: { executionSource: { in: ['LIVE', 'PAPER'] } },
        select: { id: true, exitDate: true, grossPnl: true },
      });
      dbExecuted = rows.map((r) => ({
        id: r.id,
        exitDate: r.exitDate,
        grossPnl: Number(r.grossPnl),
      }));
    } catch {
      dbExecuted = [];
    }

    const seenTradeIds = new Set(dbExecuted.map((t) => t.id));
    const executedTrades = [
      ...dbExecuted,
      ...state.liveTrades
        .filter(
          (t) =>
            (t.executionSource === 'LIVE' || t.executionSource === 'PAPER') &&
            !seenTradeIds.has(t.id)
        )
        .map((t) => ({ id: t.id, exitDate: t.exitDate, grossPnl: t.grossPnl })),
    ];
    const executedNetPnl = Number(
      executedTrades.reduce((s, t) => s + t.grossPnl, 0).toFixed(2)
    );
    const executedWins = executedTrades.filter((t) => t.grossPnl > 0).length;
    const winRatePct = executedTrades.length
      ? Number(((executedWins / executedTrades.length) * 100).toFixed(2))
      : 0;

    const todayTrades = executedTrades.filter((t) => t.exitDate === ist.dateStr);
    const todayNetPnl = Number(
      todayTrades.reduce((s, t) => s + t.grossPnl, 0).toFixed(2)
    );

    return {
      tradingMode: settings.tradingMode,
      timezone: settings.timezone,
      serverTimeIst: `${ist.dateStr} ${ist.timeStr} IST`,
      nextScheduledEvent: getNextScheduledEvent(),
      capital: {
        totalCapital: liveMargin,
        niftyAllocation: niftyAllocAmt,
        sensexAllocation: sensexAllocAmt,
        combinedAllocation: combinedAllocAmt,
        unusedCapital: unusedCapitalAmt,
        sizingMode: settings.sizingMode,
      },
      indices: {
        NIFTY: buildIndexStatus('NIFTY'),
        SENSEX: buildIndexStatus('SENSEX'),
      },
      portfolio: {
        openPositionsCount: openPositions.length,
        unrealizedPnl,
        completedTrades: executedTrades.length,
        totalNetPnl: executedNetPnl,
        todayTradesCount: todayTrades.length,
        todayNetPnl,
        winRatePct,
        currentEquity: Number((liveMargin + unrealizedPnl).toFixed(2)),
      },
      connections: {
        broker: {
          connected: zebu.connected,
          provider: zebu.connected ? `ZEBU MYNT (${zebu.clientId})` : 'ZEBU MYNT',
          status: zebu.connected ? 'CONNECTED' : 'DISCONNECTED',
        },
        marketData: {
          connected: zebu.wsConnected,
          provider: 'NorenWSTP',
          status: zebu.wsConnected ? 'LIVE' : 'OFFLINE',
        },
        instrumentMaster: {
          synced: zebu.connected && Boolean(state.instrumentMasterSyncedAt),
          lastSyncedUtc: zebu.connected ? state.instrumentMasterSyncedAt : null,
          count: zebu.connected ? state.instruments.length : 0,
        },
        exchangeCalendar: {
          isTradingDay: isTradingDay(ist.dateStr),
          nextTradingDay: nextTradingDay(ist.dateStr),
          holidayName: EXCHANGE_HOLIDAYS[ist.dateStr] || null,
        },
      },
    };
  }

  /**
   * Date-wise calendar aggregation of REAL executed trades (LIVE & PAPER only — excludes HISTORICAL_REPORT
   * and NEVER includes any pre-existing external broker trades).
   */
  public async getTradeCalendar(month?: string) {
    const state = store.getState();
    let dbLiveTrades: typeof state.liveTrades = [];
    try {
      const rows = await prisma.tradeRecord.findMany({
        where: { executionSource: { in: ['LIVE', 'PAPER'] } },
        orderBy: { createdAt: 'desc' },
      });
      dbLiveTrades = rows.map((r) => ({
        id: r.id,
        tradingDate: r.tradingDate,
        exitDate: r.exitDate,
        index: r.index,
        expiry: r.expiryDate,
        entryTimeIst: r.entryTimeIst,
        exitTimeIst: r.exitTimeIst,
        signalTimeIst: r.signalTimeIst,
        indexSpotPrice: Number(r.indexSpotPrice),
        dayOpenPrice: Number(r.dayOpenPrice),
        optionContract: r.optionContract,
        optionType: r.optionType,
        strike: r.strike,
        buyingPremium: Number(r.buyingPremium),
        sellingPremium: Number(r.sellingPremium),
        stopLossPremium: Number(r.stopLossPremium),
        exitReason: r.exitReason as typeof state.liveTrades[number]['exitReason'],
        optionPoints: Number(r.optionPoints),
        highestIndexPrice: r.highestIndexPrice ? Number(r.highestIndexPrice) : null,
        deepestIndexPrice: r.deepestIndexPrice ? Number(r.deepestIndexPrice) : null,
        timeHighestReached: r.timeHighestReached,
        timeDeepestReached: r.timeDeepestReached,
        pnlPerLot: Number(r.pnlPerLot),
        lots: r.lots,
        lotSize: r.lotSize,
        totalQuantity: r.totalQuantity,
        amountInvested: Number(r.amountInvested),
        grossPnl: Number(r.grossPnl),
        totalBrokerage: Number(r.totalBrokerage),
        totalStatutoryCharges: Number(r.totalStatutoryCharges),
        totalCharges: Number(r.totalCharges),
        netPnl: Number(r.netPnl),
        returnPct: Number(r.returnPct),
        capitalAfterTrade: Number(r.capitalAfterTrade),
        executionSource: r.executionSource as 'LIVE' | 'PAPER',
        dataStatus: 'COMPLETE',
      }));
    } catch {
      dbLiveTrades = [];
    }

    const seen = new Set(dbLiveTrades.map((t) => t.id));
    const realTrades = [
      ...dbLiveTrades,
      ...state.liveTrades.filter(
        (t) => (t.executionSource === 'LIVE' || t.executionSource === 'PAPER') && !seen.has(t.id)
      ),
    ];
    const filtered = month
      ? realTrades.filter((t) => (t.exitDate || t.tradingDate).startsWith(month))
      : realTrades;

    const byDate = new Map<
      string,
      {
        date: string;
        tradesCount: number;
        wins: number;
        losses: number;
        netPnl: number;
        grossPnl: number;
        totalCharges: number;
        trades: typeof realTrades;
      }
    >();

    for (const t of filtered) {
      const key = t.exitDate || t.tradingDate;
      const entry = byDate.get(key) || {
        date: key,
        tradesCount: 0,
        wins: 0,
        losses: 0,
        netPnl: 0,
        grossPnl: 0,
        totalCharges: 0,
        trades: [],
      };
      entry.tradesCount += 1;
      if (t.netPnl > 0) entry.wins += 1;
      else entry.losses += 1;
      entry.netPnl = Number((entry.netPnl + t.netPnl).toFixed(2));
      entry.grossPnl = Number((entry.grossPnl + t.grossPnl).toFixed(2));
      entry.totalCharges = Number((entry.totalCharges + t.totalCharges).toFixed(2));
      entry.trades.push(t);
      byDate.set(key, entry);
    }

    return {
      month: month || getIstParts().dateStr.slice(0, 7),
      totalRealTrades: filtered.length,
      days: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)),
    };
  }
}

export const dashboardService = new DashboardService();
