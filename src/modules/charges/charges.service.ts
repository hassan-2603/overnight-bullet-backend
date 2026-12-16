import Decimal from 'decimal.js';
import { ChargesBreakdown, IndexSymbol } from '../../shared/types';
import { STRATEGY_CONSTANTS } from '../../shared/constants';

export interface ChargesConfig {
  brokeragePerLotPerOrder: number;
  sttSellPct: number;
  nseExchangeChargePct: number;
  bseExchangeChargePct: number;
  sebiChargePct: number;
  stampDutyBuyPct: number;
  gstPct: number;
}

export const DEFAULT_CHARGES_CONFIG: ChargesConfig = {
  ...STRATEGY_CONSTANTS.DEFAULT_CHARGES,
};

function round2(v: Decimal): number {
  return Number(v.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2));
}

function round4(v: Decimal): number {
  return Number(v.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4));
}

/**
 * Calculates Indian options trading brokerage and statutory charges
 * separately for entry (BUY) and exit (SELL) legs using decimal-safe math.
 */
export function calculateTradeCharges(params: {
  index: IndexSymbol;
  lots: number;
  lotSize: number;
  entryPremium: number;
  exitPremium: number;
  config?: Partial<ChargesConfig>;
}): ChargesBreakdown {
  const cfg: ChargesConfig = { ...DEFAULT_CHARGES_CONFIG, ...params.config };
  const lots = new Decimal(params.lots);
  const qty = lots.mul(params.lotSize);
  const buyValue = qty.mul(params.entryPremium);
  const sellValue = qty.mul(params.exitPremium);

  const exchangeRate =
    params.index === 'NIFTY'
      ? new Decimal(cfg.nseExchangeChargePct)
      : new Decimal(cfg.bseExchangeChargePct);

  const sebiRate = new Decimal(cfg.sebiChargePct);
  const gstRate = new Decimal(cfg.gstPct);

  // Entry leg (BUY)
  const entryBrokerage = lots.mul(cfg.brokeragePerLotPerOrder);
  const entryExchangeCharges = buyValue.mul(exchangeRate);
  const entrySebiCharges = buyValue.mul(sebiRate);
  const stampDuty = buyValue.mul(cfg.stampDutyBuyPct);
  const entryGst = entryBrokerage.plus(entryExchangeCharges).plus(entrySebiCharges).mul(gstRate);
  const entryChargesTotal = entryBrokerage
    .plus(entryExchangeCharges)
    .plus(entrySebiCharges)
    .plus(stampDuty)
    .plus(entryGst);

  // Exit leg (SELL)
  const exitBrokerage = lots.mul(cfg.brokeragePerLotPerOrder);
  const exitExchangeCharges = sellValue.mul(exchangeRate);
  const exitSebiCharges = sellValue.mul(sebiRate);
  const stt = sellValue.mul(cfg.sttSellPct);
  const exitGst = exitBrokerage.plus(exitExchangeCharges).plus(exitSebiCharges).mul(gstRate);
  const exitChargesTotal = exitBrokerage
    .plus(exitExchangeCharges)
    .plus(exitSebiCharges)
    .plus(stt)
    .plus(exitGst);

  const totalBrokerage = entryBrokerage.plus(exitBrokerage);
  const totalCharges = entryChargesTotal.plus(exitChargesTotal);
  const totalStatutoryCharges = totalCharges.minus(totalBrokerage);

  return {
    entryBrokerage: round2(entryBrokerage),
    exitBrokerage: round2(exitBrokerage),
    totalBrokerage: round2(totalBrokerage),
    entryExchangeCharges: round2(entryExchangeCharges),
    exitExchangeCharges: round2(exitExchangeCharges),
    entrySebiCharges: round4(entrySebiCharges),
    exitSebiCharges: round4(exitSebiCharges),
    stampDuty: round2(stampDuty),
    stt: round2(stt),
    entryGst: round2(entryGst),
    exitGst: round2(exitGst),
    entryChargesTotal: round2(entryChargesTotal),
    exitChargesTotal: round2(exitChargesTotal),
    totalStatutoryCharges: round2(totalStatutoryCharges),
    totalCharges: round2(totalCharges),
  };
}

export function calculateTradePnl(params: {
  index: IndexSymbol;
  lots: number;
  lotSize: number;
  entryPremium: number;
  exitPremium: number;
  chargesConfig?: Partial<ChargesConfig>;
}): {
  points: number;
  totalQuantity: number;
  amountInvested: number;
  grossPnl: number;
  charges: ChargesBreakdown;
  netPnl: number;
  pnlPerLot: number;
  returnPct: number;
} {
  const entry = new Decimal(params.entryPremium);
  const exit = new Decimal(params.exitPremium);
  const points = exit.minus(entry);
  const totalQuantity = params.lots * params.lotSize;
  const amountInvested = entry.mul(totalQuantity);
  const grossPnl = points.mul(totalQuantity);
  const charges = calculateTradeCharges({
    index: params.index,
    lots: params.lots,
    lotSize: params.lotSize,
    entryPremium: params.entryPremium,
    exitPremium: params.exitPremium,
    config: params.chargesConfig,
  });
  const netPnl = grossPnl.minus(charges.totalCharges);
  const pnlPerLot = params.lots > 0 ? netPnl.div(params.lots) : new Decimal(0);
  const returnPct = amountInvested.gt(0)
    ? netPnl.div(amountInvested).mul(100)
    : new Decimal(0);

  return {
    points: round2(points),
    totalQuantity,
    amountInvested: round2(amountInvested),
    grossPnl: round2(grossPnl),
    charges,
    netPnl: round2(netPnl),
    pnlPerLot: round2(pnlPerLot),
    returnPct: round2(returnPct),
  };
}
