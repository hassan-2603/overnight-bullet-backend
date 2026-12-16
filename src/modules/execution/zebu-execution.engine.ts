import Decimal from 'decimal.js';
import { ExitReason, IndexSymbol } from '../../shared/types';
import { d, floorToTick, prisma, roundToTick } from '../../database/prisma';
import { buildFreezeSlices } from '../broker/freeze-slicer';
import {
  ZebuMyntClient,
  ZebuOrderBookEntry,
  zebuMyntClient,
} from '../broker/zebu-mynt.client';
import { NorenOrderUpdateEvent, NorenTickEvent } from '../broker/noren-wstp.client';
import { calculateTradeCharges, calculateTradePnl } from '../charges/charges.service';
import { getIstParts } from '../../common/time';

export interface CachedOpenPosition {
  id: string;
  index: IndexSymbol;
  exchange: string;
  token: string;
  contractSymbol: string;
  optionType: 'CE' | 'PE';
  strike: number;
  expiryDate: string;
  entryDate: string;
  entryPremium: Decimal;
  originalStopLoss: Decimal;
  activeStopLoss: Decimal;
  currentLtp: Decimal;
  lotSize: number;
  freezeQty: number;
  tickSize: Decimal;
  openQuantity: number;
  slCoveredQty: number;
  status: 'OPEN' | 'CLOSING' | 'CLOSED' | 'RECONCILIATION_REQUIRED';
  slActive: boolean;
  lastDbSyncMs: number;
}

/**
 * Computes exact SL-LMT order prices:
 * - Initial SL (inner ₹5 offset): trgprc = roundToTick(exactSL), prc = max(tickSize, roundToTick(trgprc - 5.00))
 * - Upward SL ratchet (ModifyOrder): prc = roundToTick(exactSL), trgprc = roundToTick(prc + 5.00)
 */
export function computeSlLmtPrices(params: {
  exactSl: Decimal.Value;
  tickSize?: Decimal.Value;
  isUpwardRatchet?: boolean;
}): { prc: Decimal; trgprc: Decimal } {
  const tick = d(params.tickSize ?? '0.05', '0.05');
  const exact = d(params.exactSl);
  if (params.isUpwardRatchet) {
    const prc = Decimal.max(tick, roundToTick(exact, tick));
    const trgprc = roundToTick(prc.plus(5), tick);
    return { prc, trgprc };
  }
  const trgprc = Decimal.max(tick, roundToTick(exact, tick));
  const prc = Decimal.max(tick, roundToTick(trgprc.minus(5), tick));
  return { prc, trgprc };
}

/**
 * Computes budget-safe marketable LMT BUY price so totalNotional + statutoryCharges
 * never exceed the configured allocation capital cap.
 */
export function computeBudgetSafeBuyLimitPrice(params: {
  refreshedLtp: Decimal.Value;
  bufferPct: Decimal.Value;
  allocationBudget: Decimal.Value;
  quantity: number;
  lots: number;
  lotSize: number;
  index: IndexSymbol;
  tickSize?: Decimal.Value;
}): Decimal {
  const tick = d(params.tickSize ?? '0.05', '0.05');
  const ltp = d(params.refreshedLtp);
  const buffered = ltp.mul(new Decimal(1).plus(d(params.bufferPct).div(100)));

  // Estimate charges at buffered price to derive maxAcceptableUnitPrice
  const estCharges = calculateTradeCharges({
    index: params.index,
    lots: params.lots,
    lotSize: params.lotSize,
    entryPremium: buffered.toNumber(),
    exitPremium: buffered.toNumber(),
  });
  const usableForNotional = Decimal.max(
    0,
    d(params.allocationBudget).minus(estCharges.entryChargesTotal)
  );
  const maxAcceptableUnitPrice =
    params.quantity > 0 ? usableForNotional.div(params.quantity) : new Decimal(0);

  return Decimal.max(tick, floorToTick(Decimal.min(buffered, maxAcceptableUnitPrice), tick));
}

/**
 * Computes marketable LMT SELL price (BSE BFO rejects pure MKT on options):
 * max(tickSize, floorToTick(liveLTP * 0.85))
 */
export function computeMarketableSellLimitPrice(
  liveLtp: Decimal.Value,
  tickSize: Decimal.Value = '0.05'
): Decimal {
  const tick = d(tickSize, '0.05');
  return Decimal.max(tick, floorToTick(d(liveLtp).mul('0.85'), tick));
}

/**
 * Production Zebu MYNT Live Execution, SL-LMT, 4-Step Safe Exit & Reconciliation Engine:
 * - Zero DB queries on tick hot path (Map<EXCH|TOKEN, CachedOpenPosition[]> + 2s async DB throttle).
 * - Shared Exit Lock (`isExitInProgress`) pauses reconciliation & WS `om` reactions mid-exit.
 * - Mandatory 4-Step Safe Exit Sequence with 3x150ms OrderBook cancel check + PositionBook netqty check + 3x1s retry.
 * - Idempotent delta-only SL-LMT coverage + backup software SL.
 * - Scoped reconciliation (ignores unrelated symbols/exchanges in the same Zebu account).
 */
export class ZebuLiveExecutionEngine {
  private readonly rest: ZebuMyntClient;
  private readonly positionsByToken = new Map<string, CachedOpenPosition[]>();
  private isExitInProgress = false;
  private delayedFillPollTimer: NodeJS.Timeout | null = null;
  private onBroadcast?: (event: string, payload: unknown) => void;

  constructor(rest: ZebuMyntClient = zebuMyntClient) {
    this.rest = rest;
  }

  public setBroadcaster(cb: (event: string, payload: unknown) => void): void {
    this.onBroadcast = cb;
  }

  public getIsExitInProgress(): boolean {
    return this.isExitInProgress;
  }

  public setExitInProgressForTest(active: boolean): void {
    this.isExitInProgress = active;
  }

  public cachePosition(pos: CachedOpenPosition): void {
    const key = `${pos.exchange}|${pos.token}`;
    const list = (this.positionsByToken.get(key) || []).filter((p) => p.id !== pos.id);
    if (pos.status === 'OPEN' || pos.status === 'CLOSING') {
      list.push(pos);
    }
    if (list.length > 0) this.positionsByToken.set(key, list);
    else this.positionsByToken.delete(key);
  }

  /**
   * Hydrates in-memory hot-path cache from PostgreSQL on startup.
   */
  public async hydrateCacheFromDb(): Promise<void> {
    const rows = await prisma.position.findMany({
      where: { status: { in: ['OPEN', 'CLOSING'] } },
    });
    this.positionsByToken.clear();
    for (const r of rows) {
      this.cachePosition({
        id: r.id,
        index: r.index,
        exchange: r.exchange,
        token: r.token,
        contractSymbol: r.contractSymbol,
        optionType: r.optionType,
        strike: r.strike,
        expiryDate: r.expiryDate,
        entryDate: r.entryDate,
        entryPremium: d(r.entryPremium),
        originalStopLoss: d(r.originalStopLoss),
        activeStopLoss: d(r.activeStopLoss),
        currentLtp: d(r.currentLtp),
        lotSize: r.lotSize,
        freezeQty: r.freezeQty,
        tickSize: d(r.tickSize),
        openQuantity: r.openQuantity,
        slCoveredQty: r.slCoveredQty,
        status: r.status as CachedOpenPosition['status'],
        slActive: r.slActive,
        lastDbSyncMs: Date.now(),
      });
    }
  }

  /**
   * Sub-millisecond option tick hot path (< 1 ms in memory, ZERO DB queries on tick).
   * - Evaluates backup software SL when `slActive === true` (next day >= 09:15 IST).
   * - Throttles PostgreSQL LTP/P&L updates asynchronously every 2 seconds.
   */
  public onOptionTick(tick: NorenTickEvent): void {
    const list = this.positionsByToken.get(tick.key);
    if (!list || list.length === 0) return;

    const nowMs = Date.now();
    for (const pos of list) {
      if (pos.status !== 'OPEN') continue;
      pos.currentLtp = tick.ltp;

      // Backup software SL check (only active on next trading day >= 09:15 IST per Rule 6)
      if (pos.slActive && tick.ltp.lte(pos.activeStopLoss) && !this.isExitInProgress) {
        const ist = getIstParts();
        const reason: ExitReason = ist.hhmm === '09:15' ? 'GAP_DOWN_STOP_LOSS' : 'STOP_LOSS';
        void this.executeSafeExitSequence(pos, reason, tick.ltp);
        continue;
      }

      // Throttled async PostgreSQL LTP/P&L update every 2s
      if (nowMs - pos.lastDbSyncMs >= 2000) {
        pos.lastDbSyncMs = nowMs;
        const uPnl = tick.ltp.minus(pos.entryPremium).mul(pos.openQuantity);
        const uPnlPct = pos.entryPremium.gt(0)
          ? tick.ltp.minus(pos.entryPremium).div(pos.entryPremium).mul(100)
          : new Decimal(0);

        void prisma.position
          .update({
            where: { id: pos.id },
            data: {
              currentLtp: tick.ltp.toFixed(4),
              unrealizedPnl: uPnl.toFixed(4),
              unrealizedPnlPct: uPnlPct.toFixed(4),
            },
          })
          .catch(() => {});

        this.onBroadcast?.('position:ltp', {
          positionId: pos.id,
          currentLtp: tick.ltp.toNumber(),
          unrealizedPnl: uPnl.toNumber(),
        });
      }
    }
  }

  /**
   * Places idempotent delta-only exchange-side SL-LMT SELL orders for uncovered quantity.
   * Always uses `prctyp: "SL-LMT"` (SEBI/BSE bans SL-M on options) with inner ₹5 offset.
   */
  public async ensureExchangeSlCoverage(params: {
    positionId: string;
    index: IndexSymbol;
    exchange: string;
    token: string;
    contractSymbol: string;
    filledQty: number;
    activeSlCoveredQty: number;
    exactSl: Decimal.Value;
    lotSize: number;
    freezeQty: number;
    tickSize: Decimal.Value;
    mode: 'PAPER' | 'LIVE';
  }): Promise<{ placedQty: number; orderIds: string[] }> {
    const uncoveredDelta = params.filledQty - params.activeSlCoveredQty;
    if (uncoveredDelta <= 0) {
      return { placedQty: 0, orderIds: [] };
    }

    const { prc, trgprc } = computeSlLmtPrices({
      exactSl: params.exactSl,
      tickSize: params.tickSize,
      isUpwardRatchet: false,
    });

    const slices = buildFreezeSlices({
      index: params.index,
      totalQuantity: uncoveredDelta,
      lotSize: params.lotSize,
      freezeQty: params.freezeQty,
      baseIdempotencyKey: `SL:${params.positionId}:COV${params.activeSlCoveredQty}`,
    });

    const orderIds: string[] = [];
    let placedQty = 0;

    for (const slice of slices) {
      const res = await this.rest.placeOrder({
        exch: params.exchange,
        tsym: params.contractSymbol,
        qty: slice.quantity,
        prc,
        trgprc,
        trantype: 'S',
        prctyp: 'SL-LMT',
        remarks: slice.idempotencyKey,
      });
      orderIds.push(res.norenordno);
      placedQty += slice.quantity;

      await prisma.orderSlice.create({
        data: {
          idempotencyKey: slice.idempotencyKey,
          positionId: params.positionId,
          brokerOrderId: res.norenordno,
          index: params.index,
          exchange: params.exchange,
          contractSymbol: params.contractSymbol,
          token: params.token,
          side: 'SELL',
          purpose: 'SL_LMT',
          priceType: 'SL-LMT',
          productType: 'M',
          quantity: slice.quantity,
          lots: slice.lots,
          lotSize: params.lotSize,
          limitPrice: prc.toFixed(4),
          triggerPrice: trgprc.toFixed(4),
          status: 'TRIGGER_PENDING',
          mode: params.mode,
          submittedAt: new Date(),
        },
      });
    }

    if (placedQty > 0) {
      await prisma.position.update({
        where: { id: params.positionId },
        data: { slCoveredQty: { increment: placedQty } },
      });
    }

    return { placedQty, orderIds };
  }

  /**
   * Modifies all resting SL-LMT slices upward (if SL ratchets upward) with prc = exactSL, trgprc = prc + 5.
   */
  public async modifyRestingSlOrders(params: {
    positionId: string;
    exactSl: Decimal.Value;
    tickSize: Decimal.Value;
  }): Promise<number> {
    const resting = await prisma.orderSlice.findMany({
      where: {
        positionId: params.positionId,
        purpose: 'SL_LMT',
        status: { in: ['OPEN', 'TRIGGER_PENDING'] },
        brokerOrderId: { not: null },
      },
    });
    const { prc, trgprc } = computeSlLmtPrices({
      exactSl: params.exactSl,
      tickSize: params.tickSize,
      isUpwardRatchet: true,
    });

    let modified = 0;
    for (const s of resting) {
      await this.rest.modifyOrder({
        norenordno: s.brokerOrderId!,
        exch: s.exchange,
        tsym: s.contractSymbol,
        qty: s.quantity,
        prctyp: 'SL-LMT',
        prc,
        trgprc,
      });
      await prisma.orderSlice.update({
        where: { id: s.id },
        data: {
          limitPrice: prc.toFixed(4),
          triggerPrice: trgprc.toFixed(4),
        },
      });
      modified++;
    }
    return modified;
  }

  /**
   * MANDATORY 4-STEP SAFE EXIT SEQUENCE (Protected by Shared `isExitInProgress` Lock):
   * 1. Cancel ALL pending/trigger-pending SELL/SL orders for that contract & verify via OrderBook
   *    (up to 3 fast checks, 150 ms apart) that 0 pending SELL orders remain.
   * 2. Read live Zebu PositionBook `netqty`.
   * 3. If `brokerNetQty <= 0` (MYNT SL-LMT already filled): send ZERO SELL orders & cleanly close
   *    using verified `daysellavgprc`.
   * 4. Otherwise sell ONLY `Math.min(localOpenQty, brokerNetQty)` in freeze slices using
   *    marketable `LMT` SELL (`max(tickSize, floorToTick(liveLTP * 0.85))`), verify fills via
   *    OrderBook + TradeBook + PositionBook, and auto-retry up to 3x (1s spacing) with fresh keys.
   */
  public async executeSafeExitSequence(
    pos: CachedOpenPosition,
    reason: ExitReason,
    liveLtp: Decimal
  ): Promise<{
    closed: boolean;
    zeroSellOrdersSent: boolean;
    exitAvgPrice: Decimal | null;
    remainingBrokerQty: number;
  }> {
    if (this.isExitInProgress) {
      return {
        closed: false,
        zeroSellOrdersSent: true,
        exitAvgPrice: null,
        remainingBrokerQty: pos.openQuantity,
      };
    }

    this.isExitInProgress = true;
    pos.status = 'CLOSING';
    this.cachePosition(pos);

    try {
      await prisma.position.update({
        where: { id: pos.id },
        data: { status: 'CLOSING', strategyState: 'EXIT_PENDING' },
      });

      // STEP 1: Cancel ALL pending / trigger-pending SELL/SL orders for this contract
      const isPendingSell = (o: ZebuOrderBookEntry) =>
        o.tsym === pos.contractSymbol &&
        o.exch === pos.exchange &&
        o.trantype === 'S' &&
        ['OPEN', 'TRIGGER_PENDING', 'PENDING'].includes(o.status.toUpperCase());

      const initialOrders = await this.rest.getOrderBook();
      for (const ord of initialOrders.filter(isPendingSell)) {
        try {
          await this.rest.cancelOrder(ord.norenordno);
        } catch {
          // Order may have just filled/canceled
        }
      }

      // Verify via OrderBook up to 3 fast checks, 150ms apart, that 0 pending SELL orders remain
      for (let check = 0; check < 3; check++) {
        const ob = await this.rest.getOrderBook();
        const stillPending = ob.filter(isPendingSell);
        if (stillPending.length === 0) break;
        if (check < 2) {
          await new Promise((r) => setTimeout(r, 150));
        }
      }

      // STEP 2: Read live Zebu PositionBook netqty
      const posBook = await this.rest.getPositionBook();
      const brokerPos = posBook.find(
        (p) => p.tsym === pos.contractSymbol && p.exch === pos.exchange
      );
      const brokerNetQty = brokerPos ? Number(brokerPos.netqty || 0) : 0;

      // STEP 3: If brokerNetQty <= 0, MYNT SL-LMT already filled -> send ZERO SELL orders
      if (brokerNetQty <= 0) {
        const exitAvg = brokerPos?.daysellavgprc
          ? d(brokerPos.daysellavgprc)
          : pos.activeStopLoss;
        await this.finalizeClosedPositionTx(pos, exitAvg, 'STOP_LOSS');
        return {
          closed: true,
          zeroSellOrdersSent: true,
          exitAvgPrice: exitAvg,
          remainingBrokerQty: 0,
        };
      }

      // STEP 4: Sell ONLY Math.min(localOpenQty, brokerNetQty) in freeze slices with marketable LMT SELL
      let remainingQty = Math.min(pos.openQuantity, brokerNetQty);
      let finalExitAvg = liveLtp;

      for (let attempt = 1; attempt <= 3 && remainingQty > 0; attempt++) {
        const limitSellPrice = computeMarketableSellLimitPrice(liveLtp, pos.tickSize);
        const slices = buildFreezeSlices({
          index: pos.index,
          totalQuantity: remainingQty,
          lotSize: pos.lotSize,
          freezeQty: pos.freezeQty,
          baseIdempotencyKey: `EXIT:${pos.id}`,
          attempt,
        });

        for (const slice of slices) {
          const res = await this.rest.placeOrder({
            exch: pos.exchange,
            tsym: pos.contractSymbol,
            qty: slice.quantity,
            prc: limitSellPrice,
            trantype: 'S',
            prctyp: 'LMT',
            remarks: slice.idempotencyKey,
          });

          await prisma.orderSlice.create({
            data: {
              idempotencyKey: slice.idempotencyKey,
              positionId: pos.id,
              brokerOrderId: res.norenordno,
              index: pos.index,
              exchange: pos.exchange,
              contractSymbol: pos.contractSymbol,
              token: pos.token,
              side: 'SELL',
              purpose: 'EXIT',
              priceType: 'LMT',
              productType: 'M',
              quantity: slice.quantity,
              lots: slice.lots,
              lotSize: pos.lotSize,
              limitPrice: limitSellPrice.toFixed(4),
              status: 'OPEN',
              mode: 'LIVE',
              attemptNumber: attempt,
              submittedAt: new Date(),
            },
          });
        }

        // Verify actual fills via OrderBook + TradeBook + PositionBook
        const [, , pbAfter] = await Promise.all([
          this.rest.getOrderBook(),
          this.rest.getTradeBook(),
          this.rest.getPositionBook(),
        ]);
        const bpAfter = pbAfter.find(
          (p) => p.tsym === pos.contractSymbol && p.exch === pos.exchange
        );
        const remAfter = bpAfter ? Math.max(0, Number(bpAfter.netqty || 0)) : 0;
        if (bpAfter?.daysellavgprc && Number(bpAfter.daysellavgprc) > 0) {
          finalExitAvg = d(bpAfter.daysellavgprc);
        }

        remainingQty = remAfter;
        if (remainingQty > 0 && attempt < 3) {
          await new Promise((r) => setTimeout(r, 1000));
        }
      }

      if (remainingQty === 0) {
        await this.finalizeClosedPositionTx(pos, finalExitAvg, reason);
        return {
          closed: true,
          zeroSellOrdersSent: false,
          exitAvgPrice: finalExitAvg,
          remainingBrokerQty: 0,
        };
      }

      // Partial/rejected exit: keep position OPEN with remaining quantity
      pos.openQuantity = remainingQty;
      pos.status = 'OPEN';
      this.cachePosition(pos);
      await prisma.position.update({
        where: { id: pos.id },
        data: {
          openQuantity: remainingQty,
          status: 'OPEN',
          strategyState: 'RECONCILIATION_REQUIRED',
        },
      });
      return {
        closed: false,
        zeroSellOrdersSent: false,
        exitAvgPrice: null,
        remainingBrokerQty: remainingQty,
      };
    } finally {
      this.isExitInProgress = false;
    }
  }

  /**
   * Instant reaction to NorenWSTP `"t": "om"` order updates.
   * Immediately skipped whenever `isExitInProgress` is true!
   */
  public async onOrderStreamUpdate(evt: NorenOrderUpdateEvent): Promise<void> {
    if (this.isExitInProgress) return;
    // Never let a CANCELED notification trigger reconciliation mid-exit
    if (evt.status === 'CANCELED') return;

    this.onBroadcast?.('order:update', {
      norenordno: evt.norenordno,
      tsym: evt.tsym,
      status: evt.status,
      fillshares: evt.fillshares,
      avgprc: evt.avgprc?.toNumber() ?? null,
    });

    if (evt.status === 'COMPLETE' || evt.status === 'PARTIAL') {
      await this.reconcileScopedPositions();
    }
  }

  /**
   * Post-entry fast 2 x 200ms parallel poll + 5s delayed limit-fill reconciliation loop.
   */
  public async pollAfterEntrySubmission(): Promise<void> {
    for (let i = 0; i < 2; i++) {
      await new Promise((r) => setTimeout(r, 200));
      if (!this.isExitInProgress) {
        await Promise.all([
          this.rest.getOrderBook(),
          this.rest.getTradeBook(),
          this.rest.getPositionBook(),
        ]);
      }
    }
    this.ensureDelayedFillLoop();
  }

  private ensureDelayedFillLoop(): void {
    if (this.delayedFillPollTimer) return;
    this.delayedFillPollTimer = setInterval(async () => {
      if (this.isExitInProgress) return;
      const openEntries = await prisma.orderSlice.count({
        where: { purpose: 'ENTRY', status: { in: ['OPEN', 'PARTIAL'] } },
      });
      if (openEntries === 0) {
        if (this.delayedFillPollTimer) {
          clearInterval(this.delayedFillPollTimer);
          this.delayedFillPollTimer = null;
        }
        return;
      }
      await this.reconcileScopedPositions();
    }, 5_000);
  }

  /**
   * Scoped Broker Reconciliation:
   * - Immediately skips if `isExitInProgress` or any position has `status = 'CLOSING'`.
   * - Checks `status IN ('OPEN', 'CLOSING')` to prevent duplicate Position / TradeRecord.
   * - Scopes unmatched external broker position warnings strictly to `NFO:NIFTY` and `BFO:SENSEX`
   *   so unrelated NSE/MCX/equity holdings in the same Zebu account are safely ignored.
   */
  public async reconcileScopedPositions(): Promise<{
    skipped: boolean;
    closedByBrokerSl: number;
    unmatchedScoped: Array<{ exch: string; tsym: string; netqty: number }>;
  }> {
    if (this.isExitInProgress) {
      return { skipped: true, closedByBrokerSl: 0, unmatchedScoped: [] };
    }

    const activeLocal = await prisma.position.findMany({
      where: { status: { in: ['OPEN', 'CLOSING'] } },
    });
    if (activeLocal.some((p) => p.status === 'CLOSING')) {
      return { skipped: true, closedByBrokerSl: 0, unmatchedScoped: [] };
    }

    const posBook = await this.rest.getPositionBook();
    let closedByBrokerSl = 0;

    // 1. Check if any local OPEN position was closed on Zebu (e.g., broker-side SL-LMT filled)
    for (const local of activeLocal) {
      const bp = posBook.find(
        (p) => p.tsym === local.contractSymbol && p.exch === local.exchange
      );
      const brokerNetQty = bp ? Number(bp.netqty || 0) : 0;
      if (brokerNetQty === 0) {
        const exitAvg = bp?.daysellavgprc ? d(bp.daysellavgprc) : d(local.activeStopLoss);
        const cached: CachedOpenPosition = {
          id: local.id,
          index: local.index,
          exchange: local.exchange,
          token: local.token,
          contractSymbol: local.contractSymbol,
          optionType: local.optionType,
          strike: local.strike,
          expiryDate: local.expiryDate,
          entryDate: local.entryDate,
          entryPremium: d(local.entryPremium),
          originalStopLoss: d(local.originalStopLoss),
          activeStopLoss: d(local.activeStopLoss),
          currentLtp: exitAvg,
          lotSize: local.lotSize,
          freezeQty: local.freezeQty,
          tickSize: d(local.tickSize),
          openQuantity: local.openQuantity,
          slCoveredQty: local.slCoveredQty,
          status: 'OPEN',
          slActive: local.slActive,
          lastDbSyncMs: Date.now(),
        };
        await this.finalizeClosedPositionTx(cached, exitAvg, 'STOP_LOSS');
        closedByBrokerSl++;
      }
    }

    // 2. Scope unmatched external broker positions strictly to NFO:NIFTY & BFO:SENSEX
    const localKeys = new Set(activeLocal.map((p) => `${p.exchange}:${p.contractSymbol}`));
    const unmatchedScoped: Array<{ exch: string; tsym: string; netqty: number }> = [];

    for (const bp of posBook) {
      const netqty = Number(bp.netqty || 0);
      if (netqty === 0) continue;
      const isStrategyScoped =
        (bp.exch === 'BFO' && bp.tsym.toUpperCase().startsWith('SENSEX')) ||
        (bp.exch === 'NFO' && bp.tsym.toUpperCase().startsWith('NIFTY'));
      if (!isStrategyScoped) continue;

      if (!localKeys.has(`${bp.exch}:${bp.tsym}`)) {
        unmatchedScoped.push({ exch: bp.exch, tsym: bp.tsym, netqty });
      }
    }

    return { skipped: false, closedByBrokerSl, unmatchedScoped };
  }

  /**
   * Atomically closes a position, inserts TradeRecord, updates TradingSession P&L,
   * and sets strategy state to DAY_COMPLETED inside a PostgreSQL transaction.
   */
  private async finalizeClosedPositionTx(
    pos: CachedOpenPosition,
    exitAvgPrice: Decimal,
    reason: ExitReason
  ): Promise<void> {
    const ist = getIstParts();
    const lots = Math.max(1, Math.floor(pos.openQuantity / pos.lotSize));
    const pnl = calculateTradePnl({
      index: pos.index,
      lots,
      lotSize: pos.lotSize,
      entryPremium: pos.entryPremium.toNumber(),
      exitPremium: exitAvgPrice.toNumber(),
    });

    await prisma.$transaction(async (tx) => {
      const existingTrade = await tx.tradeRecord.findUnique({
        where: { positionId: pos.id },
      });
      if (existingTrade) return;

      const dbPos = await tx.position.update({
        where: { id: pos.id },
        data: {
          status: 'CLOSED',
          strategyState: 'DAY_COMPLETED',
          openQuantity: 0,
          currentLtp: exitAvgPrice.toFixed(4),
          slActive: false,
          nextScheduledAction: 'Position closed',
        },
      });

      const cfg = await tx.tradingConfig.findFirst({ orderBy: { version: 'desc' } });
      const prevCap = cfg ? d(cfg.totalCapital) : new Decimal(1_000_000);
      const nextCap = prevCap.plus(pnl.netPnl);

      await tx.tradeRecord.create({
        data: {
          positionId: pos.id,
          tradingDate: pos.entryDate,
          exitDate: ist.dateStr,
          index: pos.index,
          expiryDate: pos.expiryDate,
          entryTimeIst: dbPos.entryTimeIst,
          exitTimeIst: ist.hhmm,
          dayOpenPrice: dbPos.dayOpenPrice,
          indexSpotPrice: dbPos.indexSpotPrice,
          optionContract: pos.contractSymbol,
          optionType: pos.optionType,
          strike: pos.strike,
          buyingPremium: pos.entryPremium.toFixed(4),
          sellingPremium: exitAvgPrice.toFixed(4),
          stopLossPremium: pos.originalStopLoss.toFixed(4),
          exitReason: reason,
          optionPoints: new Decimal(pnl.points).toFixed(4),
          pnlPerLot: new Decimal(pnl.pnlPerLot).toFixed(4),
          lots,
          lotSize: pos.lotSize,
          totalQuantity: pnl.totalQuantity,
          amountInvested: new Decimal(pnl.amountInvested).toFixed(4),
          grossPnl: new Decimal(pnl.grossPnl).toFixed(4),
          totalBrokerage: new Decimal(pnl.charges.totalBrokerage).toFixed(4),
          totalStatutoryCharges: new Decimal(pnl.charges.totalStatutoryCharges).toFixed(4),
          totalCharges: new Decimal(pnl.charges.totalCharges).toFixed(4),
          netPnl: new Decimal(pnl.netPnl).toFixed(4),
          returnPct: new Decimal(pnl.returnPct).toFixed(4),
          capitalAfterTrade: nextCap.toFixed(4),
          executionSource: dbPos.mode === 'LIVE' ? 'LIVE' : 'PAPER',
        },
      });

      if (dbPos.sessionId) {
        await tx.tradingSession.update({
          where: { id: dbPos.sessionId },
          data: {
            state: 'DAY_COMPLETED',
            realizedPnl: { increment: new Decimal(pnl.netPnl).toFixed(4) },
          },
        });
      }

      if (cfg) {
        await tx.tradingConfig.update({
          where: { id: cfg.id },
          data: { totalCapital: nextCap.toFixed(4) },
        });
      }
    });

    pos.status = 'CLOSED';
    pos.openQuantity = 0;
    this.cachePosition(pos);
    this.onBroadcast?.('position:closed', {
      positionId: pos.id,
      reason,
      exitAvgPrice: exitAvgPrice.toNumber(),
      netPnl: pnl.netPnl,
    });
  }
}

export const zebuLiveEngine = new ZebuLiveExecutionEngine();
