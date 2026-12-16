import fs from 'fs';
import vm from 'vm';
import { IndexCandlePoint, IndexSymbol, OptionType } from '../shared/types';
import { istDateTimeToUtc, minuteIndexToIst } from '../common/time';

export interface RawOvernightTrade {
  ix: IndexSymbol;
  d: string;       // entry date YYYY-MM-DD
  nd: string;      // exit date YYYY-MM-DD
  t: OptionType;   // CE | PE
  K: number;       // strike
  E: string;       // expiry YYYY-MM-DD
  o0: number;      // 09:15 index open
  s: number;       // 15:19 index close / spot
  no: number;      // next day open
  nx: number;      // next day exit index
  v: Array<{
    in: number;    // entry option premium
    out: number;   // exit option premium
    why: string;   // "time" | "SL"
    xh: string;    // exit time "09:15" | "09:16"
    pnl: number;   // 1-lot net pnl from report
  }>;
}

export interface RawSkippedDay {
  d: string;
  why: string;
}

export interface RawIndexDayCandles {
  src: string;
  o: (number | null)[];
  h: (number | null)[];
  l: (number | null)[];
  c: (number | null)[];
}

export interface ParsedOvernightReport {
  generatedAt: string;
  params: {
    at: string;
    out: string;
    sl: number;
  };
  lotSizes: Record<IndexSymbol, number>;
  strikeSteps: Record<IndexSymbol, number>;
  skippedDays: Record<IndexSymbol, RawSkippedDay[]>;
  trades: RawOvernightTrade[];
  indexCandles: Record<string, RawIndexDayCandles>; // key: "NIFTY|YYYY-MM-DD"
}

export function parseStrategyReportHtml(htmlPath: string): ParsedOvernightReport {
  if (!fs.existsSync(htmlPath)) {
    throw new Error(`Strategy_Report.html not found at ${htmlPath}`);
  }
  const html = fs.readFileSync(htmlPath, 'utf8');
  const idxStart = html.indexOf('window.__RAW');
  if (idxStart === -1) {
    throw new Error('Could not locate window.__RAW dataset inside Strategy_Report.html');
  }
  const scriptStart = html.lastIndexOf('<script>', idxStart) + '<script>'.length;
  const scriptEnd = html.indexOf('</script>', idxStart);
  const code = html.slice(scriptStart, scriptEnd);

  const ctx: { window: Record<string, unknown> } = { window: {} };
  vm.runInNewContext(code, ctx);
  const raw = ctx.window.__RAW as {
    on: {
      generated: string;
      P: { at: string; out: string; sl: number };
      ix: {
        NIFTY: { lot: number; step: number; skipped: RawSkippedDay[] };
        SENSEX: { lot: number; step: number; skipped: RawSkippedDay[] };
      };
      trades: RawOvernightTrade[];
    };
    onIdx: Record<string, RawIndexDayCandles>;
  };

  if (!raw?.on || !raw?.onIdx) {
    throw new Error('Overnight Bullet (RAW.on / RAW.onIdx) section not found in Strategy_Report.html');
  }

  return {
    generatedAt: raw.on.generated,
    params: raw.on.P,
    lotSizes: {
      NIFTY: raw.on.ix.NIFTY.lot,
      SENSEX: raw.on.ix.SENSEX.lot,
    },
    strikeSteps: {
      NIFTY: raw.on.ix.NIFTY.step,
      SENSEX: raw.on.ix.SENSEX.step,
    },
    skippedDays: {
      NIFTY: raw.on.ix.NIFTY.skipped || [],
      SENSEX: raw.on.ix.SENSEX.skipped || [],
    },
    trades: raw.on.trades,
    indexCandles: raw.onIdx,
  };
}

export function expandDayCandles(
  dateStr: string,
  day: RawIndexDayCandles | undefined,
  maxMinutes: number
): { complete: boolean; source: string | null; candles: (IndexCandlePoint | null)[] } {
  if (!day) {
    return { complete: false, source: null, candles: [] };
  }
  let nonNull = 0;
  const candles: (IndexCandlePoint | null)[] = [];
  for (let i = 0; i < maxMinutes; i++) {
    const o = day.o[i];
    const h = day.h[i];
    const l = day.l[i];
    const c = day.c[i];
    if (o == null || h == null || l == null || c == null) {
      candles.push(null);
    } else {
      nonNull++;
      const timeIst = minuteIndexToIst(i);
      candles.push({
        minuteIndex: i,
        timeIst,
        timestampUtc: istDateTimeToUtc(dateStr, timeIst).toISOString(),
        open: o,
        high: h,
        low: l,
        close: c,
      });
    }
  }
  return {
    complete: nonNull > 0,
    source: day.src || 'fyers',
    candles,
  };
}

/**
 * Computes actual highest & deepest index price during the holding period
 * (entry 15:20 through end of entry day + next morning through exit minute)
 * strictly from real 1-minute candles. Returns nulls if candles are missing.
 */
export function computeHoldingIndexExtremes(
  entryDay: RawIndexDayCandles | undefined,
  exitDay: RawIndexDayCandles | undefined,
  exitTimeIst: string
): {
  highestIndexPrice: number | null;
  deepestIndexPrice: number | null;
  timeHighestReached: string | null;
  timeDeepestReached: string | null;
} {
  let highest: number | null = null;
  let deepest: number | null = null;
  let timeHi: string | null = null;
  let timeLo: string | null = null;

  // Entry day: minuteIndex 365 (15:20) to 374 (15:29)
  if (entryDay) {
    for (let i = 365; i < Math.min(375, entryDay.h.length); i++) {
      const h = entryDay.h[i];
      const l = entryDay.l[i];
      if (h != null && (highest === null || h > highest)) {
        highest = h;
        timeHi = `D1 ${minuteIndexToIst(i)}`;
      }
      if (l != null && (deepest === null || l < deepest)) {
        deepest = l;
        timeLo = `D1 ${minuteIndexToIst(i)}`;
      }
    }
  }

  // Exit day: minuteIndex 0 (09:15) through exit minute (0 or 1)
  const exitMaxIdx = exitTimeIst === '09:15' ? 0 : 1;
  if (exitDay) {
    for (let i = 0; i <= Math.min(exitMaxIdx, exitDay.h.length - 1); i++) {
      const h = exitDay.h[i];
      const l = exitDay.l[i];
      if (h != null && (highest === null || h > highest)) {
        highest = h;
        timeHi = `D2 ${minuteIndexToIst(i)}`;
      }
      if (l != null && (deepest === null || l < deepest)) {
        deepest = l;
        timeLo = `D2 ${minuteIndexToIst(i)}`;
      }
    }
  }

  return {
    highestIndexPrice: highest !== null ? Number(highest.toFixed(2)) : null,
    deepestIndexPrice: deepest !== null ? Number(deepest.toFixed(2)) : null,
    timeHighestReached: timeHi,
    timeDeepestReached: timeLo,
  };
}
