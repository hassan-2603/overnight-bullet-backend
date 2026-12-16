import { ExitReason, SizingMode, TradeLedgerRow } from '../../shared/types';
import { store } from '../../database/store';

export interface AnalyticsQuery {
  startingCapital?: number;
  niftyAllocationPct?: number;
  sensexAllocationPct?: number;
  sizingMode?: SizingMode;
  indexFilter?: 'BOTH' | 'NIFTY' | 'SENSEX';
  startDate?: string;
  endDate?: string;
}

export class AnalyticsService {
  public computeFullAnalytics(query?: AnalyticsQuery) {
    const settings = store.getState().settings;
    const cap0 = query?.startingCapital ?? settings.startingCapital;
    const niftyPct = query?.niftyAllocationPct ?? settings.niftyAllocationPct;
    const sensexPct = query?.sensexAllocationPct ?? settings.sensexAllocationPct;
    const sizingMode = query?.sizingMode ?? settings.sizingMode;
    const indexFilter = query?.indexFilter ?? 'BOTH';

    const trades = store.simulateHistoricalTrades({
      startingCapital: cap0,
      niftyAllocationPct: niftyPct,
      sensexAllocationPct: sensexPct,
      sizingMode,
      indexFilter,
      startDate: query?.startDate,
      endDate: query?.endDate,
    });

    // Aggregate per trading day
    const byDay = new Map<
      string,
      {
        date: string;
        exitDate: string;
        monthSold: string;
        niftyPnl: number;
        sensexPnl: number;
        dayNetPnl: number;
        capitalAfter: number;
        trades: TradeLedgerRow[];
      }
    >();

    for (const t of trades) {
      const existing = byDay.get(t.tradingDate) || {
        date: t.tradingDate,
        exitDate: t.exitDate,
        monthSold: t.exitDate.slice(0, 7),
        niftyPnl: 0,
        sensexPnl: 0,
        dayNetPnl: 0,
        capitalAfter: t.capitalAfterTrade,
        trades: [],
      };
      if (t.index === 'NIFTY') existing.niftyPnl += t.netPnl;
      else existing.sensexPnl += t.netPnl;
      existing.dayNetPnl += t.netPnl;
      existing.capitalAfter = t.capitalAfterTrade;
      existing.trades.push(t);
      byDay.set(t.tradingDate, existing);
    }

    const days = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));

    // Equity curve & Drawdown
    let peak = cap0;
    let maxDrawdownPct = 0;
    let maxDrawdownRs = 0;
    let lowestCapital = cap0;
    const equityCurve = [
      {
        date: days[0]?.date ?? 'Start',
        dayPnl: 0,
        closingCapital: cap0,
        startingCapital: cap0,
        drawdownPct: 0,
      },
    ];

    for (const d of days) {
      peak = Math.max(peak, d.capitalAfter);
      const ddRs = peak - d.capitalAfter;
      const ddPct = peak > 0 ? -(ddRs / peak) * 100 : 0;
      if (ddPct < maxDrawdownPct) maxDrawdownPct = ddPct;
      if (ddRs > maxDrawdownRs) maxDrawdownRs = ddRs;
      if (d.capitalAfter < lowestCapital) lowestCapital = d.capitalAfter;
      equityCurve.push({
        date: d.exitDate,
        dayPnl: Number(d.dayNetPnl.toFixed(2)),
        closingCapital: Number(d.capitalAfter.toFixed(2)),
        startingCapital: cap0,
        drawdownPct: Number(ddPct.toFixed(2)),
      });
    }

    // Streaks (by trading day)
    let curWin = 0;
    let maxWin = 0;
    let curLoss = 0;
    let maxLoss = 0;
    const winStreaks: number[] = [];
    const lossStreaks: number[] = [];

    for (const d of days) {
      if (d.dayNetPnl > 0) {
        curWin++;
        if (curLoss > 0) {
          lossStreaks.push(curLoss);
          curLoss = 0;
        }
        if (curWin > maxWin) maxWin = curWin;
      } else {
        curLoss++;
        if (curWin > 0) {
          winStreaks.push(curWin);
          curWin = 0;
        }
        if (curLoss > maxLoss) maxLoss = curLoss;
      }
    }
    if (curWin > 0) winStreaks.push(curWin);
    if (curLoss > 0) lossStreaks.push(curLoss);

    const finalCapital = days.length ? days[days.length - 1].capitalAfter : cap0;
    const totalReturnPct = cap0 > 0 ? ((finalCapital - cap0) / cap0) * 100 : 0;
    const winningTrades = trades.filter((t) => t.netPnl > 0);
    const losingTrades = trades.filter((t) => t.netPnl <= 0);
    const winningDays = days.filter((d) => d.dayNetPnl > 0);
    const losingDays = days.filter((d) => d.dayNetPnl <= 0);

    // 2. Profit by index, month sold
    const byMonth = new Map<
      string,
      {
        monthSold: string;
        trades: number;
        winningTrades: number;
        niftyPnl: number;
        sensexPnl: number;
        totalPnl: number;
        startingCapital: number;
        endingCapital: number;
        monthlyReturnPct: number;
      }
    >();

    let runningMonthCap = cap0;
    const sortedByExit = [...trades].sort((a, b) => a.exitDate.localeCompare(b.exitDate));
    for (const t of sortedByExit) {
      const m = t.exitDate.slice(0, 7);
      const entry = byMonth.get(m) || {
        monthSold: m,
        trades: 0,
        winningTrades: 0,
        niftyPnl: 0,
        sensexPnl: 0,
        totalPnl: 0,
        startingCapital: runningMonthCap,
        endingCapital: runningMonthCap,
        monthlyReturnPct: 0,
      };
      entry.trades++;
      if (t.netPnl > 0) entry.winningTrades++;
      if (t.index === 'NIFTY') entry.niftyPnl += t.netPnl;
      else entry.sensexPnl += t.netPnl;
      entry.totalPnl += t.netPnl;
      byMonth.set(m, entry);
    }

    const monthlyReport = [...byMonth.values()]
      .sort((a, b) => a.monthSold.localeCompare(b.monthSold))
      .map((m) => {
        const start = runningMonthCap;
        const end = Number((start + m.totalPnl).toFixed(2));
        runningMonthCap = end;
        const ret = start > 0 ? (m.totalPnl / start) * 100 : 0;
        return {
          monthSold: m.monthSold,
          trades: m.trades,
          winningTrades: m.winningTrades,
          niftyPnl: Number(m.niftyPnl.toFixed(2)),
          sensexPnl: Number(m.sensexPnl.toFixed(2)),
          totalPnl: Number(m.totalPnl.toFixed(2)),
          startingCapital: Number(start.toFixed(2)),
          endingCapital: end,
          monthlyReturnPct: Number(ret.toFixed(2)),
        };
      });

    // 3. Different position sizes comparison (combined % used per day, split equally when BOTH)
    const sizePresets = [10, 15, 20, 30, 40, 50];
    const positionSizeComparison = sizePresets.map((combinedPct) => {
      const perIdx = indexFilter === 'BOTH' ? combinedPct / 2 : combinedPct;
      const sim = store.simulateHistoricalTrades({
        startingCapital: cap0,
        niftyAllocationPct: perIdx,
        sensexAllocationPct: perIdx,
        sizingMode: 'COMPOUNDING',
        indexFilter,
        startDate: query?.startDate,
        endDate: query?.endDate,
      });
      let pk = cap0;
      let dd = 0;
      let eq = cap0;
      for (const r of sim) {
        eq = r.capitalAfterTrade;
        pk = Math.max(pk, eq);
        const curDd = pk > 0 ? -((pk - eq) / pk) * 100 : 0;
        if (curDd < dd) dd = curDd;
      }
      return {
        combinedPct,
        perIndexPct: perIdx,
        finalCapital: Number(eq.toFixed(2)),
        totalReturnPct: Number((((eq - cap0) / cap0) * 100).toFixed(2)),
        maxDrawdownPct: Number(dd.toFixed(2)),
      };
    });

    // 4. Profit & loss consistency
    const lossByExitReason: Record<ExitReason, { count: number; totalPnl: number }> = {
      PROFIT: { count: 0, totalPnl: 0 },
      LOSS: { count: 0, totalPnl: 0 },
      STOP_LOSS: { count: 0, totalPnl: 0 },
      GAP_DOWN_STOP_LOSS: { count: 0, totalPnl: 0 },
    };
    for (const t of losingTrades) {
      lossByExitReason[t.exitReason].count++;
      lossByExitReason[t.exitReason].totalPnl = Number(
        (lossByExitReason[t.exitReason].totalPnl + t.netPnl).toFixed(2)
      );
    }

    const lossValues = losingDays.map((d) => d.dayNetPnl);
    const averageLoss = lossValues.length
      ? Number((lossValues.reduce((s, v) => s + v, 0) / lossValues.length).toFixed(2))
      : 0;
    const biggestLoss = lossValues.length
      ? Number(Math.min(...lossValues).toFixed(2))
      : 0;

    // Loss distribution buckets (percentage of capital lost on a losing day)
    const lossDistribution = [
      { bucket: '0% to -2%', count: 0 },
      { bucket: '-2% to -5%', count: 0 },
      { bucket: '-5% to -10%', count: 0 },
      { bucket: '< -10%', count: 0 },
    ];
    for (const d of losingDays) {
      const prevCap = d.capitalAfter - d.dayNetPnl;
      const pct = prevCap > 0 ? (d.dayNetPnl / prevCap) * 100 : 0;
      if (pct > -2) lossDistribution[0].count++;
      else if (pct > -5) lossDistribution[1].count++;
      else if (pct > -10) lossDistribution[2].count++;
      else lossDistribution[3].count++;
    }

    const profitableMonths = monthlyReport.filter((m) => m.totalPnl > 0).length;

    return {
      overall: {
        startingCapital: cap0,
        finalCapital: Number(finalCapital.toFixed(2)),
        totalNetPnl: Number((finalCapital - cap0).toFixed(2)),
        totalReturnPct: Number(totalReturnPct.toFixed(2)),
        totalTrades: trades.length,
        winningTrades: winningTrades.length,
        losingTrades: losingTrades.length,
        winRatePct: trades.length
          ? Number(((winningTrades.length / trades.length) * 100).toFixed(2))
          : 0,
        tradingDays: days.length,
        winningDays: winningDays.length,
        losingDays: losingDays.length,
        maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
        maxDrawdownRs: Number(maxDrawdownRs.toFixed(2)),
        lowestCapital: Number(lowestCapital.toFixed(2)),
        longestWinningStreak: maxWin,
        longestLosingStreak: maxLoss,
        niftyNetPnl: Number(
          trades.filter((t) => t.index === 'NIFTY').reduce((s, t) => s + t.netPnl, 0).toFixed(2)
        ),
        sensexNetPnl: Number(
          trades.filter((t) => t.index === 'SENSEX').reduce((s, t) => s + t.netPnl, 0).toFixed(2)
        ),
      },
      profitByIndexMonthSold: monthlyReport.map((m) => ({
        monthSold: m.monthSold,
        niftyPnl: m.niftyPnl,
        sensexPnl: m.sensexPnl,
        totalPnl: m.totalPnl,
      })),
      positionSizeComparison,
      consistency: {
        profitDays: winningDays.length,
        lossDays: losingDays.length,
        lossByExitReason,
        lossDistribution,
        averageLoss,
        biggestLoss,
        longestWinStreak: maxWin,
        longestLossStreak: maxLoss,
        profitableMonths,
        totalMonths: monthlyReport.length,
      },
      equityCurve,
      monthlyReport,
      skippedDays: store.getSkippedDays(),
    };
  }
}

export const analyticsService = new AnalyticsService();
