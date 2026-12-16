import os from 'os';
import path from 'path';
import fs from 'fs';
import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import {
  calculateAtmStrike,
  calculatePositionSizing,
  calculateStopLossPremium,
  evaluateExitCondition,
  evaluateSignalDirection,
  selectWeeklyExpiry,
} from '../src/modules/strategy/strategy-rules';
import { calculateTradeCharges, calculateTradePnl } from '../src/modules/charges/charges.service';
import { store } from '../src/database/store';
import { executionEngine } from '../src/modules/execution/execution.engine';
import { paperBroker } from '../src/modules/broker/broker.adapter';
import { marketDataService } from '../src/modules/market-data/market-data.service';
import { settingsService } from '../src/modules/settings/settings.service';
import { createApp } from '../src/app';

const REPORT_PATH = path.resolve(__dirname, '../../Strategy_Report.html');

function freshTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ob-test-'));
}

describe('Overnight Bullet Strategy — Mandatory Rules & Execution Tests', () => {
  beforeEach(() => {
    paperBroker.reset();
    marketDataService.setConnected(true);
    store.init({
      reportHtmlPath: REPORT_PATH,
      dataDir: freshTempDir(),
      reset: true,
    });
  });

  // 1-5: Signal Direction Rules
  it('1. NIFTY CE signal when 15:19 close > 09:15 open', () => {
    expect(evaluateSignalDirection(25950, 26020)).toBe('CE');
  });

  it('2. NIFTY PE signal when 15:19 close < 09:15 open', () => {
    expect(evaluateSignalDirection(26087.95, 26038.6)).toBe('PE');
  });

  it('3. SENSEX CE signal when 15:19 close > 09:15 open', () => {
    expect(evaluateSignalDirection(84800, 85150)).toBe('CE');
  });

  it('4. SENSEX PE signal when 15:19 close < 09:15 open', () => {
    expect(evaluateSignalDirection(85325.51, 85160.88)).toBe('PE');
  });

  it('5. Equal open and close ALWAYS generates PE', () => {
    expect(evaluateSignalDirection(26000, 26000)).toBe('PE');
    expect(evaluateSignalDirection(85000.5, 85000.5)).toBe('PE');
  });

  // 6: ATM Rounding
  it('6. Correct ATM rounding (NIFTY nearest 50, SENSEX nearest 100)', () => {
    expect(calculateAtmStrike('NIFTY', 26038.6)).toBe(26050);
    expect(calculateAtmStrike('NIFTY', 26024.9)).toBe(26000);
    expect(calculateAtmStrike('SENSEX', 85160.88)).toBe(85200);
    expect(calculateAtmStrike('SENSEX', 85149.99)).toBe(85100);
  });

  // 7-8: Weekly Expiry & Expiry-Day Rollover
  it('7. Correct nearest upcoming weekly expiry selection', () => {
    const expiries = ['2026-12-15', '2026-12-22', '2026-12-29'];
    expect(selectWeeklyExpiry('NIFTY', '2026-12-14', expiries)).toBe('2026-12-15');
  });

  it('8. On expiry day, selects next week’s expiry (never today’s)', () => {
    const expiries = ['2026-12-15', '2026-12-22', '2026-12-29'];
    expect(selectWeeklyExpiry('NIFTY', '2026-12-15', expiries)).toBe('2026-12-22');
  });

  // 9-13: Capital Allocation, Unused 60%, Lot Quantity, Never Exceed Capital
  it('9-13. 20% NIFTY + 20% SENSEX allocation, 60% unused, exact lot quantity, never exceeds capital', () => {
    const preview = settingsService.computePreview({
      totalCapital: 1_000_000,
      startingCapital: 1_000_000,
      niftyAllocationPct: 20,
      sensexAllocationPct: 20,
      sizingMode: 'COMPOUNDING',
    });

    expect(preview.niftyAllocationAmount).toBe(200_000);
    expect(preview.sensexAllocationAmount).toBe(200_000);
    expect(preview.combinedAllocationAmount).toBe(400_000);
    expect(preview.unusedCapitalAmount).toBe(600_000);
    expect(preview.unusedCapitalPct).toBe(60);

    const niftySizing = calculatePositionSizing({
      currentCapital: 1_000_000,
      startingCapital: 1_000_000,
      allocationPct: 20,
      sizingMode: 'COMPOUNDING',
      optionPremium: 200,
      lotSize: 65,
    });
    // Cost per lot = 200 * 65 = 13,000 -> FLOOR(200,000 / 13,000) = 15 lots = 975 qty = ₹1,95,000
    expect(niftySizing.costPerLot).toBe(13_000);
    expect(niftySizing.affordableLots).toBe(15);
    expect(niftySizing.totalQuantity).toBe(975);
    expect(niftySizing.amountInvested).toBe(195_000);
    expect(niftySizing.amountInvested).toBeLessThanOrEqual(200_000);

    // Insufficient funds for 1 lot skips cleanly
    const tiny = calculatePositionSizing({
      currentCapital: 50_000,
      startingCapital: 50_000,
      allocationPct: 20, // ₹10,000
      sizingMode: 'COMPOUNDING',
      optionPremium: 200,
      lotSize: 65, // ₹13,000/lot
    });
    expect(tiny.affordableLots).toBe(0);
    expect(tiny.skipReason).toContain('Insufficient allocation');
  });

  // 14-20: Original Premium 30% Stop-Loss & Exact Exit Priority
  it('14. Original premium-based 30% SL calculation', () => {
    expect(calculateStopLossPremium(200, 30)).toBe(140);
    expect(calculateStopLossPremium(197.25, 30)).toBe(138.08);
  });

  it('15. SL is completely inactive overnight (entry day & next day before 09:15)', () => {
    const sameDay = evaluateExitCondition({
      entryDate: '2026-12-16',
      currentDate: '2026-12-16',
      currentTimeIst: '15:25',
      entryPremium: 200,
      originalStopLoss: 140,
      currentPremium: 110,
    });
    expect(sameDay.shouldExitNow).toBe(false);
    expect(sameDay.eventType).toBe('INACTIVE_OVERNIGHT');

    const preOpen = evaluateExitCondition({
      entryDate: '2026-12-16',
      currentDate: '2026-12-17',
      currentTimeIst: '09:14',
      entryPremium: 200,
      originalStopLoss: 140,
      currentPremium: 100,
    });
    expect(preOpen.shouldExitNow).toBe(false);
    expect(preOpen.eventType).toBe('INACTIVE_OVERNIGHT');
  });

  it('16. Gap-down open below SL at 09:15 exits immediately at actual market price', () => {
    const dec = evaluateExitCondition({
      entryDate: '2026-12-16',
      currentDate: '2026-12-17',
      currentTimeIst: '09:15',
      entryPremium: 200,
      originalStopLoss: 140,
      currentPremium: 125,
      isOpeningTickAt0915: true,
    });
    expect(dec.shouldExitNow).toBe(true);
    expect(dec.exitReason).toBe('GAP_DOWN_STOP_LOSS');
    expect(dec.exitPrice).toBe(125); // Actual fill, NOT 140
    expect(dec.exitTimeIst).toBe('09:15');
  });

  it('17. Opening exactly at SL at 09:15 exits immediately as GAP_DOWN_STOP_LOSS', () => {
    const dec = evaluateExitCondition({
      entryDate: '2026-12-16',
      currentDate: '2026-12-17',
      currentTimeIst: '09:15',
      entryPremium: 200,
      originalStopLoss: 140,
      currentPremium: 140,
      isOpeningTickAt0915: true,
    });
    expect(dec.shouldExitNow).toBe(true);
    expect(dec.exitReason).toBe('GAP_DOWN_STOP_LOSS');
    expect(dec.exitPrice).toBe(140);
  });

  it('18. Opening above SL at 09:15 does NOT exit immediately', () => {
    const dec = evaluateExitCondition({
      entryDate: '2026-12-16',
      currentDate: '2026-12-17',
      currentTimeIst: '09:15',
      entryPremium: 200,
      originalStopLoss: 140,
      currentPremium: 170,
      isOpeningTickAt0915: true,
    });
    expect(dec.shouldExitNow).toBe(false);
    expect(dec.eventType).toBe('MONITORING');
  });

  it('19. SL triggered after 09:15 open and before 09:16 exits immediately as STOP_LOSS', () => {
    const dec = evaluateExitCondition({
      entryDate: '2026-12-16',
      currentDate: '2026-12-17',
      currentTimeIst: '09:15:35',
      entryPremium: 200,
      originalStopLoss: 140,
      currentPremium: 139.5,
      isOpeningTickAt0915: false,
    });
    expect(dec.shouldExitNow).toBe(true);
    expect(dec.exitReason).toBe('STOP_LOSS');
    expect(dec.exitPrice).toBe(139.5);
  });

  it('20. No SL trigger results in 09:16 mandatory exit (PROFIT or LOSS)', () => {
    const profit = evaluateExitCondition({
      entryDate: '2026-12-16',
      currentDate: '2026-12-17',
      currentTimeIst: '09:16',
      entryPremium: 200,
      originalStopLoss: 140,
      currentPremium: 245,
    });
    expect(profit.shouldExitNow).toBe(true);
    expect(profit.exitReason).toBe('PROFIT');
    expect(profit.exitTimeIst).toBe('09:16');

    const loss = evaluateExitCondition({
      entryDate: '2026-12-16',
      currentDate: '2026-12-17',
      currentTimeIst: '09:16',
      entryPremium: 200,
      originalStopLoss: 140,
      currentPremium: 170,
    });
    expect(loss.shouldExitNow).toBe(true);
    expect(loss.exitReason).toBe('LOSS');
  });

  // 21-22: No duplicate exits & Partial-fill handling
  it('21. No duplicate exits when SL and mandatory exit fire consecutively', async () => {
    const entry = await executionEngine.evaluateAndEnter({
      index: 'NIFTY',
      tradingDate: '2026-12-16',
      open0915: 25950,
      close1519: 26040,
      optionPremium: 200,
    });
    expect(entry.executed).toBe(true);
    const posId = entry.position!.id;

    const firstExit = await executionEngine.processExitTick({
      positionId: posId,
      currentDate: '2026-12-17',
      currentTimeIst: '09:15',
      currentPremium: 130,
      isOpeningTickAt0915: true,
    });
    expect(firstExit.exited).toBe(true);
    expect(firstExit.exitReason).toBe('GAP_DOWN_STOP_LOSS');

    // Second attempt at 09:16 must be blocked
    const secondExit = await executionEngine.processExitTick({
      positionId: posId,
      currentDate: '2026-12-17',
      currentTimeIst: '09:16',
      currentPremium: 132,
    });
    expect(secondExit.exited).toBe(false);
    expect(secondExit.eventType).toBe('ALREADY_CLOSED_OR_EXITING');
  });

  it('22. Partial-fill handling closes remaining quantity safely without leaving orphan exposure', async () => {
    const entry = await executionEngine.evaluateAndEnter({
      index: 'NIFTY',
      tradingDate: '2026-12-16',
      open0915: 25950,
      close1519: 26040,
      optionPremium: 200,
    });
    expect(entry.executed).toBe(true);
    const pos = entry.position!;

    const exitRes = await executionEngine.processExitTick({
      positionId: pos.id,
      currentDate: '2026-12-17',
      currentTimeIst: '09:16',
      currentPremium: 230,
      simulatePartialFillQty: Math.floor(pos.quantity / 2),
    });
    expect(exitRes.exited).toBe(true);
    expect(exitRes.position!.openQuantity).toBe(0);
    expect(exitRes.position!.state).toBe('CLOSED');
    const brokerPositions = await paperBroker.getOpenPositions();
    expect(brokerPositions.length).toBe(0);
  });

  // 23-24: Exact Charges & Net P&L matching Strategy_Report.html to the paisa
  it('23-24. Correct entry/exit brokerage, statutory charges, and net P&L', () => {
    // Matches RAW.on trade 0: NIFTY 2025-12-02 in=110.3, out=135, lot=65 -> report net=1542.70
    const niftyCalc = calculateTradePnl({
      index: 'NIFTY',
      lots: 1,
      lotSize: 65,
      entryPremium: 110.3,
      exitPremium: 135,
    });
    expect(niftyCalc.grossPnl).toBe(1605.5);
    expect(niftyCalc.charges.entryBrokerage).toBe(20);
    expect(niftyCalc.charges.exitBrokerage).toBe(20);
    expect(niftyCalc.charges.totalBrokerage).toBe(40);
    expect(niftyCalc.charges.totalCharges).toBeCloseTo(62.8, 2);
    expect(niftyCalc.netPnl).toBeCloseTo(1542.7, 2);

    // Matches RAW.on trade 1: SENSEX 2025-12-02 in=410.5, out=476.45, lot=20 -> report net=1255.20
    const sensexCalc = calculateTradePnl({
      index: 'SENSEX',
      lots: 1,
      lotSize: 20,
      entryPremium: 410.5,
      exitPremium: 476.45,
    });
    expect(sensexCalc.grossPnl).toBe(1319);
    expect(sensexCalc.charges.totalCharges).toBeCloseTo(63.8, 2);
    expect(sensexCalc.netPnl).toBeCloseTo(1255.2, 2);
  });

  // 25: Simultaneous Independent NIFTY & SENSEX Execution
  it('25. Simultaneous independent NIFTY (CE) and SENSEX (PE) positions on the same day', async () => {
    const niftyEntry = await executionEngine.evaluateAndEnter({
      index: 'NIFTY',
      tradingDate: '2026-12-16',
      open0915: 25900,
      close1519: 26020, // CE
      optionPremium: 180,
    });
    const sensexEntry = await executionEngine.evaluateAndEnter({
      index: 'SENSEX',
      tradingDate: '2026-12-16',
      open0915: 85300,
      close1519: 85120, // PE
      optionPremium: 420,
    });

    expect(niftyEntry.executed).toBe(true);
    expect(sensexEntry.executed).toBe(true);
    expect(niftyEntry.position!.optionType).toBe('CE');
    expect(sensexEntry.position!.optionType).toBe('PE');
    expect(executionEngine.getOpenPositions().length).toBe(2);

    // NIFTY exits on gap-down SL at 09:15 while SENSEX remains open until 09:16 profit exit
    const nExit = await executionEngine.processExitTick({
      positionId: niftyEntry.position!.id,
      currentDate: '2026-12-17',
      currentTimeIst: '09:15',
      currentPremium: 110,
      isOpeningTickAt0915: true,
    });
    expect(nExit.exitReason).toBe('GAP_DOWN_STOP_LOSS');
    expect(executionEngine.getOpenPositions().length).toBe(1);

    const sExit = await executionEngine.processExitTick({
      positionId: sensexEntry.position!.id,
      currentDate: '2026-12-17',
      currentTimeIst: '09:16',
      currentPremium: 495,
    });
    expect(sExit.exitReason).toBe('PROFIT');
    expect(executionEngine.getOpenPositions().length).toBe(0);
  });

  // 26 & 30: Correct Index Candle Chart Selection & Missing Data Never Fabricated
  it('26 & 30. Chart data strictly matches trade index and never fabricates missing candles', async () => {
    const app = createApp();
    const listRes = await request(app).get('/api/trades?index=NIFTY&pageSize=2');
    expect(listRes.status).toBe(200);
    expect(listRes.body.items.length).toBeGreaterThan(0);

    const niftyTrade = listRes.body.items[0];
    const chartRes = await request(app).get(`/api/trades/${encodeURIComponent(niftyTrade.id)}/chart`);
    expect(chartRes.status).toBe(200);
    expect(chartRes.body.index).toBe('NIFTY');
    expect(chartRes.body.entrySession.candles.length).toBe(375);
    expect(chartRes.body.exitSession.candles.length).toBe(46);
    // NIFTY price range (~20k-30k), definitely not SENSEX (~70k-90k)
    const firstCandle = chartRes.body.entrySession.candles.find(Boolean);
    expect(firstCandle.open).toBeLessThan(40000);

    // Missing historical data is never fabricated
    const missing = marketDataService.getSignalQuoteFromCandles('NIFTY', '2099-01-01');
    expect(missing).toBeNull();
  });

  // 31-32: Restart Recovery & Broker Reconciliation
  it('31-32. Restart recovery and broker reconciliation detect mismatches safely', async () => {
    const entry = await executionEngine.evaluateAndEnter({
      index: 'SENSEX',
      tradingDate: '2026-12-16',
      open0915: 85000,
      close1519: 85200,
      optionPremium: 400,
    });
    expect(entry.executed).toBe(true);
    const pos = entry.position!;

    // Clean reconciliation passes
    const recOk = await executionEngine.reconcileWithBroker();
    expect(recOk.reconciled).toBe(true);
    expect(recOk.mismatches.length).toBe(0);

    // Simulate broker-side mismatch & restart recovery
    paperBroker.setSimulatedPosition(null, pos.contractSymbol);
    const recovery = await executionEngine.recoverOnStartup();
    expect(recovery.recoveredPositions).toBe(1);
    expect(recovery.mismatches).toBe(1);
    expect(store.getState().positions[0].state).toBe('RECONCILIATION_REQUIRED');
  });
});
