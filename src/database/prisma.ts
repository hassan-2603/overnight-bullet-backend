import { PrismaClient } from '@prisma/client';
import Decimal from 'decimal.js';

export const prisma = new PrismaClient({
  log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
});

export function d(value: Decimal.Value | null | undefined, fallback: Decimal.Value = 0): Decimal {
  if (value === null || value === undefined || value === '') {
    return new Decimal(fallback);
  }
  return new Decimal(value.toString());
}

export function roundToTick(price: Decimal.Value, tickSize: Decimal.Value = '0.05'): Decimal {
  const p = new Decimal(price);
  const tick = new Decimal(tickSize);
  if (tick.lte(0)) return p.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  return p.div(tick).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).mul(tick).toDecimalPlaces(4);
}

export function floorToTick(price: Decimal.Value, tickSize: Decimal.Value = '0.05'): Decimal {
  const p = new Decimal(price);
  const tick = new Decimal(tickSize);
  if (tick.lte(0)) return p.toDecimalPlaces(4, Decimal.ROUND_DOWN);
  return p.div(tick).floor().mul(tick).toDecimalPlaces(4);
}

export function ceilToTick(price: Decimal.Value, tickSize: Decimal.Value = '0.05'): Decimal {
  const p = new Decimal(price);
  const tick = new Decimal(tickSize);
  if (tick.lte(0)) return p.toDecimalPlaces(4, Decimal.ROUND_UP);
  return p.div(tick).ceil().mul(tick).toDecimalPlaces(4);
}
