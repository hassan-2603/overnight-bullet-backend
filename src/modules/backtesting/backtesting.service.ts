import crypto from 'crypto';
import { z } from 'zod';
import { store, StoredBacktestSession } from '../../database/store';
import { analyticsService } from '../analytics/analytics.service';

export const runBacktestSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    startingCapital: z.number().min(10_000).max(1_000_000_000),
    sizingMode: z.enum(['COMPOUNDING', 'FIXED_PREMIUM']),
    niftyAllocationPct: z.number().min(0).max(100),
    sensexAllocationPct: z.number().min(0).max(100),
    indexFilter: z.enum(['BOTH', 'NIFTY', 'SENSEX']).default('BOTH'),
    startDate: z.string().optional(),
    endDate: z.string().optional(),
    saveSession: z.boolean().default(true),
  })
  .refine((d) => d.niftyAllocationPct + d.sensexAllocationPct <= 100, {
    message: 'Combined allocation cannot exceed 100%',
  });

export class BacktestingService {
  public runBacktest(rawInput: unknown) {
    const input = runBacktestSchema.parse(rawInput);

    const trades = store.simulateHistoricalTrades({
      startingCapital: input.startingCapital,
      niftyAllocationPct: input.niftyAllocationPct,
      sensexAllocationPct: input.sensexAllocationPct,
      sizingMode: input.sizingMode,
      indexFilter: input.indexFilter,
      startDate: input.startDate || undefined,
      endDate: input.endDate || undefined,
    });

    const analytics = analyticsService.computeFullAnalytics({
      startingCapital: input.startingCapital,
      niftyAllocationPct: input.niftyAllocationPct,
      sensexAllocationPct: input.sensexAllocationPct,
      sizingMode: input.sizingMode,
      indexFilter: input.indexFilter,
      startDate: input.startDate || undefined,
      endDate: input.endDate || undefined,
    });

    let session: StoredBacktestSession | null = null;
    if (input.saveSession) {
      session = {
        id: crypto.randomUUID(),
        name:
          input.name ||
          `${input.indexFilter} · ${input.sizingMode} · ₹${input.startingCapital.toLocaleString('en-IN')}`,
        startingCapital: input.startingCapital,
        sizingMode: input.sizingMode,
        niftyAllocationPct: input.niftyAllocationPct,
        sensexAllocationPct: input.sensexAllocationPct,
        indexFilter: input.indexFilter,
        startDate: input.startDate || null,
        endDate: input.endDate || null,
        finalCapital: analytics.overall.finalCapital,
        totalReturnPct: analytics.overall.totalReturnPct,
        maxDrawdownPct: analytics.overall.maxDrawdownPct,
        totalTrades: analytics.overall.totalTrades,
        winRatePct: analytics.overall.winRatePct,
        summary: analytics.overall,
        createdAt: new Date().toISOString(),
      };
      const state = store.getState();
      state.backtestSessions.unshift(session);
      if (state.backtestSessions.length > 50) {
        state.backtestSessions = state.backtestSessions.slice(0, 50);
      }
      store.persist();
    }

    return {
      session,
      executionAssumption:
        'Historical backtest uses exact 1-minute candle open prices (or exact 30% SL trigger / 09:15 gap-down open) from Strategy_Report.html with statutory charges included and slippage excluded. Live broker fills will differ.',
      analytics,
      trades,
    };
  }

  public listSessions(): StoredBacktestSession[] {
    return store.getState().backtestSessions;
  }
}

export const backtestingService = new BacktestingService();
