import { DashboardSummaryDTO, IndexEngineStatus, IndexSymbol } from '../../shared/types';
import { store } from '../../database/store';
import { settingsService } from '../settings/settings.service';
import { executionEngine } from '../execution/execution.engine';
import { liveBroker, paperBroker } from '../broker/broker.adapter';
import { marketDataService } from '../market-data/market-data.service';
import {
  EXCHANGE_HOLIDAYS,
  getIstParts,
  getNextScheduledEvent,
  isTradingDay,
  nextTradingDay,
} from '../../common/time';
import { analyticsService } from '../analytics/analytics.service';

export class DashboardService {
  public getDashboardSummary(): DashboardSummaryDTO {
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
    const broker = settings.tradingMode === 'LIVE' ? liveBroker : paperBroker;
    const analytics = analyticsService.computeFullAnalytics();

    const buildIndexStatus = (index: IndexSymbol): IndexEngineStatus => {
      const rt = state.engineStates[index];
      const pos = openPositions.find((p) => p.index === index) || null;
      const pv = index === 'NIFTY' ? preview.nifty : preview.sensex;
      return {
        index,
        enabled: index === 'NIFTY' ? settings.niftyEnabled : settings.sensexEnabled,
        state: rt.state,
        tradingDate: rt.tradingDate,
        dayOpen0915: rt.dayOpen0915,
        close1519: rt.close1519,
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

    const liveCompletedNet = state.liveTrades.reduce((s, t) => s + t.netPnl, 0);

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
        completedTrades: analytics.overall.totalTrades + state.liveTrades.length,
        totalNetPnl: Number((analytics.overall.totalNetPnl + liveCompletedNet).toFixed(2)),
        winRatePct: analytics.overall.winRatePct,
        currentEquity: Number((settings.totalCapital + unrealizedPnl).toFixed(2)),
      },
      connections: {
        broker: {
          connected: broker.isConnected(),
          provider: broker.providerName,
          status: broker.isConnected() ? 'CONNECTED' : 'DISCONNECTED',
        },
        marketData: {
          connected: marketDataService.isConnected(),
          provider: 'FYERS_HISTORICAL_AND_FEED',
          status: marketDataService.isConnected() ? 'ACTIVE' : 'OFFLINE',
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
