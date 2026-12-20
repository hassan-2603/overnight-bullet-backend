import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  IndexSymbol,
  LivePositionDTO,
  OptionType,
  StrategySettingsDTO,
  StrategyState,
  TradeLedgerRow,
  TradingMode,
} from '../shared/types';
import { STRATEGY_CONSTANTS } from '../shared/constants';
import { env } from '../config/env';
import {
  ParsedOvernightReport,
  RawIndexDayCandles,
  RawOvernightTrade,
  RawSkippedDay,
  computeHoldingIndexExtremes,
  parseStrategyReportHtml,
} from './report-parser';
import {
  calculatePositionSizing,
  calculateStopLossPremium,
  classifyHistoricalExitReason,
  formatOptionContractSymbol,
  generateHolidayAdjustedExpiries,
} from '../modules/strategy/strategy-rules';
import { calculateTradePnl } from '../modules/charges/charges.service';
import { getIstParts } from '../common/time';

export interface StoredSignal {
  id: string;
  idempotencyKey: string;
  index: IndexSymbol;
  tradingDate: string;
  signalTimeIst: string;
  open0915: number;
  close1519: number;
  optionType: OptionType;
  atmStrike: number;
  expiryDate: string;
  contractSymbol: string;
  status: string;
  skipReason: string | null;
  createdAt: string;
}

export interface StoredOrderFill {
  id: string;
  orderId: string;
  brokerFillId: string;
  quantity: number;
  price: number;
  filledAtUtc: string;
}

export interface StoredOrder {
  id: string;
  idempotencyKey: string;
  brokerOrderId: string | null;
  signalId: string | null;
  positionId: string | null;
  index: IndexSymbol;
  contractSymbol: string;
  side: 'BUY' | 'SELL';
  orderType: 'MARKET' | 'LIMIT';
  quantity: number;
  filledQuantity: number;
  lots: number;
  lotSize: number;
  requestedPrice: number | null;
  averagePrice: number | null;
  status: 'PENDING' | 'SUBMITTED' | 'PARTIALLY_FILLED' | 'FILLED' | 'CANCELLED' | 'REJECTED';
  mode: TradingMode;
  reason: string | null;
  fills: StoredOrderFill[];
  submittedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

export interface StoredPosition extends LivePositionDTO {
  idempotencyKey: string;
  signalId: string | null;
  openQuantity: number;
  exitSubmitted: boolean;
  exitOrderId: string | null;
  dayOpenPrice: number;
  indexSpotPrice: number;
  createdAt: string;
  updatedAt: string;
}

export interface StoredStopLossEvent {
  id: string;
  positionId: string;
  eventType: string;
  triggerPremium: number;
  observedPremium: number;
  eventTimeIst: string;
  occurredAtUtc: string;
  notes: string | null;
}

export interface StoredSettingsVersion {
  id: string;
  version: number;
  snapshot: StrategySettingsDTO;
  preview: unknown;
  savedAt: string;
}

export interface StoredInstrument {
  id: string;
  index: IndexSymbol;
  symbol: string;
  exchange: 'NSE' | 'BSE';
  optionType: OptionType;
  strike: number;
  expiryDate: string;
  lotSize: number;
  tickSize: number;
  isActive: boolean;
  syncedAt: string;
}

export interface StoredAuditLog {
  id: string;
  category: string;
  action: string;
  entityType: string | null;
  entityId: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface StoredSchedulerRecord {
  id: string;
  jobName: string;
  index: IndexSymbol | null;
  scheduledFor: string;
  executedAt: string;
  status: 'SUCCESS' | 'SKIPPED' | 'FAILED';
  message: string;
  details?: Record<string, unknown>;
}

export interface StoredBacktestSession {
  id: string;
  name: string;
  startingCapital: number;
  sizingMode: 'COMPOUNDING' | 'FIXED_PREMIUM';
  niftyAllocationPct: number;
  sensexAllocationPct: number;
  indexFilter: 'BOTH' | 'NIFTY' | 'SENSEX';
  startDate: string | null;
  endDate: string | null;
  finalCapital: number;
  totalReturnPct: number;
  maxDrawdownPct: number;
  totalTrades: number;
  winRatePct: number;
  summary: Record<string, unknown>;
  createdAt: string;
}

export interface EngineRuntimeState {
  index: IndexSymbol;
  state: StrategyState;
  tradingDate: string;
  dayOpen0915: number | null;
  close1519: number | null;
  signalDirection: OptionType | null;
  selectedStrike: number | null;
  selectedExpiry: string | null;
  contractSymbol: string | null;
  currentOptionPremium: number | null;
  lastUpdatedUtc: string;
  lastError: string | null;
}

export interface PersistedState {
  settings: StrategySettingsDTO;
  settingsVersions: StoredSettingsVersion[];
  lotSizes: Record<IndexSymbol, number>;
  expiryCalendar: Record<IndexSymbol, string[]>;
  instruments: StoredInstrument[];
  instrumentMasterSyncedAt: string | null;
  signals: StoredSignal[];
  orders: StoredOrder[];
  positions: StoredPosition[];
  stopLossEvents: StoredStopLossEvent[];
  liveTrades: TradeLedgerRow[];
  auditLogs: StoredAuditLog[];
  schedulerRecords: StoredSchedulerRecord[];
  backtestSessions: StoredBacktestSession[];
  engineStates: Record<IndexSymbol, EngineRuntimeState>;
  paperTestsPassed: boolean;
}

function defaultSettings(): StrategySettingsDTO {
  return {
    id: 'default-settings',
    version: 1,
    totalCapital: STRATEGY_CONSTANTS.DEFAULT_TOTAL_CAPITAL,
    startingCapital: STRATEGY_CONSTANTS.DEFAULT_TOTAL_CAPITAL,
    niftyAllocationPct: STRATEGY_CONSTANTS.DEFAULT_NIFTY_ALLOCATION_PCT,
    sensexAllocationPct: STRATEGY_CONSTANTS.DEFAULT_SENSEX_ALLOCATION_PCT,
    sizingMode: 'COMPOUNDING',
    tradingMode: 'PAPER',
    liveTradingConfirmed: false,
    niftyEnabled: true,
    sensexEnabled: true,
    evaluationTimeIst: STRATEGY_CONSTANTS.EVALUATION_TIME_IST,
    referenceOpenTimeIst: STRATEGY_CONSTANTS.REFERENCE_OPEN_TIME_IST,
    referenceCloseTimeIst: STRATEGY_CONSTANTS.REFERENCE_CLOSE_TIME_IST,
    niftyStrikeStep: STRATEGY_CONSTANTS.NIFTY_STRIKE_STEP,
    sensexStrikeStep: STRATEGY_CONSTANTS.SENSEX_STRIKE_STEP,
    stopLossPct: STRATEGY_CONSTANTS.DEFAULT_STOP_LOSS_PCT,
    slActivationTimeIst: STRATEGY_CONSTANTS.SL_ACTIVATION_TIME_IST,
    gapDownExitTimeIst: STRATEGY_CONSTANTS.GAP_DOWN_EXIT_TIME_IST,
    mandatoryExitTimeIst: STRATEGY_CONSTANTS.MANDATORY_EXIT_TIME_IST,
    brokeragePerLotPerOrder: STRATEGY_CONSTANTS.DEFAULT_CHARGES.brokeragePerLotPerOrder,
    sttSellPct: STRATEGY_CONSTANTS.DEFAULT_CHARGES.sttSellPct,
    nseExchangeChargePct: STRATEGY_CONSTANTS.DEFAULT_CHARGES.nseExchangeChargePct,
    bseExchangeChargePct: STRATEGY_CONSTANTS.DEFAULT_CHARGES.bseExchangeChargePct,
    sebiChargePct: STRATEGY_CONSTANTS.DEFAULT_CHARGES.sebiChargePct,
    stampDutyBuyPct: STRATEGY_CONSTANTS.DEFAULT_CHARGES.stampDutyBuyPct,
    gstPct: STRATEGY_CONSTANTS.DEFAULT_CHARGES.gstPct,
    timezone: STRATEGY_CONSTANTS.TIMEZONE,
    savedAt: new Date().toISOString(),
  };
}

class OvernightBulletStore {
  private state!: PersistedState;
  private rawReport: ParsedOvernightReport | null = null;
  private historicalRawTrades: RawOvernightTrade[] = [];
  private indexCandles: Record<string, RawIndexDayCandles> = {};
  private skippedDays: Record<IndexSymbol, RawSkippedDay[]> = { NIFTY: [], SENSEX: [] };
  private stateFilePath: string;
  private initialized = false;

  constructor(dataDir?: string) {
    const dir = dataDir || path.resolve(process.cwd(), 'data');
    this.stateFilePath = path.join(dir, 'state.json');
  }

  public init(options?: { reportHtmlPath?: string; dataDir?: string; reset?: boolean }): void {
    if (options?.dataDir) {
      this.stateFilePath = path.join(options.dataDir, 'state.json');
    }
    const dir = path.dirname(this.stateFilePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const reportPath = options?.reportHtmlPath || env.REPORT_HTML_PATH;
    if (fs.existsSync(reportPath)) {
      this.rawReport = parseStrategyReportHtml(reportPath);
      this.historicalRawTrades = this.rawReport.trades;
      this.indexCandles = this.rawReport.indexCandles;
      this.skippedDays = this.rawReport.skippedDays;
    }

    if (!options?.reset && fs.existsSync(this.stateFilePath)) {
      try {
        const raw = fs.readFileSync(this.stateFilePath, 'utf8');
        this.state = JSON.parse(raw) as PersistedState;
      } catch {
        this.state = this.createInitialState();
        this.persist();
      }
    } else {
      this.state = this.createInitialState();
      this.persist();
    }

    this.initialized = true;
  }

  private createInitialState(): PersistedState {
    const todayIst = getIstParts().dateStr;
    const settings = defaultSettings();
    const lotSizes: Record<IndexSymbol, number> = this.rawReport?.lotSizes ?? {
      NIFTY: STRATEGY_CONSTANTS.DEFAULT_NIFTY_LOT_SIZE,
      SENSEX: STRATEGY_CONSTANTS.DEFAULT_SENSEX_LOT_SIZE,
    };

    const niftyExpiries = generateHolidayAdjustedExpiries('NIFTY', todayIst, 8);
    const sensexExpiries = generateHolidayAdjustedExpiries('SENSEX', todayIst, 8);

    return {
      settings,
      settingsVersions: [
        {
          id: crypto.randomUUID(),
          version: 1,
          snapshot: { ...settings },
          preview: null,
          savedAt: settings.savedAt,
        },
      ],
      lotSizes,
      expiryCalendar: {
        NIFTY: niftyExpiries,
        SENSEX: sensexExpiries,
      },
      instruments: this.buildInitialInstruments(lotSizes, niftyExpiries, sensexExpiries),
      instrumentMasterSyncedAt: new Date().toISOString(),
      signals: [],
      orders: [],
      positions: [],
      stopLossEvents: [],
      liveTrades: [],
      auditLogs: [
        {
          id: crypto.randomUUID(),
          category: 'SYSTEM',
          action: 'INITIALIZED',
          entityType: 'ENGINE',
          entityId: null,
          details: {
            tradingMode: 'PAPER',
            historicalTradesLoaded: this.historicalRawTrades.length,
            indexCandleDaysLoaded: Object.keys(this.indexCandles).length,
          },
          createdAt: new Date().toISOString(),
        },
      ],
      schedulerRecords: [],
      backtestSessions: [],
      engineStates: {
        NIFTY: {
          index: 'NIFTY',
          state: 'WAITING',
          tradingDate: todayIst,
          dayOpen0915: null,
          close1519: null,
          signalDirection: null,
          selectedStrike: null,
          selectedExpiry: niftyExpiries.find((e) => e > todayIst) ?? null,
          contractSymbol: null,
          currentOptionPremium: null,
          lastUpdatedUtc: new Date().toISOString(),
          lastError: null,
        },
        SENSEX: {
          index: 'SENSEX',
          state: 'WAITING',
          tradingDate: todayIst,
          dayOpen0915: null,
          close1519: null,
          signalDirection: null,
          selectedStrike: null,
          selectedExpiry: sensexExpiries.find((e) => e > todayIst) ?? null,
          contractSymbol: null,
          currentOptionPremium: null,
          lastUpdatedUtc: new Date().toISOString(),
          lastError: null,
        },
      },
      paperTestsPassed: false,
    };
  }

  private buildInitialInstruments(
    lotSizes: Record<IndexSymbol, number>,
    niftyExpiries: string[],
    sensexExpiries: string[]
  ): StoredInstrument[] {
    const instruments: StoredInstrument[] = [];
    const now = new Date().toISOString();

    // Derive representative ATM ranges around the latest known index spot from historical data
    const latestNifty = [...this.historicalRawTrades].reverse().find((t) => t.ix === 'NIFTY');
    const latestSensex = [...this.historicalRawTrades].reverse().find((t) => t.ix === 'SENSEX');
    const niftyCenter = latestNifty ? Math.round(latestNifty.s / 50) * 50 : 25800;
    const sensexCenter = latestSensex ? Math.round(latestSensex.s / 100) * 100 : 84500;

    for (const exp of niftyExpiries.slice(0, 4)) {
      for (let delta = -10; delta <= 10; delta++) {
        const strike = niftyCenter + delta * 50;
        for (const opt of ['CE', 'PE'] as OptionType[]) {
          instruments.push({
            id: `NSE-${exp}-${strike}-${opt}`,
            index: 'NIFTY',
            symbol: formatOptionContractSymbol('NIFTY', exp, strike, opt),
            exchange: 'NSE',
            optionType: opt,
            strike,
            expiryDate: exp,
            lotSize: lotSizes.NIFTY,
            tickSize: 0.05,
            isActive: true,
            syncedAt: now,
          });
        }
      }
    }

    for (const exp of sensexExpiries.slice(0, 4)) {
      for (let delta = -10; delta <= 10; delta++) {
        const strike = sensexCenter + delta * 100;
        for (const opt of ['CE', 'PE'] as OptionType[]) {
          instruments.push({
            id: `BSE-${exp}-${strike}-${opt}`,
            index: 'SENSEX',
            symbol: formatOptionContractSymbol('SENSEX', exp, strike, opt),
            exchange: 'BSE',
            optionType: opt,
            strike,
            expiryDate: exp,
            lotSize: lotSizes.SENSEX,
            tickSize: 0.05,
            isActive: true,
            syncedAt: now,
          });
        }
      }
    }

    return instruments;
  }

  public ensureInit(): void {
    if (!this.initialized) {
      this.init();
    }
  }

  public persist(): void {
    const dir = path.dirname(this.stateFilePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmp = `${this.stateFilePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.stateFilePath);
  }

  public getState(): PersistedState {
    this.ensureInit();
    return this.state;
  }

  public getRawHistoricalTrades(): RawOvernightTrade[] {
    this.ensureInit();
    return this.historicalRawTrades;
  }

  public getIndexDayCandles(index: IndexSymbol, dateStr: string): RawIndexDayCandles | undefined {
    this.ensureInit();
    return this.indexCandles[`${index}|${dateStr}`];
  }

  public getSkippedDays(): Record<IndexSymbol, RawSkippedDay[]> {
    this.ensureInit();
    return this.skippedDays;
  }

  /**
   * Simulates the historical Overnight Bullet trades from Strategy_Report.html
   * using the configured capital, allocation percentages, sizing mode, and charges.
   * Never fabricates trades or prices.
   */
  public simulateHistoricalTrades(options?: {
    startingCapital?: number;
    niftyAllocationPct?: number;
    sensexAllocationPct?: number;
    sizingMode?: 'COMPOUNDING' | 'FIXED_PREMIUM';
    indexFilter?: 'BOTH' | 'NIFTY' | 'SENSEX';
    startDate?: string;
    endDate?: string;
  }): TradeLedgerRow[] {
    this.ensureInit();
    const s = this.state.settings;
    const cap0 = options?.startingCapital ?? s.startingCapital;
    const niftyPct = options?.niftyAllocationPct ?? s.niftyAllocationPct;
    const sensexPct = options?.sensexAllocationPct ?? s.sensexAllocationPct;
    const sizingMode = options?.sizingMode ?? s.sizingMode;
    const indexFilter = options?.indexFilter ?? 'BOTH';

    const filtered = this.historicalRawTrades.filter((t) => {
      if (indexFilter !== 'BOTH' && t.ix !== indexFilter) return false;
      if (options?.startDate && t.d < options.startDate) return false;
      if (options?.endDate && t.d > options.endDate) return false;
      return true;
    });

    const byDate = new Map<string, RawOvernightTrade[]>();
    for (const t of filtered) {
      const list = byDate.get(t.d) || [];
      list.push(t);
      byDate.set(t.d, list);
    }

    let equity = cap0;
    const rows: TradeLedgerRow[] = [];

    for (const date of [...byDate.keys()].sort()) {
      const baseEquity = equity;
      const dayTrades = byDate.get(date)!;
      const dayRows: TradeLedgerRow[] = [];
      let dayNetPnl = 0;

      for (const t of dayTrades) {
        const leg = t.v[0];
        const isSensex0920 = t.strategyTag === 'OVERNIGHT_SENSEX_0920';
        const lotSize = t.lotSizeOverride ?? this.state.lotSizes[t.ix];
        const allocPct = isSensex0920
          ? s.sensex0920AllocationPct && s.sensex0920AllocationPct > 0
            ? s.sensex0920AllocationPct
            : sensexPct
          : t.ix === 'NIFTY'
          ? niftyPct
          : sensexPct;

        const sizing = calculatePositionSizing({
          currentCapital: baseEquity,
          startingCapital: cap0,
          allocationPct: allocPct,
          sizingMode,
          optionPremium: leg.in,
          lotSize,
        });

        const slPremium = calculateStopLossPremium(leg.in, t.slPctOverride ?? s.stopLossPct);
        const exitReason = classifyHistoricalExitReason({
          why: leg.why,
          entryPremium: leg.in,
          exitPremium: leg.out,
          stopLossPremium: slPremium,
          exitTimeIst: leg.xh,
        });

        const pnlCalc = calculateTradePnl({
          index: t.ix,
          lots: sizing.affordableLots,
          lotSize,
          entryPremium: leg.in,
          exitPremium: leg.out,
          chargesConfig: {
            brokeragePerLotPerOrder: s.brokeragePerLotPerOrder,
            sttSellPct: s.sttSellPct,
            nseExchangeChargePct: s.nseExchangeChargePct,
            bseExchangeChargePct: s.bseExchangeChargePct,
            sebiChargePct: s.sebiChargePct,
            stampDutyBuyPct: s.stampDutyBuyPct,
            gstPct: s.gstPct,
          },
        });

        // Compute actual 1-lot P&L even when affordableLots == 0 so the ledger column stays informative
        const oneLotCalc =
          sizing.affordableLots > 0
            ? pnlCalc.pnlPerLot
            : calculateTradePnl({
                index: t.ix,
                lots: 1,
                lotSize,
                entryPremium: leg.in,
                exitPremium: leg.out,
              }).netPnl;

        dayNetPnl += pnlCalc.netPnl;

        const entryDayCandles = this.indexCandles[`${t.ix}|${t.d}`];
        const exitDayCandles = this.indexCandles[`${t.ix}|${t.nd}`];
        const extremes = computeHoldingIndexExtremes(entryDayCandles, exitDayCandles, leg.xh);

        dayRows.push({
          id: isSensex0920 ? `SENSEX-0920-${t.d}-${t.K}${t.t}` : `${t.ix}-${t.d}-${t.K}${t.t}`,
          tradingDate: t.d,
          exitDate: t.nd,
          index: t.ix,
          expiry: t.E,
          entryTimeIst: t.eh || this.rawReport?.params.at || '15:20',
          exitTimeIst: leg.xh,
          signalTimeIst: '15:19',
          indexSpotPrice: t.s,
          dayOpenPrice: t.o0,
          optionContract: isSensex0920 ? `SENSEX ${t.K} ${t.t} (09:20)` : `${t.ix} ${t.K} ${t.t}`,
          optionType: t.t,
          strike: t.K,
          buyingPremium: leg.in,
          sellingPremium: leg.out,
          stopLossPremium: slPremium,
          exitReason,
          optionPoints: pnlCalc.points,
          highestIndexPrice: extremes.highestIndexPrice,
          deepestIndexPrice: extremes.deepestIndexPrice,
          timeHighestReached: extremes.timeHighestReached,
          timeDeepestReached: extremes.timeDeepestReached,
          pnlPerLot: oneLotCalc,
          lots: sizing.affordableLots,
          lotSize,
          totalQuantity: pnlCalc.totalQuantity,
          amountInvested: pnlCalc.amountInvested,
          grossPnl: pnlCalc.grossPnl,
          totalBrokerage: pnlCalc.charges.totalBrokerage,
          totalStatutoryCharges: pnlCalc.charges.totalStatutoryCharges,
          totalCharges: pnlCalc.charges.totalCharges,
          netPnl: pnlCalc.netPnl,
          returnPct: pnlCalc.returnPct,
          capitalAfterTrade: 0, // populated after day aggregation
          executionSource: 'HISTORICAL_REPORT',
          dataStatus: entryDayCandles && exitDayCandles ? 'COMPLETE' : 'INCOMPLETE',
        });
      }

      equity = Number((baseEquity + dayNetPnl).toFixed(2));
      for (const r of dayRows) {
        r.capitalAfterTrade = equity;
        rows.push(r);
      }
    }

    return rows;
  }

  public addAuditLog(
    category: string,
    action: string,
    details: Record<string, unknown>,
    entityType: string | null = null,
    entityId: string | null = null
  ): StoredAuditLog {
    this.ensureInit();
    const log: StoredAuditLog = {
      id: crypto.randomUUID(),
      category,
      action,
      entityType,
      entityId,
      details,
      createdAt: new Date().toISOString(),
    };
    this.state.auditLogs.unshift(log);
    if (this.state.auditLogs.length > 2000) {
      this.state.auditLogs = this.state.auditLogs.slice(0, 2000);
    }
    this.persist();
    return log;
  }

  public addSchedulerRecord(record: Omit<StoredSchedulerRecord, 'id' | 'executedAt'>): StoredSchedulerRecord {
    this.ensureInit();
    const entry: StoredSchedulerRecord = {
      id: crypto.randomUUID(),
      executedAt: new Date().toISOString(),
      ...record,
    };
    this.state.schedulerRecords.unshift(entry);
    if (this.state.schedulerRecords.length > 500) {
      this.state.schedulerRecords = this.state.schedulerRecords.slice(0, 500);
    }
    this.persist();
    return entry;
  }
}

export const store = new OvernightBulletStore();
export { OvernightBulletStore };
