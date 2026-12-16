import { IndexSymbol } from '../../shared/types';

export const DEFAULT_FREEZE_QTY: Record<IndexSymbol, number> = {
  SENSEX: 1000, // BSE BFO SENSEX freeze quantity fallback
  NIFTY: 1800,  // NSE NFO NIFTY freeze quantity fallback
};

export interface OrderSlicePlan {
  sliceIndex: number;
  quantity: number;
  lots: number;
  idempotencyKey: string;
}

/**
 * Slices any order quantity exceeding live exchange `frzqty` (with safe fallbacks:
 * 1,000 for BFO SENSEX, 1,800 for NFO NIFTY) into sequential valid `lotSize`-multiple
 * child slices, each with a monotonic unique `idempotencyKey`.
 */
export function buildFreezeSlices(params: {
  index: IndexSymbol;
  totalQuantity: number;
  lotSize: number;
  freezeQty?: number | null;
  baseIdempotencyKey: string;
  attempt?: number;
}): OrderSlicePlan[] {
  const { index, totalQuantity, lotSize, baseIdempotencyKey, attempt = 1 } = params;
  if (totalQuantity <= 0 || lotSize <= 0) return [];

  const rawFreeze =
    params.freezeQty && params.freezeQty >= lotSize
      ? params.freezeQty
      : DEFAULT_FREEZE_QTY[index];

  // Ensure each slice is a valid multiple of lotSize and <= rawFreeze
  const maxSliceQty = Math.max(lotSize, Math.floor(rawFreeze / lotSize) * lotSize);

  const slices: OrderSlicePlan[] = [];
  let remaining = Math.floor(totalQuantity / lotSize) * lotSize;
  let sliceIndex = 1;

  while (remaining > 0) {
    const qty = Math.min(remaining, maxSliceQty);
    slices.push({
      sliceIndex,
      quantity: qty,
      lots: Math.floor(qty / lotSize),
      idempotencyKey: `${baseIdempotencyKey}:A${attempt}:S${sliceIndex}`,
    });
    remaining -= qty;
    sliceIndex++;
  }

  return slices;
}
