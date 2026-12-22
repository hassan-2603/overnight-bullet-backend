import Decimal from 'decimal.js';
import { ExitReason, IndexSymbol, LivePositionDTO, StrategyState } from '../../shared/types';
import { d, floorToTick, prisma, roundToTick } from '../../database/prisma';
import { buildFreezeSlices } from '../broker/freeze-slicer';
import {
  ZebuMyntClient,
  ZebuOrderBookEntry,
  zebuMyntClient,
} from '../broker/zebu-mynt.client';
import { NorenOrderUpdateEvent, NorenTickEvent, norenWstpClient } from '../broker/noren-wstp.client';
import { calculateTradeCharges, calculateTradePnl } from '../charges/charges.service';
import {
  calculateAtmStrike,
  calculatePositionSizing,
  calculateStopLossPremium,
  evaluateSignalDirection,
} from '../strategy/strategy-rules';
import { realtimeCandleService } from '../market-data/realtime-candle.service';
import { zebuSessionService } from '../broker/zebu-session.service';
import {
  StrategyZebuAuthService,
  overnightSensex0920AuthService,
} from '../broker/strategy-zebu-auth.service';
import { store } from '../../database/store';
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
  exitTimeIst?: string;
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
  private readonly sensex0920Auth: StrategyZebuAuthService;
  private readonly positionsByToken = new Map<string, CachedOpenPosition[]>();
  private isExitInProgress = false;
  private delayedFillPollTimer: NodeJS.Timeout | null = null;
  private onBroadcast?: (event: string, payload: unknown) => void;

  constructor(
    rest: ZebuMyntClient = zebuMyntClient,
    sensex0920Auth: StrategyZebuAuthService = overnightSensex0920AuthService
  ) {
    this.rest = rest;
    this.sensex0920Auth = sensex0920Auth;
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
        exitTimeIst: r.exitTimeIst,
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

      // Stop-loss disabled: hold overnight and exit all positions at 09:16 IST mandatory exit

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
    liveLtp: Decimal,
    brokerClient: ZebuMyntClient = this.rest
  ): Promise<{
    closed: boolean;
    zeroSellOrdersSent: boolean;
    exitAvgPrice: Decimal | null;
    remainingBrokerQty: number;
  }> {
    // Wait up to 15s if another position's exit is currently running (never drop Position #2)
    const waitStart = Date.now();
    while (this.isExitInProgress && Date.now() - waitStart < 15_000) {
      await new Promise((r) => setTimeout(r, 200));
    }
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

      const initialOrders = await brokerClient.getOrderBook();
      for (const ord of initialOrders.filter(isPendingSell)) {
        try {
          await brokerClient.cancelOrder(ord.norenordno);
        } catch {
          // Order may have just filled/canceled
        }
      }

      // Verify via OrderBook up to 3 fast checks, 150ms apart, that 0 pending SELL orders remain
      for (let check = 0; check < 3; check++) {
        const ob = await brokerClient.getOrderBook();
        const stillPending = ob.filter(isPendingSell);
        if (stillPending.length === 0) break;
        if (check < 2) {
          await new Promise((r) => setTimeout(r, 150));
        }
      }

      // STEP 2: Read live Zebu PositionBook netqty
      const posBook = await brokerClient.getPositionBook();
      const brokerPos = posBook.find(
        (p) => p.tsym === pos.contractSymbol && p.exch === pos.exchange
      );
      const brokerNetQty = brokerPos ? Number(brokerPos.netqty || 0) : 0;

      // STEP 3: If brokerNetQty <= 0, position is already flat on Zebu -> send ZERO SELL orders
      if (brokerNetQty <= 0) {
        const exitAvg =
          brokerPos?.daysellavgprc && Number(brokerPos.daysellavgprc) > 0
            ? d(brokerPos.daysellavgprc)
            : liveLtp;
        const closeReason: ExitReason = exitAvg.gt(pos.entryPremium) ? 'PROFIT' : 'LOSS';
        await this.finalizeClosedPositionTx(pos, exitAvg, closeReason);
        return {
          closed: true,
          zeroSellOrdersSent: true,
          exitAvgPrice: exitAvg,
          remainingBrokerQty: 0,
        };
      }

      // STEP 4: Sell ONLY Math.min(localOpenQty, brokerNetQty) in freeze slices with marketable LMT SELL.
      // Track fills strictly against THIS leg's targetSellQty so a 09:16 SENSEX exit NEVER touches a 09:20 SENSEX leg on the same tsym!
      const targetSellQty = Math.min(pos.openQuantity, brokerNetQty);
      let remainingQty = targetSellQty;
      let finalExitAvg = liveLtp;
      const submittedExitOrderIds = new Set<string>();

      let attemptLtp = liveLtp;
      for (let attempt = 1; attempt <= 3 && remainingQty > 0; attempt++) {
        // Before any retry (attempt >= 2), cancel lingering SELL orders belonging to THIS exit & re-verify fills
        if (attempt > 1) {
          const retryOrders = await brokerClient.getOrderBook();
          for (const ord of retryOrders.filter(
            (o) => isPendingSell(o) && submittedExitOrderIds.has(o.norenordno)
          )) {
            try {
              await brokerClient.cancelOrder(ord.norenordno);
            } catch {
              // Already filled/canceled
            }
          }
          await new Promise((r) => setTimeout(r, 200));
          const [retryOb, retryPb] = await Promise.all([
            brokerClient.getOrderBook(),
            brokerClient.getPositionBook(),
          ]);
          const retryBp = retryPb.find(
            (p) => p.tsym === pos.contractSymbol && p.exch === pos.exchange
          );
          const retryNet = retryBp ? Math.max(0, Number(retryBp.netqty || 0)) : 0;
          const ownFilledRetry = retryOb
            .filter((o) => submittedExitOrderIds.has(o.norenordno))
            .reduce((acc, o) => acc + Math.max(0, Number(o.fillshares || 0)), 0);
          const brokerReducedRetry = Math.max(0, brokerNetQty - retryNet);
          const soldSoFarRetry = Math.max(ownFilledRetry, brokerReducedRetry);
          if (retryBp?.daysellavgprc && Number(retryBp.daysellavgprc) > 0) {
            finalExitAvg = d(retryBp.daysellavgprc);
          }
          remainingQty = Math.min(Math.max(0, targetSellQty - soldSoFarRetry), retryNet);
          if (remainingQty <= 0) break;

          const refreshedQuote = await brokerClient.getQuotes(pos.exchange, pos.token).catch(() => null);
          if (refreshedQuote && refreshedQuote.lp.gt(0)) {
            attemptLtp = refreshedQuote.lp;
          }
        }

        const limitSellPrice = computeMarketableSellLimitPrice(attemptLtp, pos.tickSize);
        const slices = buildFreezeSlices({
          index: pos.index,
          totalQuantity: remainingQty,
          lotSize: pos.lotSize,
          freezeQty: pos.freezeQty,
          baseIdempotencyKey: `EXIT:${pos.id}`,
          attempt,
        });

        for (const slice of slices) {
          try {
            const res = await brokerClient.placeOrder({
              exch: pos.exchange,
              tsym: pos.contractSymbol,
              qty: slice.quantity,
              prc: limitSellPrice,
              trantype: 'S',
              prctyp: 'LMT',
              remarks: slice.idempotencyKey,
            });
            submittedExitOrderIds.add(res.norenordno);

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
          } catch (sliceErr) {
            // Log transient slice error and continue; PositionBook check + next attempt will close any remaining qty
            await prisma.executionLog
              .create({
                data: {
                  level: 'WARN',
                  category: 'EXIT',
                  action: 'EXIT_SLICE_ERROR',
                  entityType: 'Position',
                  entityId: pos.id,
                  message: `Attempt ${attempt} slice (${slice.quantity} qty) error for ${pos.contractSymbol}: ${(sliceErr as Error).message}`,
                },
              })
              .catch(() => {});
          }
        }

        // Allow 400ms for exchange fills to settle before verifying OrderBook + PositionBook
        await new Promise((r) => setTimeout(r, 400));

        // Verify actual fills via OrderBook + TradeBook + PositionBook
        const [obAfter, , pbAfter] = await Promise.all([
          brokerClient.getOrderBook(),
          brokerClient.getTradeBook(),
          brokerClient.getPositionBook(),
        ]);
        const bpAfter = pbAfter.find(
          (p) => p.tsym === pos.contractSymbol && p.exch === pos.exchange
        );
        const remAfter = bpAfter ? Math.max(0, Number(bpAfter.netqty || 0)) : 0;

        // Compute fills strictly for THIS exit's orders + broker netqty reduction (safe for 2 legs on same tsym)
        const ownExitOrders = obAfter.filter((o) => submittedExitOrderIds.has(o.norenordno));
        let ownFilledQty = 0;
        let ownWeightedVal = new Decimal(0);
        for (const o of ownExitOrders) {
          const fq = Math.max(0, Number(o.fillshares || 0));
          ownFilledQty += fq;
          if (fq > 0 && o.avgprc && Number(o.avgprc) > 0) {
            ownWeightedVal = ownWeightedVal.plus(d(o.avgprc).mul(fq));
          }
        }
        if (ownFilledQty > 0 && ownWeightedVal.gt(0)) {
          finalExitAvg = ownWeightedVal.div(ownFilledQty);
        } else if (bpAfter?.daysellavgprc && Number(bpAfter.daysellavgprc) > 0) {
          finalExitAvg = d(bpAfter.daysellavgprc);
        }

        const brokerReducedBy = Math.max(0, brokerNetQty - remAfter);
        const soldSoFar = Math.max(ownFilledQty, brokerReducedBy);
        remainingQty = Math.min(Math.max(0, targetSellQty - soldSoFar), remAfter);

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
    } catch (exitErr) {
      // Never leave position stuck in CLOSING if an unexpected error aborted the exit
      pos.status = 'OPEN';
      this.cachePosition(pos);
      await prisma.position
        .update({
          where: { id: pos.id },
          data: { status: 'OPEN', strategyState: 'RECONCILIATION_REQUIRED' },
        })
        .catch(() => {});
      throw exitErr;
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
      try {
        await this.promoteDelayedEntrySlices();
      } catch {
        // Retry on next 5s tick
      }
      const openEntries = await prisma.orderSlice.count({
        where: { purpose: 'ENTRY', status: { in: ['OPEN', 'PARTIAL'] } },
      });
      if (openEntries === 0 && this.delayedFillPollTimer) {
        clearInterval(this.delayedFillPollTimer);
        this.delayedFillPollTimer = null;
      }
    }, 5_000);
  }

  /**
   * Checks ONLY Overnight Bullet's own OPEN/PARTIAL ENTRY OrderSlices in Zebu OrderBook
   * (NEVER imports or touches any pre-existing broker positions).
   * Promotes any delayed fills into the matching Position so localOpenQty matches filled slices.
   */
  public async promoteDelayedEntrySlices(): Promise<void> {
    const pendingSlices = await prisma.orderSlice.findMany({
      where: { purpose: 'ENTRY', status: { in: ['OPEN', 'PARTIAL'] }, brokerOrderId: { not: null } },
    });
    if (pendingSlices.length === 0) return;

    const mainSlices = pendingSlices.filter((s) => !s.idempotencyKey.startsWith('LIVE_ENTRY:SENSEX_0920'));
    const s0920Slices = pendingSlices.filter((s) => s.idempotencyKey.startsWith('LIVE_ENTRY:SENSEX_0920'));

    const obById = new Map<string, ZebuOrderBookEntry>();
    if (mainSlices.length > 0 && this.rest.isAuthenticated()) {
      const mainOb = await this.rest.getOrderBook().catch(() => []);
      for (const o of mainOb) obById.set(o.norenordno, o);
    }
    if (s0920Slices.length > 0) {
      const s0920Session = await this.sensex0920Auth.getActiveSession().catch(() => null);
      if (s0920Session) {
        const s0920Ob = await this.sensex0920Auth.getDedicatedClient().getOrderBook().catch(() => []);
        for (const o of s0920Ob) obById.set(o.norenordno, o);
      }
    }

    for (const slice of pendingSlices) {
      const ob = obById.get(slice.brokerOrderId!);
      if (!ob) continue;
      const st = ob.status.toUpperCase();
      const fillQty = Math.max(0, Number(ob.fillshares || 0));
      const avgPx = ob.avgprc && Number(ob.avgprc) > 0 ? d(ob.avgprc) : d(slice.limitPrice || 0);

      const deltaQty = fillQty - slice.filledQuantity;
      const nextStatus =
        st === 'COMPLETE'
          ? 'COMPLETE'
          : st === 'REJECTED'
          ? 'REJECTED'
          : st === 'CANCELED'
          ? 'CANCELED'
          : fillQty > 0
          ? 'PARTIAL'
          : 'OPEN';

      if (deltaQty > 0 || nextStatus !== slice.status) {
        await prisma.orderSlice.update({
          where: { id: slice.id },
          data: {
            filledQuantity: fillQty,
            averagePrice: avgPx.gt(0) ? avgPx.toFixed(4) : slice.averagePrice,
            status: nextStatus,
            rejectionReason: ob.rejreason || null,
            completedAt: ['COMPLETE', 'REJECTED', 'CANCELED'].includes(nextStatus)
              ? new Date()
              : null,
          },
        });
      }

      if (deltaQty > 0 && slice.positionId) {
        const updatedPos = await prisma.position.update({
          where: { id: slice.positionId },
          data: {
            quantity: { increment: deltaQty },
            openQuantity: { increment: deltaQty },
            lots: { increment: Math.floor(deltaQty / slice.lotSize) },
          },
        });
        this.cachePosition({
          id: updatedPos.id,
          index: updatedPos.index,
          exchange: updatedPos.exchange,
          token: updatedPos.token,
          contractSymbol: updatedPos.contractSymbol,
          optionType: updatedPos.optionType,
          strike: updatedPos.strike,
          expiryDate: updatedPos.expiryDate,
          entryDate: updatedPos.entryDate,
          entryPremium: d(updatedPos.entryPremium),
          originalStopLoss: d(updatedPos.originalStopLoss),
          activeStopLoss: d(updatedPos.activeStopLoss),
          currentLtp: d(updatedPos.currentLtp),
          lotSize: updatedPos.lotSize,
          freezeQty: updatedPos.freezeQty,
          tickSize: d(updatedPos.tickSize),
          openQuantity: updatedPos.openQuantity,
          slCoveredQty: updatedPos.slCoveredQty,
          status: updatedPos.status as CachedOpenPosition['status'],
          slActive: updatedPos.slActive,
          lastDbSyncMs: Date.now(),
        });
      }
    }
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
      where: { status: { in: ['OPEN', 'CLOSING'] }, exitTimeIst: '09:16' },
    });
    if (activeLocal.some((p) => p.status === 'CLOSING')) {
      return { skipped: true, closedByBrokerSl: 0, unmatchedScoped: [] };
    }

    const posBook = await this.rest.getPositionBook();
    let closedByBrokerSl = 0;

    // 1. Check if any local OPEN position was already closed on Zebu (require confirmed daysellqty > 0 so BOD lag never false-closes)
    for (const local of activeLocal) {
      const bp = posBook.find(
        (p) => p.tsym === local.contractSymbol && p.exch === local.exchange
      );
      const brokerNetQty = bp ? Number(bp.netqty || 0) : 0;
      const daySellQty = bp ? Number(bp.daysellqty || 0) : 0;
      if (brokerNetQty === 0 && daySellQty > 0) {
        const exitAvg =
          bp?.daysellavgprc && Number(bp.daysellavgprc) > 0
            ? d(bp.daysellavgprc)
            : d(local.currentLtp);
        const entryPrem = d(local.entryPremium);
        const closeReason: ExitReason = exitAvg.gt(entryPrem) ? 'PROFIT' : 'LOSS';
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
          entryPremium: entryPrem,
          originalStopLoss: d(local.originalStopLoss),
          activeStopLoss: d(local.activeStopLoss),
          currentLtp: exitAvg,
          lotSize: local.lotSize,
          freezeQty: local.freezeQty,
          tickSize: d(local.tickSize),
          openQuantity: local.openQuantity,
          slCoveredQty: local.slCoveredQty,
          status: 'OPEN',
          slActive: false,
          lastDbSyncMs: Date.now(),
        };
        await this.finalizeClosedPositionTx(cached, exitAvg, closeReason);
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
      const execSource = dbPos.mode === 'LIVE' ? 'LIVE' : 'PAPER';

      let contractLabel =
        (pos.exitTimeIst || dbPos.exitTimeIst) === '09:20'
          ? `${pos.contractSymbol} (09:20)`
          : pos.contractSymbol;
      const existingSameKey = await tx.tradeRecord.findFirst({
        where: {
          index: pos.index,
          tradingDate: pos.entryDate,
          optionContract: contractLabel,
          executionSource: execSource,
        },
        select: { id: true },
      });
      if (existingSameKey) {
        contractLabel = `${contractLabel} #${pos.id.slice(-4)}`;
      }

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
          optionContract: contractLabel,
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
          executionSource: execSource,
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

  /**
   * LIVE 15:20 IST ENTRY FOR A SINGLE INDEX (NIFTY or SENSEX independently):
   * - Reads official 09:15 AM IST open & 15:19 close from live candles / TPSeries.
   * - Evaluates Rule 2 (CE/PE) & Rule 3 (ATM 50/100).
   * - Resolves exact live contract, official lotSize, freezeQty, tickSize from Zebu SearchScrip + GetSecurityInfo.
   * - Fetches live option premium via GetQuotes & live margin via /Limits (with ₹0 BOD guard).
   * - Calculates exact affordable lots (Rule 7), budget-safe LMT BUY price, and freeze slices.
   * - Submits slices via rate-limited PlaceOrder, verifies fills via 2x200ms poll, persists Position in PostgreSQL,
   *   and subscribes live option ticks on NorenWSTP.
   */
  public async executeLiveEntryForIndex(
    index: IndexSymbol,
    tradingDate: string,
    exitTimeIst: '09:16' | '09:20' = '09:16',
    isItmLeg = false
  ): Promise<{ executed: boolean; reason: string; contractSymbol?: string; lots?: number; qty?: number }> {
    const settings = store.getState().settings;
    const isSensex0920 = index === 'SENSEX' && exitTimeIst === '09:20';
    const legLabel = isSensex0920 ? (isItmLeg ? 'SENSEX 09:20 ITM' : 'SENSEX 09:20 ATM') : index;
    const enabled = isSensex0920
      ? (settings.sensex0920Enabled ?? true)
      : index === 'NIFTY'
      ? settings.niftyEnabled
      : settings.sensexEnabled;
    if (!enabled) {
      return {
        executed: false,
        reason: `${legLabel} disabled in settings`,
      };
    }

    // Split Overnight SENSEX 09:20 equally (50% ATM + 50% 1-strike ITM)
    const rawAllocPct = isSensex0920
      ? (settings.sensex0920AllocationPct ?? 0)
      : index === 'NIFTY'
      ? settings.niftyAllocationPct
      : settings.sensexAllocationPct;
    const allocPct = isSensex0920 ? rawAllocPct / 2 : rawAllocPct;
    if (allocPct <= 0) {
      return {
        executed: false,
        reason: `${legLabel} allocation is 0%`,
      };
    }

    // Strict account isolation: Overnight SENSEX 09:20 MUST use its own dedicated Zebu session (NEVER fallback to main!)
    let execClient: ZebuMyntClient = this.rest;
    if (isSensex0920) {
      try {
        await this.sensex0920Auth.assertLiveEligibility({
          mainActiveUid: this.rest.getSession()?.uid ?? null,
          mainStrategiesLive: Boolean(settings.niftyEnabled || settings.sensexEnabled),
        });
      } catch (err) {
        return { executed: false, reason: (err as Error).message };
      }
      execClient = this.sensex0920Auth.getDedicatedClient();
    } else if (!this.rest.isAuthenticated()) {
      return { executed: false, reason: 'Zebu MYNT session is not connected' };
    }

    // Prevent duplicate open/closing position for this specific leg (ATM & ITM legs never block each other)
    const keyPrefix = isSensex0920
      ? isItmLeg
        ? `LIVE_ENTRY:SENSEX_0920_ITM:${tradingDate}:`
        : `LIVE_ENTRY:SENSEX_0920:${tradingDate}:`
      : null;
    const existing = isSensex0920
      ? await prisma.position.findFirst({
          where: {
            idempotencyKey: { startsWith: keyPrefix! },
            status: { in: ['OPEN', 'CLOSING'] },
          },
        })
      : await prisma.position.findFirst({
          where: {
            index,
            exitTimeIst,
            status: { in: ['OPEN', 'CLOSING'] },
          },
        });
    if (existing) {
      return {
        executed: false,
        reason: `Active ${existing.status} position already exists for ${legLabel} (${existing.contractSymbol})`,
      };
    }

    // 1. Verify live available margin from the strategy's own Zebu account
    const limits = isSensex0920
      ? await this.sensex0920Auth.verifyLiveAvailableMargin()
      : await zebuSessionService.verifyLiveAvailableMargin(tradingDate);
    // For split 09:20 ATM+ITM legs, base % on gross account equity (cash+payin+collateral) so Leg 2 (ITM) gets the exact same ₹ allocation as Leg 1 (ATM), capped by live availableMargin
    const s0920GrossEquity = limits.cash.plus(limits.payin).plus(limits.brkcollamt);
    const effectiveCapital = isSensex0920
      ? (s0920GrossEquity.gt(0) ? s0920GrossEquity : limits.availableMargin).toNumber()
      : Decimal.min(d(settings.totalCapital), limits.availableMargin).toNumber();
    if (effectiveCapital <= 0) {
      return { executed: false, reason: 'Effective trading capital is ₹0' };
    }

    // 2. Official 09:15 AM IST open from shared market data feed (NEVER login-time LTP)
    let open0915 = realtimeCandleService.getOfficial0915Open(index, tradingDate);
    if (!open0915 && this.rest.isAuthenticated()) {
      open0915 = await this.rest.fetchOfficial0915Open({ index, tradingDate });
    }
    if (!open0915) {
      open0915 = await execClient.fetchOfficial0915Open({ index, tradingDate });
    }
    if (!open0915) {
      return { executed: false, reason: `Official 09:15 AM IST open unavailable for ${index} on ${tradingDate}` };
    }

    // 3. Official 15:19 candle close (minuteIndex === 364) from shared market feed
    await realtimeCandleService.backfillTodayFromTpSeries();
    const bars = realtimeCandleService.getTodayCandles(index);
    const bar1519 =
      bars.find((b) => b.minuteIndex === 364) ||
      [...bars].reverse().find((b) => b.minuteIndex <= 364);
    const close1519 = bar1519?.close ?? realtimeCandleService.getLatestSpotLtp(index);
    if (!close1519) {
      return { executed: false, reason: `15:19 close unavailable for ${index} on ${tradingDate}` };
    }

    // 4. Rule 2 (CE/PE) & Rule 3 (ATM 50/100; 1-strike ITM when isItmLeg=true: CE -> ATM - step, PE -> ATM + step)
    const optionType = evaluateSignalDirection(open0915.toNumber(), close1519.toNumber());
    const strikeStep = index === 'NIFTY' ? settings.niftyStrikeStep : settings.sensexStrikeStep;
    const baseAtmStrike = calculateAtmStrike(index, close1519.toNumber(), strikeStep);
    const atmStrike =
      isSensex0920 && isItmLeg
        ? optionType === 'CE'
          ? baseAtmStrike - strikeStep
          : baseAtmStrike + strikeStep
        : baseAtmStrike;

    // 5. Rule 4: Resolve exact live contract & official lotSize / freezeQty
    const contract = await execClient.resolveOptionContract({
      index,
      strike: atmStrike,
      optionType,
      tradingDate,
    });
    if (!contract) {
      return {
        executed: false,
        reason: `No valid upcoming weekly contract found on Zebu for ${index} ${atmStrike} ${optionType}`,
      };
    }

    // 6. Fetch live option LTP via GetQuotes
    const quote = await execClient.getQuotes(contract.exchange, contract.token);
    if (quote.lp.lte(0)) {
      return { executed: false, reason: `Invalid live option quote (₹${quote.lp.toFixed(2)}) for ${contract.tsym}` };
    }

    // 7. Rule 7: Calculate affordable lots using +2% marketable buffer price so all slices fill cleanly without exceeding budget.
    // Overnight SENSEX 09:20 strictly uses its own sizingMode (COMPOUNDING / FIXED_PREMIUM) and its own account's capital/margin!
    const bufferedPremium = roundToTick(quote.lp.mul('1.02'), contract.tickSize);
    const legSizingMode = isSensex0920
      ? (settings.sensex0920SizingMode ?? 'COMPOUNDING')
      : settings.sizingMode;
    const legStartingCapital = isSensex0920
      ? settings.sensex0920StartingCapital && settings.sensex0920StartingCapital > 0
        ? Math.min(settings.sensex0920StartingCapital, effectiveCapital)
        : effectiveCapital
      : settings.startingCapital;
    const sizing = calculatePositionSizing({
      currentCapital: effectiveCapital,
      startingCapital: legStartingCapital,
      allocationPct: allocPct,
      sizingMode: legSizingMode,
      optionPremium: bufferedPremium.toNumber(),
      lotSize: contract.lotSize,
    });

    if (sizing.affordableLots < 1) {
      return { executed: false, reason: sizing.skipReason || 'Insufficient allocation for 1 lot' };
    }

    // 8. Budget-safe marketable LMT BUY price + freeze slices
    const limitBuyPrice = computeBudgetSafeBuyLimitPrice({
      refreshedLtp: quote.lp,
      bufferPct: 2,
      allocationBudget: sizing.allocationAmount,
      quantity: sizing.totalQuantity,
      lots: sizing.affordableLots,
      lotSize: contract.lotSize,
      index,
      tickSize: contract.tickSize,
    });

    const baseKey = isSensex0920
      ? isItmLeg
        ? `LIVE_ENTRY:SENSEX_0920_ITM:${tradingDate}:${contract.tsym}`
        : `LIVE_ENTRY:SENSEX_0920:${tradingDate}:${contract.tsym}`
      : `LIVE_ENTRY:${index}:${tradingDate}:${contract.tsym}`;
    const slices = buildFreezeSlices({
      index,
      totalQuantity: sizing.totalQuantity,
      lotSize: contract.lotSize,
      freezeQty: contract.freezeQty,
      baseIdempotencyKey: baseKey,
    });

    const session = await prisma.tradingSession.upsert({
      where: { tradingDate_index: { tradingDate, index } },
      update: {
        state: 'ENTRY_PENDING',
        mode: 'LIVE',
        openingReference: open0915.toFixed(4),
        close1519: close1519.toFixed(4),
        signalDirection: optionType,
        selectedStrike: atmStrike,
        selectedExpiry: contract.expiryDate,
        contractSymbol: contract.tsym,
        exchange: contract.exchange,
        token: contract.token,
        lockedAvailableMargin: limits.availableMargin.toFixed(4),
        allocatedCapital: new Decimal(sizing.allocationAmount).toFixed(4),
      },
      create: {
        tradingDate,
        index,
        state: 'ENTRY_PENDING',
        mode: 'LIVE',
        openingReference: open0915.toFixed(4),
        close1519: close1519.toFixed(4),
        signalDirection: optionType,
        selectedStrike: atmStrike,
        selectedExpiry: contract.expiryDate,
        contractSymbol: contract.tsym,
        exchange: contract.exchange,
        token: contract.token,
        lockedAvailableMargin: limits.availableMargin.toFixed(4),
        allocatedCapital: new Decimal(sizing.allocationAmount).toFixed(4),
      },
    });

    const submittedOrderIds: string[] = [];
    for (const slice of slices) {
      const res = await execClient.placeOrder({
        exch: contract.exchange,
        tsym: contract.tsym,
        qty: slice.quantity,
        prc: limitBuyPrice,
        trantype: 'B',
        prctyp: 'LMT',
        remarks: slice.idempotencyKey,
      });
      submittedOrderIds.push(res.norenordno);

      await prisma.orderSlice.create({
        data: {
          idempotencyKey: slice.idempotencyKey,
          brokerOrderId: res.norenordno,
          index,
          exchange: contract.exchange,
          contractSymbol: contract.tsym,
          token: contract.token,
          side: 'BUY',
          purpose: 'ENTRY',
          priceType: 'LMT',
          productType: 'M',
          quantity: slice.quantity,
          lots: slice.lots,
          lotSize: contract.lotSize,
          limitPrice: limitBuyPrice.toFixed(4),
          status: 'OPEN',
          mode: 'LIVE',
          submittedAt: new Date(),
        },
      });
    }

    // 9. Verify fills STRICTLY across our own submittedOrderIds (never counts pre-existing broker positions)
    let filledQty = 0;
    let weightedFillVal = new Decimal(0);
    let anyOpenRemaining = true;

    for (let poll = 0; poll < 4; poll++) {
      await new Promise((r) => setTimeout(r, 350));
      const ob = await execClient.getOrderBook();
      const ownOrders = ob.filter((o) => submittedOrderIds.includes(o.norenordno));

      filledQty = 0;
      weightedFillVal = new Decimal(0);
      anyOpenRemaining = false;

      for (const ord of ownOrders) {
        const fq = Math.max(0, Number(ord.fillshares || 0));
        const px = ord.avgprc && Number(ord.avgprc) > 0 ? d(ord.avgprc) : limitBuyPrice;
        filledQty += fq;
        weightedFillVal = weightedFillVal.plus(px.mul(fq));
        const st = ord.status.toUpperCase();
        if (st === 'OPEN' || st === 'PENDING' || st === 'TRIGGER_PENDING') {
          anyOpenRemaining = true;
        }
      }

      if (!anyOpenRemaining && ownOrders.length === submittedOrderIds.length) {
        break;
      }
    }

    const avgFill = filledQty > 0 ? weightedFillVal.div(filledQty) : quote.lp;
    const filledLots = Math.floor(filledQty / contract.lotSize);
    const origSl = calculateStopLossPremium(avgFill.toNumber(), settings.stopLossPct);

    if (filledQty <= 0 && !anyOpenRemaining) {
      await prisma.orderSlice.updateMany({
        where: { brokerOrderId: { in: submittedOrderIds } },
        data: { status: 'REJECTED', completedAt: new Date() },
      });
      return {
        executed: false,
        reason: `Entry order(s) ${submittedOrderIds.join(', ')} did not fill (rejected/canceled)`,
        contractSymbol: contract.tsym,
      };
    }

    // Create Position immediately (even if partial/pending) and link our own OrderSlices so delayed fills auto-increment openQuantity
    const dbPos = await prisma.position.create({
      data: {
        idempotencyKey: baseKey,
        sessionId: session.id,
        index,
        exchange: contract.exchange,
        token: contract.token,
        contractSymbol: contract.tsym,
        displayName: contract.dname,
        optionType,
        strike: atmStrike,
        expiryDate: contract.expiryDate,
        entryDate: tradingDate,
        entryTimeIst: settings.evaluationTimeIst,
        exitTimeIst,
        entryPremium: avgFill.toFixed(4),
        originalStopLoss: '0.0000',
        activeStopLoss: '0.0000',
        currentLtp: avgFill.toFixed(4),
        lots: filledLots,
        lotSize: contract.lotSize,
        freezeQty: contract.freezeQty,
        tickSize: contract.tickSize.toFixed(4),
        quantity: filledQty,
        openQuantity: filledQty,
        slCoveredQty: 0,
        status: 'OPEN',
        strategyState: 'OVERNIGHT_HOLD',
        mode: 'LIVE',
        slActive: false, // Stop-loss disabled: mandatory exit at scheduled exitTimeIst next day
        dayOpenPrice: open0915.toFixed(4),
        indexSpotPrice: close1519.toFixed(4),
        nextScheduledAction: `Hold overnight · No SL · Mandatory exit at ${exitTimeIst} IST next day`,
      },
    });

    // Link our own OrderSlices to dbPos and sync each slice's exact status
    const finalOb = await execClient.getOrderBook();
    const obMap = new Map(finalOb.map((o) => [o.norenordno, o]));
    for (const ordId of submittedOrderIds) {
      const ob = obMap.get(ordId);
      const fq = ob ? Math.max(0, Number(ob.fillshares || 0)) : 0;
      const st = ob ? ob.status.toUpperCase() : 'OPEN';
      const sliceStatus =
        st === 'COMPLETE'
          ? 'COMPLETE'
          : st === 'REJECTED'
          ? 'REJECTED'
          : st === 'CANCELED'
          ? 'CANCELED'
          : fq > 0
          ? 'PARTIAL'
          : 'OPEN';
      await prisma.orderSlice.updateMany({
        where: { brokerOrderId: ordId },
        data: {
          positionId: dbPos.id,
          filledQuantity: fq,
          averagePrice: ob?.avgprc && Number(ob.avgprc) > 0 ? d(ob.avgprc).toFixed(4) : avgFill.toFixed(4),
          status: sliceStatus,
          rejectionReason: ob?.rejreason || null,
          completedAt: ['COMPLETE', 'REJECTED', 'CANCELED'].includes(sliceStatus) ? new Date() : null,
        },
      });
    }

    if (anyOpenRemaining) {
      this.ensureDelayedFillLoop();
    }

    await prisma.tradingSession.update({
      where: { id: session.id },
      data: { state: 'OVERNIGHT_HOLD' },
    });

    this.cachePosition({
      id: dbPos.id,
      index,
      exchange: contract.exchange,
      token: contract.token,
      contractSymbol: contract.tsym,
      optionType,
      strike: atmStrike,
      expiryDate: contract.expiryDate,
      entryDate: tradingDate,
      entryPremium: avgFill,
      originalStopLoss: new Decimal(origSl),
      activeStopLoss: new Decimal(origSl),
      currentLtp: avgFill,
      lotSize: contract.lotSize,
      freezeQty: contract.freezeQty,
      tickSize: contract.tickSize,
      openQuantity: filledQty,
      slCoveredQty: 0,
      status: 'OPEN',
      slActive: false,
      lastDbSyncMs: Date.now(),
    });

    // Subscribe option token on NorenWSTP for real-time ticks
    await norenWstpClient.subscribeTokens([`${contract.exchange}|${contract.token}`]);

    return {
      executed: true,
      reason: `LIVE entry filled: ${contract.tsym} (${filledLots} lots / ${filledQty} qty @ ₹${avgFill.toFixed(2)})`,
      contractSymbol: contract.tsym,
      lots: filledLots,
      qty: filledQty,
    };
  }

  /**
   * LIVE 09:15 IST MORNING SESSION PREP (No Stop-Loss):
   * - Ensures fresh Zebu session (syncs from shared TTS if needed).
   * - Subscribes live option ticks for all open overnight positions.
   * - Places ZERO stop-loss orders; all positions are held for the 09:16 IST mandatory exit.
   */
  public async activateNextDayStopLoss0915(tradingDate: string): Promise<void> {
    if (!this.rest.isAuthenticated()) {
      await zebuSessionService.syncFromSharedTts().catch(() => false);
    }
    if (!this.rest.isAuthenticated()) return;

    await this.hydrateCacheFromDb();

    const openRows = await prisma.position.findMany({
      where: { status: 'OPEN', mode: 'LIVE', entryDate: { lt: tradingDate } },
    });

    for (const r of openRows) {
      try {
        await norenWstpClient.subscribeTokens([`${r.exchange}|${r.token}`]);
        const quote = await this.rest.getQuotes(r.exchange, r.token).catch(() => null);
        const liveLtp = quote && quote.lp.gt(0) ? quote.lp : d(r.currentLtp);

        const cached: CachedOpenPosition = {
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
          originalStopLoss: new Decimal(0),
          activeStopLoss: new Decimal(0),
          currentLtp: liveLtp,
          lotSize: r.lotSize,
          freezeQty: r.freezeQty,
          tickSize: d(r.tickSize),
          openQuantity: r.openQuantity,
          slCoveredQty: 0,
          status: 'OPEN',
          slActive: false,
          lastDbSyncMs: Date.now(),
        };

        await prisma.position.update({
          where: { id: r.id },
          data: {
            slActive: false,
            strategyState: 'OVERNIGHT_HOLD',
            currentLtp: liveLtp.toFixed(4),
            nextScheduledAction: `No SL · Mandatory exit at ${r.exitTimeIst || '09:16'} IST`,
          },
        });
        this.cachePosition(cached);
      } catch (err) {
        await prisma.executionLog
          .create({
            data: {
              level: 'WARN',
              category: 'SCHEDULER',
              action: 'MORNING_PREP_0915_ERROR',
              entityType: 'Position',
              entityId: r.id,
              message: `09:15 prep warning for ${r.contractSymbol}: ${(err as Error).message}`,
            },
          })
          .catch(() => {});
      }
    }
  }

  /**
   * LIVE 09:16 IST MANDATORY MARKET EXIT (No Stop-Loss):
   * Exits ONLY 09:16 IST positions (leaves 09:20 SENSEX legs untouched until 09:20 IST).
   */
  public async executeMandatoryExit0916(tradingDate: string): Promise<void> {
    await this.executeMandatoryExitForTime(tradingDate, '09:16');
  }

  /**
   * LIVE 09:20 IST MANDATORY MARKET EXIT (Overnight SENSEX 09:20):
   * Exits ONLY 09:20 IST positions independently via the same 4-Step Safe Exit Sequence.
   */
  public async executeMandatoryExit0920(tradingDate: string): Promise<void> {
    await this.executeMandatoryExitForTime(tradingDate, '09:20');
  }

  private async executeMandatoryExitForTime(
    tradingDate: string,
    targetExitTimeIst: '09:16' | '09:20'
  ): Promise<void> {
    let execClient: ZebuMyntClient = this.rest;
    if (targetExitTimeIst === '09:20') {
      // Strictly use Overnight SENSEX 09:20's own dedicated Zebu session — NEVER fallback to main account!
      const s0920Session = await this.sensex0920Auth.getActiveSession().catch(() => null);
      if (!s0920Session) {
        await prisma.executionLog
          .create({
            data: {
              level: 'ERROR',
              category: 'EXIT',
              action: 'MANDATORY_EXIT_0920_NO_SESSION',
              message:
                'Skipped 09:20 exit: dedicated Overnight SENSEX 09:20 Zebu MYNT account is disconnected or expired (06:00 AM IST).',
            },
          })
          .catch(() => {});
        return;
      }
      execClient = this.sensex0920Auth.getDedicatedClient();
    } else {
      if (!this.rest.isAuthenticated()) {
        await zebuSessionService.syncFromSharedTts().catch(() => false);
      }
      if (!this.rest.isAuthenticated()) return;
    }

    await this.hydrateCacheFromDb();

    const openRows = await prisma.position.findMany({
      where: {
        status: 'OPEN',
        mode: 'LIVE',
        entryDate: { lt: tradingDate },
        exitTimeIst: targetExitTimeIst,
      },
    });

    for (const r of openRows) {
      try {
        let liveLtp = new Decimal(0);
        for (let attempt = 1; attempt <= 3; attempt++) {
          const quote = await execClient.getQuotes(r.exchange, r.token).catch(() => null);
          if (quote && quote.lp.gt(0)) {
            liveLtp = quote.lp;
            break;
          }
          if (attempt < 3) {
            await new Promise((res) => setTimeout(res, 1000));
          }
        }
        if (liveLtp.lte(0)) {
          liveLtp = d(r.currentLtp).gt(0) ? d(r.currentLtp) : d(r.entryPremium);
        }

        const entryPrem = d(r.entryPremium);
        const reason: ExitReason = liveLtp.gt(entryPrem) ? 'PROFIT' : 'LOSS';

        const cached: CachedOpenPosition = {
          id: r.id,
          index: r.index,
          exchange: r.exchange,
          token: r.token,
          contractSymbol: r.contractSymbol,
          optionType: r.optionType,
          strike: r.strike,
          expiryDate: r.expiryDate,
          entryDate: r.entryDate,
          exitTimeIst: r.exitTimeIst,
          entryPremium: entryPrem,
          originalStopLoss: new Decimal(0),
          activeStopLoss: new Decimal(0),
          currentLtp: liveLtp,
          lotSize: r.lotSize,
          freezeQty: r.freezeQty,
          tickSize: d(r.tickSize),
          openQuantity: r.openQuantity,
          slCoveredQty: r.slCoveredQty,
          status: 'OPEN',
          slActive: false,
          lastDbSyncMs: Date.now(),
        };

        await this.executeSafeExitSequence(cached, reason, liveLtp, execClient);
      } catch (err) {
        await prisma.executionLog
          .create({
            data: {
              level: 'ERROR',
              category: 'EXIT',
              action:
                targetExitTimeIst === '09:20'
                  ? 'MANDATORY_EXIT_0920_ERROR'
                  : 'MANDATORY_EXIT_0916_ERROR',
              entityType: 'Position',
              entityId: r.id,
              message: `${targetExitTimeIst} exit error for ${r.contractSymbol}: ${(err as Error).message}`,
            },
          })
          .catch(() => {});
      }
    }
  }

  /**
   * Returns ONLY Overnight Bullet's own open LIVE/PAPER positions persisted in PostgreSQL.
   * NEVER imports pre-existing external broker positions.
   */
  public async getLiveOpenPositionsFromDb(): Promise<LivePositionDTO[]> {
    try {
      const rows = await prisma.position.findMany({
        where: { status: { in: ['OPEN', 'CLOSING'] } },
        orderBy: { createdAt: 'desc' },
      });
      return rows.map((r) => ({
        id: r.id,
        index: r.index,
        contractSymbol: r.contractSymbol,
        optionType: r.optionType,
        strike: r.strike,
        expiry: r.expiryDate,
        entryDate: r.entryDate,
        entryTimeIst: r.entryTimeIst,
        exitTimeIst: r.exitTimeIst,
        entryPremium: Number(r.entryPremium),
        quantity: r.openQuantity,
        lots: r.lots,
        lotSize: r.lotSize,
        originalStopLoss: Number(r.originalStopLoss),
        currentPremium: Number(r.currentLtp),
        unrealizedPnl: Number(r.unrealizedPnl),
        unrealizedPnlPct: Number(r.unrealizedPnlPct),
        nextScheduledAction: r.nextScheduledAction,
        state: r.strategyState as StrategyState,
        mode: r.mode,
        slActive: r.slActive,
        entryOrderId: r.idempotencyKey,
      }));
    } catch {
      return [];
    }
  }
}

export const zebuLiveEngine = new ZebuLiveExecutionEngine();
