import { DashboardSummaryDTO, IndexEngineStatus, IndexSymbol } from '../../shared/types';
import { store } from '../../database/store';
import { settingsService } from '../settings/settings.service';
import { executionEngine } from '../execution/execution.engine';
import { zebuSessionService } from '../broker/zebu-session.service';
import { realtimeCandleService } from '../market-data/realtime-candle.service';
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
    const preview = settingsService.computePreview({
      totalCapital: settings.totalCapital,
      startingCapital: settings.startingCapital,
      niftyAllocationPct: settings.niftyAllocationPct,
      sensexAllocationPct: settings.sensexAllocationPct,
      sizingMode: settings.sizingMode,
      niftyEnabled: settings.niftyEnabled,
      sensexEnabled: settings.sensexEnabled,
    });

    const openPositions = executionEngine.getOpenPositions();
    const ist = getIstParts();
    const zebu = await zebuSessionService.getStatus();

    const buildIndexStatus = (index: IndexSymbol): IndexEngineStatus => {
      const rt = state.engineStates[index];
      const pos = openPositions.find((p) => p.index === index) || null;
      const pv = index === 'NIFTY' ? preview.nifty : preview.sensex;
      const liveOpen = realtimeCandleService.getOfficial0915Open(index, ist.dateStr);
      const liveLtp = realtimeCandleService.getLatestSpotLtp(index);

      return {
        index,
        enabled: index === 'NIFTY' ? settings.niftyEnabled : settings.sensexEnabled,
        state: rt.state,
        tradingDate: rt.tradingDate,
        dayOpen0915: liveOpen ? liveOpen.toNumber() : rt.dayOpen0915,
        close1519: rt.close1519 ?? (liveLtp ? liveLtp.toNumber() : null),
        signalDirection: rt.signalDirection,
        selectedStrike: rt.selectedStrike,
        selectedExpiry: rt.selectedExpiry,
        contractSymbol: rt.contractSymbol,
        lotSize: state.lotSizes[index],
        currentOptionPremium: rt.currentOptionPremium,
        allocationAmount: pv.allocationAmount,
        affordableLots: pv.affordableLots,
        position: pos,
        lastUpdatedUtc: rt.lastUpdatedUtc,
        lastError: rt.lastError,
      };
    };

    const unrealizedPnl = Number(
      openPositions.reduce((s, p) => s + p.unrealizedPnl, 0).toFixed(2)
    );

    // Dashboard portfolio reflects ACTUAL executed paper/live trades only (not historical backtest report)
    const executedTrades = state.liveTrades;
    const executedNetPnl = Number(
      executedTrades.reduce((s, t) => s + t.netPnl, 0).toFixed(2)
    );
    const executedWins = executedTrades.filter((t) => t.netPnl > 0).length;
    const winRatePct = executedTrades.length
      ? Number(((executedWins / executedTrades.length) * 100).toFixed(2))
      : 0;

    return {
      tradingMode: settings.tradingMode,
      timezone: settings.timezone,
      serverTimeIst: `${ist.dateStr} ${ist.timeStr} IST`,
      nextScheduledEvent: getNextScheduledEvent(),
      capital: {
        totalCapital: settings.totalCapital,
        niftyAllocation: preview.niftyAllocationAmount,
        sensexAllocation: preview.sensexAllocationAmount,
        combinedAllocation: preview.combinedAllocationAmount,
        unusedCapital: preview.unusedCapitalAmount,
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
        winRatePct,
        currentEquity: Number((settings.totalCapital + unrealizedPnl).toFixed(2)),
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
          synced: Boolean(state.instrumentMasterSyncedAt),
          lastSyncedUtc: state.instrumentMasterSyncedAt,
          count: state.instruments.length,
        },
        exchangeCalendar: {
          isTradingDay: isTradingDay(ist.dateStr),
          nextTradingDay: nextTradingDay(ist.dateStr),
          holidayName: EXCHANGE_HOLIDAYS[ist.dateStr] || null,
        },
      },
    };
  }
}

export const dashboardService = new DashboardService();
