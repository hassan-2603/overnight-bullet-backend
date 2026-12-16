import crypto from 'crypto';
import {
  ExitReason,
  IndexSymbol,
  LivePositionDTO,
  OptionType,
  StrategyState,
  TradeLedgerRow,
} from '../../shared/types';
import {
  store,
  StoredOrder,
  StoredPosition,
  StoredSignal,
} from '../../database/store';
import {
  calculateAtmStrike,
  calculatePositionSizing,
  calculateStopLossPremium,
  evaluateExitCondition,
  evaluateSignalDirection,
} from '../strategy/strategy-rules';
import { calculateTradePnl } from '../charges/charges.service';
import { instrumentsService } from '../instruments/instruments.service';
import { IBrokerAdapter, liveBroker, paperBroker } from '../broker/broker.adapter';
import { marketDataService } from '../market-data/market-data.service';
import { getIstParts, isTradingDay } from '../../common/time';

export interface EntryExecutionInput {
  index: IndexSymbol;
  tradingDate: string;
  open0915: number;
  close1519: number;
  optionPremium: number;
  simulatePartialFillQty?: number;
  simulateRejectReason?: string;
}

export interface ExitTickInput {
  positionId: string;
  currentDate: string;
  currentTimeIst: string;
  currentPremium: number;
  isOpeningTickAt0915?: boolean;
  simulatePartialFillQty?: number;
}

export class StrategyExecutionEngine {
  private exitLocks = new Set<string>();
  private listeners: Array<(event: string, payload: unknown) => void> = [];

  public onEvent(cb: (event: string, payload: unknown) => void): void {
    this.listeners.push(cb);
  }

  private emit(event: string, payload: unknown): void {
    for (const fn of this.listeners) {
      try {
        fn(event, payload);
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  private getBroker(): IBrokerAdapter {
    const mode = store.getState().settings.tradingMode;
    return mode === 'LIVE' ? liveBroker : paperBroker;
  }

  private setEngineState(
    index: IndexSymbol,
    patch: Partial<ReturnType<typeof store.getState>['engineStates'][IndexSymbol]>
  ): void {
    const state = store.getState();
    state.engineStates[index] = {
      ...state.engineStates[index],
      ...patch,
      lastUpdatedUtc: new Date().toISOString(),
    };
    store.persist();
    this.emit('engine:state', state.engineStates[index]);
  }

  /**
   * STEP 1-16 of the Daily Sequence for a single index (NIFTY or SENSEX independently).
   * Strictly validates every pre-trade requirement before submitting an order.
   */
  public async evaluateAndEnter(input: EntryExecutionInput): Promise<{
    executed: boolean;
    reason: string;
    signal?: StoredSignal;
    order?: StoredOrder;
    position?: StoredPosition;
  }> {
    const state = store.getState();
    const settings = state.settings;
    const broker = this.getBroker();

    // 1. Check index enabled
    const enabled = input.index === 'NIFTY' ? settings.niftyEnabled : settings.sensexEnabled;
    if (!enabled) {
      return { executed: false, reason: `${input.index} is disabled in settings` };
    }

    // 2. Check exchange calendar
    if (!isTradingDay(input.tradingDate)) {
      return { executed: false, reason: `${input.tradingDate} is not an active trading day` };
    }

    // 3. Check market data & broker availability
    if (!marketDataService.isConnected()) {
      this.setEngineState(input.index, {
        state: 'ERROR',
        lastError: 'Market data feed disconnected',
      });
      return { executed: false, reason: 'Market data feed disconnected' };
    }
    if (!broker.isConnected()) {
      this.setEngineState(input.index, {
        state: 'ERROR',
        lastError: `Broker (${broker.providerName}) disconnected`,
      });
      return { executed: false, reason: `Broker (${broker.providerName}) disconnected` };
    }

    // 4. Prevent duplicate signal/entry for same index + tradingDate (idempotency)
    const idempotencyKey = `ENTRY:${input.index}:${input.tradingDate}`;
    const existingPosition = state.positions.find(
      (p) => p.idempotencyKey === idempotencyKey || (p.index === input.index && p.state !== 'CLOSED')
    );
    if (existingPosition) {
      return {
        executed: false,
        reason: `Open or existing position already exists for ${input.index} on ${input.tradingDate}`,
        position: existingPosition,
      };
    }

    // 5. Rule 2: CE/PE Direction (15:19 close > 09:15 open => CE, <= => PE)
    const optionType: OptionType = evaluateSignalDirection(input.open0915, input.close1519);

    // 6. Rule 3: ATM Strike (NIFTY nearest 50, SENSEX nearest 100)
    const strikeStep =
      input.index === 'NIFTY' ? settings.niftyStrikeStep : settings.sensexStrikeStep;
    const atmStrike = calculateAtmStrike(input.index, input.close1519, strikeStep);

    // 7. Rule 4: Nearest upcoming weekly expiry (strictly > tradingDate)
    const expiryDate = instrumentsService.selectNextWeeklyExpiry(input.index, input.tradingDate);
    if (!expiryDate) {
      this.setEngineState(input.index, {
        state: 'ERROR',
        lastError: `No valid upcoming weekly expiry found for ${input.index}`,
      });
      return { executed: false, reason: `No valid upcoming weekly expiry for ${input.index}` };
    }

    // 8. Validate contract against official instrument master
    const contract = instrumentsService.validateContract({
      index: input.index,
      expiryDate,
      strike: atmStrike,
      optionType,
    });
    if (!contract) {
      this.setEngineState(input.index, {
        state: 'ERROR',
        lastError: `Contract ${input.index} ${atmStrike} ${optionType} (${expiryDate}) not found in instrument master`,
      });
      return { executed: false, reason: 'Contract validation failed against instrument master' };
    }

    this.setEngineState(input.index, {
      state: 'SIGNAL_READY',
      tradingDate: input.tradingDate,
      dayOpen0915: input.open0915,
      close1519: input.close1519,
      signalDirection: optionType,
      selectedStrike: atmStrike,
      selectedExpiry: expiryDate,
      contractSymbol: contract.symbol,
      currentOptionPremium: input.optionPremium,
      lastError: null,
    });

    // 9. Rule 7: Capital Allocation & Affordable Lots
    const allocationPct =
      input.index === 'NIFTY' ? settings.niftyAllocationPct : settings.sensexAllocationPct;
    const sizing = calculatePositionSizing({
      currentCapital: settings.totalCapital,
      startingCapital: settings.startingCapital,
      allocationPct,
      sizingMode: settings.sizingMode,
      optionPremium: input.optionPremium,
      lotSize: contract.lotSize,
    });

    const signal: StoredSignal = {
      id: crypto.randomUUID(),
      idempotencyKey: `SIG:${input.index}:${input.tradingDate}`,
      index: input.index,
      tradingDate: input.tradingDate,
      signalTimeIst: settings.evaluationTimeIst,
      open0915: input.open0915,
      close1519: input.close1519,
      optionType,
      atmStrike,
      expiryDate,
      contractSymbol: contract.symbol,
      status: sizing.affordableLots > 0 ? 'VALIDATED' : 'SKIPPED',
      skipReason: sizing.skipReason,
      createdAt: new Date().toISOString(),
    };
    state.signals.unshift(signal);
    store.persist();

    if (sizing.affordableLots < 1) {
      this.setEngineState(input.index, {
        state: 'WAITING',
        lastError: sizing.skipReason,
      });
      store.addAuditLog(
        'SIGNAL',
        'TRADE_SKIPPED_INSUFFICIENT_CAPITAL',
        {
          index: input.index,
          tradingDate: input.tradingDate,
          allocationAmount: sizing.allocationAmount,
          costPerLot: sizing.costPerLot,
          reason: sizing.skipReason,
        },
        'Signal',
        signal.id
      );
      return { executed: false, reason: sizing.skipReason || 'Insufficient capital for 1 lot', signal };
    }

    this.setEngineState(input.index, { state: 'CONTRACT_VALIDATED' });

    // 10. Submit entry order with idempotency key
    this.setEngineState(input.index, { state: 'ENTRY_PENDING' });
    const orderId = crypto.randomUUID();
    const order: StoredOrder = {
      id: orderId,
      idempotencyKey,
      brokerOrderId: null,
      signalId: signal.id,
      positionId: null,
      index: input.index,
      contractSymbol: contract.symbol,
      side: 'BUY',
      orderType: 'MARKET',
      quantity: sizing.totalQuantity,
      filledQuantity: 0,
      lots: sizing.affordableLots,
      lotSize: contract.lotSize,
      requestedPrice: input.optionPremium,
      averagePrice: null,
      status: 'SUBMITTED',
      mode: settings.tradingMode,
      reason: `Overnight Bullet 15:20 Entry (${optionType})`,
      fills: [],
      submittedAt: new Date().toISOString(),
      completedAt: null,
      createdAt: new Date().toISOString(),
    };
    state.orders.unshift(order);
    store.persist();

    let brokerRes;
    try {
      brokerRes = await broker.placeMarketOrder({
        idempotencyKey,
        index: input.index,
        contractSymbol: contract.symbol,
        side: 'BUY',
        quantity: sizing.totalQuantity,
        lots: sizing.affordableLots,
        lotSize: contract.lotSize,
        marketPrice: input.optionPremium,
        mode: settings.tradingMode,
        simulatePartialFillQty: input.simulatePartialFillQty,
        simulateRejectReason: input.simulateRejectReason,
      });
    } catch (err) {
      order.status = 'REJECTED';
      order.reason = err instanceof Error ? err.message : 'Broker order error';
      this.setEngineState(input.index, { state: 'ERROR', lastError: order.reason });
      store.persist();
      return { executed: false, reason: order.reason, signal, order };
    }

    order.brokerOrderId = brokerRes.brokerOrderId;
    order.filledQuantity = brokerRes.filledQuantity;
    order.averagePrice = brokerRes.averagePrice;
    order.status = brokerRes.status;
    order.fills = brokerRes.fills.map((f) => ({
      id: crypto.randomUUID(),
      orderId: order.id,
      brokerFillId: f.brokerFillId,
      quantity: f.quantity,
      price: f.price,
      filledAtUtc: f.filledAtUtc,
    }));
    order.completedAt = new Date().toISOString();

    if (brokerRes.status === 'REJECTED' || brokerRes.filledQuantity <= 0) {
      order.reason = brokerRes.rejectionReason || 'Order rejected by broker';
      this.setEngineState(input.index, { state: 'ERROR', lastError: order.reason });
      store.persist();
      return { executed: false, reason: order.reason, signal, order };
    }

    // If partially filled on entry, cancel remainder safely and record actual filled quantity
    if (brokerRes.status === 'PARTIALLY_FILLED' && brokerRes.remainingQuantity > 0) {
      await broker.cancelOrder(brokerRes.brokerOrderId);
    }

    // 11. Record position & calculate original 30% SL from actual fill price
    const actualEntryPremium = brokerRes.averagePrice;
    const originalStopLoss = calculateStopLossPremium(actualEntryPremium, settings.stopLossPct);
    const actualLots = Math.floor(brokerRes.filledQuantity / contract.lotSize);

    const position: StoredPosition = {
      id: crypto.randomUUID(),
      idempotencyKey,
      signalId: signal.id,
      index: input.index,
      contractSymbol: contract.symbol,
      optionType,
      strike: atmStrike,
      expiry: expiryDate,
      entryDate: input.tradingDate,
      entryTimeIst: settings.evaluationTimeIst,
      entryPremium: actualEntryPremium,
      originalStopLoss,
      currentPremium: actualEntryPremium,
      lots: actualLots,
      lotSize: contract.lotSize,
      quantity: brokerRes.filledQuantity,
      openQuantity: brokerRes.filledQuantity,
      unrealizedPnl: 0,
      unrealizedPnlPct: 0,
      nextScheduledAction: `Hold overnight · SL activates next trading day 09:15 IST (SL ₹${originalStopLoss.toFixed(2)})`,
      state: 'OVERNIGHT_HOLD',
      mode: settings.tradingMode,
      slActive: false, // Rule 6: Inactive overnight!
      exitSubmitted: false,
      entryOrderId: order.id,
      exitOrderId: null,
      dayOpenPrice: input.open0915,
      indexSpotPrice: input.close1519,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    order.positionId = position.id;
    state.positions.unshift(position);
    this.setEngineState(input.index, {
      state: 'OVERNIGHT_HOLD',
      currentOptionPremium: actualEntryPremium,
    });
    store.persist();

    store.addAuditLog(
      'ORDER',
      'ENTRY_FILLED',
      {
        index: input.index,
        contractSymbol: contract.symbol,
        entryPremium: actualEntryPremium,
        originalStopLoss,
        lots: actualLots,
        quantity: brokerRes.filledQuantity,
        mode: settings.tradingMode,
        brokerOrderId: brokerRes.brokerOrderId,
      },
      'Position',
      position.id
    );

    this.emit('position:opened', position);
    return { executed: true, reason: 'Entry filled and position holding overnight', signal, order, position };
  }

  /**
   * STEP 18-23: Next-day SL evaluation & Mandatory 09:16 Exit.
   * Enforces exact priority:
   *  1. Overnight -> inactive, do nothing.
   *  2. 09:15 open <= SL -> immediate GAP_DOWN_STOP_LOSS at actual market price.
   *  3. 09:15 open > SL -> activate SL and monitor.
   *  4. Before 09:16 if premium <= SL -> immediate STOP_LOSS exit.
   *  5. At 09:16 -> mandatory market exit (PROFIT / LOSS).
   *  6. Single-exit guard prevents duplicate exit orders; partial fills close remaining qty safely.
   */
  public async processExitTick(input: ExitTickInput): Promise<{
    exited: boolean;
    eventType: string;
    exitReason: ExitReason | null;
    trade?: TradeLedgerRow;
    position?: StoredPosition;
  }> {
    const state = store.getState();
    const pos = state.positions.find((p) => p.id === input.positionId);
    if (!pos) {
      throw new Error(`Position ${input.positionId} not found`);
    }

    // Single-exit guard: never allow duplicate exit submission for a closed or exiting position
    if (pos.state === 'CLOSED' || pos.exitSubmitted || this.exitLocks.has(pos.id)) {
      return {
        exited: false,
        eventType: 'ALREADY_CLOSED_OR_EXITING',
        exitReason: null,
        position: pos,
      };
    }

    // Update live mark-to-market
    pos.currentPremium = Number(input.currentPremium.toFixed(2));
    pos.unrealizedPnl = Number(((pos.currentPremium - pos.entryPremium) * pos.openQuantity).toFixed(2));
    pos.unrealizedPnlPct =
      pos.entryPremium > 0
        ? Number((((pos.currentPremium - pos.entryPremium) / pos.entryPremium) * 100).toFixed(2))
        : 0;
    pos.updatedAt = new Date().toISOString();

    const settings = state.settings;
    const decision = evaluateExitCondition({
      entryDate: pos.entryDate,
      currentDate: input.currentDate,
      currentTimeIst: input.currentTimeIst,
      entryPremium: pos.entryPremium,
      originalStopLoss: pos.originalStopLoss,
      currentPremium: input.currentPremium,
      isOpeningTickAt0915: input.isOpeningTickAt0915,
      slActivationTimeIst: settings.slActivationTimeIst,
      mandatoryExitTimeIst: settings.mandatoryExitTimeIst,
    });

    if (decision.eventType === 'INACTIVE_OVERNIGHT') {
      pos.slActive = false;
      store.persist();
      this.emit('position:updated', pos);
      return { exited: false, eventType: decision.eventType, exitReason: null, position: pos };
    }

    // Activate SL at 09:15 next morning
    if (!pos.slActive) {
      pos.slActive = true;
      pos.state = 'EXIT_MONITORING';
      pos.nextScheduledAction = `Monitoring SL ₹${pos.originalStopLoss.toFixed(2)} · Mandatory exit at 09:16 IST`;
      state.stopLossEvents.unshift({
        id: crypto.randomUUID(),
        positionId: pos.id,
        eventType: 'ACTIVATED',
        triggerPremium: pos.originalStopLoss,
        observedPremium: input.currentPremium,
        eventTimeIst: input.currentTimeIst.slice(0, 5),
        occurredAtUtc: new Date().toISOString(),
        notes: '30% original-premium stop-loss activated at 09:15 IST',
      });
      this.setEngineState(pos.index, {
        state: 'EXIT_MONITORING',
        currentOptionPremium: pos.currentPremium,
      });
    }

    if (!decision.shouldExitNow || !decision.exitReason) {
      store.persist();
      this.emit('position:updated', pos);
      return { exited: false, eventType: decision.eventType, exitReason: null, position: pos };
    }

    // Acquire lock & mark exitSubmitted atomically to guarantee no duplicate exit
    this.exitLocks.add(pos.id);
    pos.exitSubmitted = true;
    const nextState: StrategyState =
      decision.exitReason === 'GAP_DOWN_STOP_LOSS' || decision.exitReason === 'STOP_LOSS'
        ? 'STOP_LOSS_TRIGGERED'
        : 'MANDATORY_EXIT_PENDING';
    pos.state = nextState;
    this.setEngineState(pos.index, { state: nextState });

    if (
      decision.eventType === 'GAP_DOWN_TRIGGERED' ||
      decision.eventType === 'INTRAMINUTE_TRIGGERED'
    ) {
      state.stopLossEvents.unshift({
        id: crypto.randomUUID(),
        positionId: pos.id,
        eventType: decision.eventType,
        triggerPremium: pos.originalStopLoss,
        observedPremium: input.currentPremium,
        eventTimeIst: decision.exitTimeIst || input.currentTimeIst.slice(0, 5),
        occurredAtUtc: new Date().toISOString(),
        notes:
          decision.eventType === 'GAP_DOWN_TRIGGERED'
            ? `Opened at/below SL (₹${input.currentPremium.toFixed(2)} <= ₹${pos.originalStopLoss.toFixed(2)})`
            : `Intraminute SL triggered (₹${input.currentPremium.toFixed(2)} <= ₹${pos.originalStopLoss.toFixed(2)})`,
      });
    }

    try {
      const broker = this.getBroker();
      pos.state = 'EXIT_PENDING';
      this.setEngineState(pos.index, { state: 'EXIT_PENDING' });

      let remainingToClose = pos.openQuantity;
      let totalFillValue = 0;
      let totalClosedQty = 0;
      let attempt = 0;

      // Handle partial fills safely: cancel remaining open order leg and submit follow-up exit until 100% closed
      while (remainingToClose > 0 && attempt < 3) {
        attempt++;
        const exitKey = `EXIT:${pos.id}:LEG${attempt}`;
        const exitOrder: StoredOrder = {
          id: crypto.randomUUID(),
          idempotencyKey: exitKey,
          brokerOrderId: null,
          signalId: pos.signalId,
          positionId: pos.id,
          index: pos.index,
          contractSymbol: pos.contractSymbol,
          side: 'SELL',
          orderType: 'MARKET',
          quantity: remainingToClose,
          filledQuantity: 0,
          lots: Math.ceil(remainingToClose / pos.lotSize),
          lotSize: pos.lotSize,
          requestedPrice: input.currentPremium,
          averagePrice: null,
          status: 'SUBMITTED',
          mode: pos.mode,
          reason: `Overnight Bullet Exit (${decision.exitReason})`,
          fills: [],
          submittedAt: new Date().toISOString(),
          completedAt: null,
          createdAt: new Date().toISOString(),
        };
        state.orders.unshift(exitOrder);

        const brokerRes = await broker.placeMarketOrder({
          idempotencyKey: exitKey,
          index: pos.index,
          contractSymbol: pos.contractSymbol,
          side: 'SELL',
          quantity: remainingToClose,
          lots: exitOrder.lots,
          lotSize: pos.lotSize,
          marketPrice: input.currentPremium,
          mode: pos.mode,
          // Only simulate partial fill on the first attempt so second attempt closes remaining safely
          simulatePartialFillQty: attempt === 1 ? input.simulatePartialFillQty : undefined,
        });

        exitOrder.brokerOrderId = brokerRes.brokerOrderId;
        exitOrder.filledQuantity = brokerRes.filledQuantity;
        exitOrder.averagePrice = brokerRes.averagePrice;
        exitOrder.status = brokerRes.status;
        exitOrder.fills = brokerRes.fills.map((f) => ({
          id: crypto.randomUUID(),
          orderId: exitOrder.id,
          brokerFillId: f.brokerFillId,
          quantity: f.quantity,
          price: f.price,
          filledAtUtc: f.filledAtUtc,
        }));
        exitOrder.completedAt = new Date().toISOString();
        pos.exitOrderId = exitOrder.id;

        totalClosedQty += brokerRes.filledQuantity;
        totalFillValue += brokerRes.filledQuantity * brokerRes.averagePrice;
        remainingToClose -= brokerRes.filledQuantity;

        if (brokerRes.status === 'PARTIALLY_FILLED' && remainingToClose > 0) {
          await broker.cancelOrder(brokerRes.brokerOrderId);
          store.addAuditLog(
            'ORDER',
            'EXIT_PARTIAL_FILL_MANAGED',
            {
              positionId: pos.id,
              filledQty: brokerRes.filledQuantity,
              remainingQty: remainingToClose,
              cancelledBrokerOrderId: brokerRes.brokerOrderId,
            },
            'Order',
            exitOrder.id
          );
        } else if (brokerRes.status === 'REJECTED') {
          pos.state = 'RECONCILIATION_REQUIRED';
          pos.exitSubmitted = false;
          this.setEngineState(pos.index, {
            state: 'RECONCILIATION_REQUIRED',
            lastError: brokerRes.rejectionReason || 'Exit order rejected',
          });
          store.persist();
          return { exited: false, eventType: 'EXIT_REJECTED', exitReason: null, position: pos };
        }
      }

      if (remainingToClose > 0) {
        pos.openQuantity = remainingToClose;
        pos.state = 'RECONCILIATION_REQUIRED';
        pos.exitSubmitted = false;
        this.setEngineState(pos.index, {
          state: 'RECONCILIATION_REQUIRED',
          lastError: `Remaining open quantity ${remainingToClose} requires manual reconciliation`,
        });
        store.persist();
        return { exited: false, eventType: 'PARTIAL_RECONCILIATION_REQUIRED', exitReason: null, position: pos };
      }

      const avgExitPremium = Number((totalFillValue / totalClosedQty).toFixed(2));
      const pnlCalc = calculateTradePnl({
        index: pos.index,
        lots: pos.lots,
        lotSize: pos.lotSize,
        entryPremium: pos.entryPremium,
        exitPremium: avgExitPremium,
        chargesConfig: {
          brokeragePerLotPerOrder: settings.brokeragePerLotPerOrder,
          sttSellPct: settings.sttSellPct,
          nseExchangeChargePct: settings.nseExchangeChargePct,
          bseExchangeChargePct: settings.bseExchangeChargePct,
          sebiChargePct: settings.sebiChargePct,
          stampDutyBuyPct: settings.stampDutyBuyPct,
          gstPct: settings.gstPct,
        },
      });

      const nextCapital = Number((settings.totalCapital + pnlCalc.netPnl).toFixed(2));
      settings.totalCapital = nextCapital;

      pos.openQuantity = 0;
      pos.currentPremium = avgExitPremium;
      pos.unrealizedPnl = pnlCalc.netPnl;
      pos.unrealizedPnlPct = pnlCalc.returnPct;
      pos.slActive = false;
      pos.state = 'CLOSED';
      pos.nextScheduledAction = 'Position closed';
      pos.updatedAt = new Date().toISOString();

      const trade: TradeLedgerRow = {
        id: `${pos.mode}-${pos.index}-${pos.entryDate}-${pos.strike}${pos.optionType}-${Date.now()}`,
        tradingDate: pos.entryDate,
        exitDate: input.currentDate,
        index: pos.index,
        expiry: pos.expiry,
        entryTimeIst: pos.entryTimeIst,
        exitTimeIst: decision.exitTimeIst || input.currentTimeIst.slice(0, 5),
        signalTimeIst: '15:19',
        indexSpotPrice: pos.indexSpotPrice,
        dayOpenPrice: pos.dayOpenPrice,
        optionContract: `${pos.index} ${pos.strike} ${pos.optionType}`,
        optionType: pos.optionType,
        strike: pos.strike,
        buyingPremium: pos.entryPremium,
        sellingPremium: avgExitPremium,
        stopLossPremium: pos.originalStopLoss,
        exitReason: decision.exitReason,
        optionPoints: pnlCalc.points,
        highestIndexPrice: null,
        deepestIndexPrice: null,
        timeHighestReached: null,
        timeDeepestReached: null,
        pnlPerLot: pnlCalc.pnlPerLot,
        lots: pos.lots,
        lotSize: pos.lotSize,
        totalQuantity: pnlCalc.totalQuantity,
        amountInvested: pnlCalc.amountInvested,
        grossPnl: pnlCalc.grossPnl,
        totalBrokerage: pnlCalc.charges.totalBrokerage,
        totalStatutoryCharges: pnlCalc.charges.totalStatutoryCharges,
        totalCharges: pnlCalc.charges.totalCharges,
        netPnl: pnlCalc.netPnl,
        returnPct: pnlCalc.returnPct,
        capitalAfterTrade: nextCapital,
        executionSource: pos.mode === 'LIVE' ? 'LIVE' : 'PAPER',
        dataStatus: 'COMPLETE',
      };

      state.liveTrades.unshift(trade);
      this.setEngineState(pos.index, {
        state: 'CLOSED',
        currentOptionPremium: avgExitPremium,
      });
      store.persist();

      store.addAuditLog(
        'ORDER',
        'POSITION_CLOSED',
        {
          positionId: pos.id,
          tradeId: trade.id,
          exitReason: trade.exitReason,
          entryPremium: trade.buyingPremium,
          exitPremium: trade.sellingPremium,
          grossPnl: trade.grossPnl,
          totalCharges: trade.totalCharges,
          netPnl: trade.netPnl,
        },
        'CompletedTrade',
        trade.id
      );

      this.emit('position:closed', { position: pos, trade });
      return {
        exited: true,
        eventType: decision.eventType,
        exitReason: decision.exitReason,
        trade,
        position: pos,
      };
    } finally {
      this.exitLocks.delete(pos.id);
    }
  }

  /**
   * Reconciles local open positions with the broker's reported open positions.
   * Flags RECONCILIATION_REQUIRED on any quantity mismatch.
   */
  public async reconcileWithBroker(): Promise<{
    reconciled: boolean;
    mismatches: Array<{ positionId: string; contractSymbol: string; localQty: number; brokerQty: number }>;
  }> {
    const state = store.getState();
    const broker = this.getBroker();
    const openLocal = state.positions.filter((p) => p.state !== 'CLOSED');
    const brokerPositions = await broker.getOpenPositions();
    const brokerMap = new Map(brokerPositions.map((bp) => [bp.contractSymbol, bp.quantity]));

    const mismatches: Array<{ positionId: string; contractSymbol: string; localQty: number; brokerQty: number }> = [];

    for (const pos of openLocal) {
      const brokerQty = brokerMap.get(pos.contractSymbol) ?? 0;
      if (brokerQty !== pos.openQuantity) {
        mismatches.push({
          positionId: pos.id,
          contractSymbol: pos.contractSymbol,
          localQty: pos.openQuantity,
          brokerQty,
        });
        pos.state = 'RECONCILIATION_REQUIRED';
        pos.nextScheduledAction = `Broker mismatch: local ${pos.openQuantity} vs broker ${brokerQty}`;
        this.setEngineState(pos.index, {
          state: 'RECONCILIATION_REQUIRED',
          lastError: pos.nextScheduledAction,
        });
      }
    }

    store.addAuditLog('RECONCILIATION', 'BROKER_RECONCILE', {
      checkedPositions: openLocal.length,
      mismatchesCount: mismatches.length,
      mismatches,
    });
    store.persist();

    return { reconciled: mismatches.length === 0, mismatches };
  }

  /**
   * Recovers open positions & state machine after a server restart.
   */
  public async recoverOnStartup(): Promise<{
    recoveredPositions: number;
    mismatches: number;
  }> {
    const state = store.getState();
    const openPositions = state.positions.filter((p) => p.state !== 'CLOSED');
    const ist = getIstParts();

    for (const pos of openPositions) {
      // If server restarted during EXIT_PENDING or MANDATORY_EXIT_PENDING, reset lock safely
      if (pos.state === 'EXIT_PENDING') {
        pos.state = 'RECONCILIATION_REQUIRED';
        pos.exitSubmitted = false;
      } else if (pos.entryDate < ist.dateStr && ist.hhmm >= state.settings.slActivationTimeIst) {
        pos.slActive = true;
        pos.state = 'EXIT_MONITORING';
        pos.nextScheduledAction = `Recovered · Monitoring SL ₹${pos.originalStopLoss.toFixed(2)} / Exit 09:16 IST`;
      } else {
        pos.state = 'OVERNIGHT_HOLD';
      }
      this.setEngineState(pos.index, {
        state: pos.state,
        tradingDate: pos.entryDate,
        signalDirection: pos.optionType,
        selectedStrike: pos.strike,
        selectedExpiry: pos.expiry,
        contractSymbol: pos.contractSymbol,
        currentOptionPremium: pos.currentPremium,
      });
    }

    const rec = await this.reconcileWithBroker();
    store.addAuditLog('SYSTEM', 'RESTART_RECOVERY_COMPLETED', {
      recoveredPositions: openPositions.length,
      mismatches: rec.mismatches.length,
    });
    return {
      recoveredPositions: openPositions.length,
      mismatches: rec.mismatches.length,
    };
  }

  public getOpenPositions(): LivePositionDTO[] {
    return store
      .getState()
      .positions.filter((p) => p.state !== 'CLOSED')
      .map((p) => ({
        id: p.id,
        index: p.index,
        contractSymbol: p.contractSymbol,
        optionType: p.optionType,
        strike: p.strike,
        expiry: p.expiry,
        entryDate: p.entryDate,
        entryTimeIst: p.entryTimeIst,
        entryPremium: p.entryPremium,
        quantity: p.openQuantity,
        lots: p.lots,
        lotSize: p.lotSize,
        originalStopLoss: p.originalStopLoss,
        currentPremium: p.currentPremium,
        unrealizedPnl: p.unrealizedPnl,
        unrealizedPnlPct: p.unrealizedPnlPct,
        nextScheduledAction: p.nextScheduledAction,
        state: p.state,
        mode: p.mode,
        slActive: p.slActive,
        entryOrderId: p.entryOrderId,
      }));
  }
}

export const executionEngine = new StrategyExecutionEngine();
