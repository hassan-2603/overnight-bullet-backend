import Decimal from 'decimal.js';
import {
  ExitReason,
  IndexSymbol,
  OptionType,
  SizingMode,
} from '../../shared/types';
import { STRATEGY_CONSTANTS } from '../../shared/constants';
import { EXCHANGE_HOLIDAYS, addDays, isTradingDay } from '../../common/time';

/**
 * RULE 1 & RULE 2:
 * At 15:20 IST, compare 15:19 candle close against today's 09:15 candle open.
 *   15:19 close > 09:15 open  => BUY CE
 *   15:19 close <= 09:15 open => BUY PE (equality MUST always generate PE)
 */
export function evaluateSignalDirection(open0915: number, close1519: number): OptionType {
  const open = new Decimal(open0915);
  const close = new Decimal(close1519);
  return close.gt(open) ? 'CE' : 'PE';
}

/**
 * RULE 3:
 * ATM Strike rounded to nearest 50 (NIFTY) or nearest 100 (SENSEX)
 * using the 15:19 closing index value.
 */
export function calculateAtmStrike(
  index: IndexSymbol,
  spot1519: number,
  customStep?: number
): number {
  const step =
    customStep ??
    (index === 'NIFTY'
      ? STRATEGY_CONSTANTS.NIFTY_STRIKE_STEP
      : STRATEGY_CONSTANTS.SENSEX_STRIKE_STEP);
  return Math.round(spot1519 / step) * step;
}

/**
 * RULE 4:
 * Select the nearest upcoming weekly expiry strictly AFTER tradingDate.
 * If today IS the index's expiry day, skip today and select next week's contract.
 * Uses the official expiry calendar (holiday-adjusted).
 */
export function selectWeeklyExpiry(
  index: IndexSymbol,
  tradingDate: string,
  availableExpiries: string[]
): string | null {
  const sorted = [...new Set(availableExpiries)].sort();
  for (const exp of sorted) {
    if (exp > tradingDate) {
      return exp;
    }
  }
  return null;
}

/**
 * Helper to generate holiday-adjusted weekly expiries when syncing a calendar window
 * (NIFTY weekly expiry: Tuesday/Thursday per exchange schedule; SENSEX: Thursday).
 * In production this is hydrated from the official broker/exchange instrument master.
 */
export function generateHolidayAdjustedExpiries(
  index: IndexSymbol,
  fromDate: string,
  weeksAhead = 8,
  holidays: Record<string, string> = EXCHANGE_HOLIDAYS
): string[] {
  // Exchange default weekly weekday (NSE NIFTY shifted to Tue from Sep 2025; BSE SENSEX Thu)
  const targetWeekday = index === 'NIFTY' ? 2 : 4;
  const results: string[] = [];
  let cursor = fromDate;
  const maxDate = addDays(fromDate, weeksAhead * 7 + 7);
  while (cursor <= maxDate) {
    const wd = new Date(`${cursor}T00:00:00Z`).getUTCDay();
    if (wd === targetWeekday) {
      let exp = cursor;
      while (!isTradingDay(exp, holidays)) {
        exp = addDays(exp, -1);
      }
      if (!results.includes(exp)) {
        results.push(exp);
      }
    }
    cursor = addDays(cursor, 1);
  }
  return results.sort();
}

/**
 * RULE 6:
 * Original entry premium = P
 * Stop-loss premium = P * (1 - stopLossPct / 100) = P * 0.70 by default.
 * Never recalculated using next day's opening premium.
 */
export function calculateStopLossPremium(
  entryPremium: number,
  stopLossPct: number = STRATEGY_CONSTANTS.DEFAULT_STOP_LOSS_PCT
): number {
  const p = new Decimal(entryPremium);
  const factor = new Decimal(1).minus(new Decimal(stopLossPct).div(100));
  return Number(p.mul(factor).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2));
}

export interface NextDayExitDecision {
  shouldExitNow: boolean;
  exitReason: ExitReason | null;
  exitPrice: number | null;
  exitTimeIst: string | null;
  eventType: 'INACTIVE_OVERNIGHT' | 'GAP_DOWN_TRIGGERED' | 'INTRAMINUTE_TRIGGERED' | 'MANDATORY_TIME_EXIT' | 'MONITORING';
}

/**
 * RULE 5 & RULE 6 EXACT EXECUTION PRIORITY:
 * - Overnight (before 09:15 next trading day): SL is inactive, never exit.
 * - At 09:15:
 *     Case A: openingPremium <= originalStopLoss -> immediate GAP_DOWN_STOP_LOSS at actual market price.
 *     Case B: openingPremium > originalStopLoss  -> activate & monitor SL.
 * - Between 09:15 and 09:16:
 *     If livePremium <= originalStopLoss -> immediate STOP_LOSS exit at actual fill price.
 * - At 09:16:
 *     If still open -> mandatory market exit -> PROFIT if grossPnl > 0 else LOSS.
 */
export function evaluateExitCondition(params: {
  entryDate: string;
  currentDate: string;
  currentTimeIst: string; // "HH:MM" or "HH:MM:SS"
  entryPremium: number;
  originalStopLoss: number;
  currentPremium: number;
  isOpeningTickAt0915?: boolean;
  mandatoryExitTimeIst?: string;
  slActivationTimeIst?: string;
}): NextDayExitDecision {
  const slTime = params.slActivationTimeIst ?? STRATEGY_CONSTANTS.SL_ACTIVATION_TIME_IST;
  const exitTime = params.mandatoryExitTimeIst ?? STRATEGY_CONSTANTS.MANDATORY_EXIT_TIME_IST;
  const hhmm = params.currentTimeIst.slice(0, 5);

  // Rule 5: Overnight holding — SL is completely inactive on entry date or before 09:15 next trading day
  if (params.currentDate <= params.entryDate || hhmm < slTime) {
    return {
      shouldExitNow: false,
      exitReason: null,
      exitPrice: null,
      exitTimeIst: null,
      eventType: 'INACTIVE_OVERNIGHT',
    };
  }

  const sl = new Decimal(params.originalStopLoss);
  const current = new Decimal(params.currentPremium);
  const entry = new Decimal(params.entryPremium);

  // Case A: At 09:15 opening evaluation, if opening premium <= SL -> Gap-down stop-loss
  if (hhmm === slTime && params.isOpeningTickAt0915) {
    if (current.lte(sl)) {
      return {
        shouldExitNow: true,
        exitReason: 'GAP_DOWN_STOP_LOSS',
        exitPrice: Number(current.toFixed(2)),
        exitTimeIst: slTime,
        eventType: 'GAP_DOWN_TRIGGERED',
      };
    }
    return {
      shouldExitNow: false,
      exitReason: null,
      exitPrice: null,
      exitTimeIst: null,
      eventType: 'MONITORING',
    };
  }

  // Case B: Before mandatory exit (09:15 .. < 09:16), if SL hit -> STOP_LOSS
  if (hhmm >= slTime && hhmm < exitTime) {
    if (current.lte(sl)) {
      return {
        shouldExitNow: true,
        exitReason: 'STOP_LOSS',
        exitPrice: Number(current.toFixed(2)),
        exitTimeIst: hhmm,
        eventType: 'INTRAMINUTE_TRIGGERED',
      };
    }
    return {
      shouldExitNow: false,
      exitReason: null,
      exitPrice: null,
      exitTimeIst: null,
      eventType: 'MONITORING',
    };
  }

  // Mandatory exit at 09:16 (or later if recovering from disconnect)
  const reason: ExitReason = current.gt(entry) ? 'PROFIT' : 'LOSS';
  return {
    shouldExitNow: true,
    exitReason: reason,
    exitPrice: Number(current.toFixed(2)),
    exitTimeIst: hhmm >= exitTime ? exitTime : hhmm,
    eventType: 'MANDATORY_TIME_EXIT',
  };
}

/**
 * RULE 7:
 * Capital Allocation & Affordable Lot Calculation.
 * - Default 20% NIFTY + 20% SENSEX (40% combined, 60% unused).
 * - Compounding uses current available capital; Fixed Premium uses starting capital (capped by current available capital).
 * - Independent per index; remaining allocation never transfers to the other index.
 * - Affordable lots = FLOOR(allocation / (optionPremium * officialLotSize)).
 */
export function calculatePositionSizing(params: {
  currentCapital: number;
  startingCapital: number;
  allocationPct: number;
  sizingMode: SizingMode;
  optionPremium: number;
  lotSize: number;
}): {
  allocationAmount: number;
  costPerLot: number;
  affordableLots: number;
  totalQuantity: number;
  amountInvested: number;
  skipReason: string | null;
} {
  const currentCap = new Decimal(Math.max(0, params.currentCapital));
  const startCap = new Decimal(Math.max(0, params.startingCapital));
  const pct = new Decimal(params.allocationPct).div(100);

  const rawBasis = params.sizingMode === 'COMPOUNDING' ? currentCap : startCap;
  // Never allocate more than what is actually available in the account
  const targetAllocation = rawBasis.mul(pct);
  const effectiveAllocation =
    params.sizingMode === 'FIXED_PREMIUM'
      ? Decimal.min(targetAllocation, currentCap)
      : targetAllocation;

  const costPerLot = new Decimal(params.optionPremium).mul(params.lotSize);
  if (costPerLot.lte(0)) {
    return {
      allocationAmount: Number(effectiveAllocation.toFixed(2)),
      costPerLot: 0,
      affordableLots: 0,
      totalQuantity: 0,
      amountInvested: 0,
      skipReason: 'Invalid option premium or lot size',
    };
  }

  const affordableLots = effectiveAllocation.div(costPerLot).floor().toNumber();
  if (affordableLots < 1) {
    return {
      allocationAmount: Number(effectiveAllocation.toFixed(2)),
      costPerLot: Number(costPerLot.toFixed(2)),
      affordableLots: 0,
      totalQuantity: 0,
      amountInvested: 0,
      skipReason: `Insufficient allocation (₹${effectiveAllocation.toFixed(2)}) for 1 lot (₹${costPerLot.toFixed(2)})`,
    };
  }

  const totalQuantity = affordableLots * params.lotSize;
  const amountInvested = costPerLot.mul(affordableLots);

  return {
    allocationAmount: Number(effectiveAllocation.toFixed(2)),
    costPerLot: Number(costPerLot.toFixed(2)),
    affordableLots,
    totalQuantity,
    amountInvested: Number(amountInvested.toFixed(2)),
    skipReason: null,
  };
}

export function classifyHistoricalExitReason(params: {
  why: string;
  entryPremium: number;
  exitPremium: number;
  stopLossPremium: number;
  exitTimeIst: string;
}): ExitReason {
  if (params.why === 'SL') {
    // If exit occurred at 09:15 below or at SL (gap-down open <= SL) vs exact SL hit
    if (params.exitTimeIst === '09:15' && params.exitPremium < params.stopLossPremium - 0.02) {
      return 'GAP_DOWN_STOP_LOSS';
    }
    return 'STOP_LOSS';
  }
  return params.exitPremium > params.entryPremium ? 'PROFIT' : 'LOSS';
}

export function formatOptionContractSymbol(
  index: IndexSymbol,
  expiryDate: string,
  strike: number,
  optionType: OptionType
): string {
  const compactExp = expiryDate.replace(/-/g, '').slice(2); // YYMMDD
  return `${index}${compactExp}${strike}${optionType}`;
}
