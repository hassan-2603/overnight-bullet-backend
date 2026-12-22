export type IndexSymbol = 'NIFTY' | 'SENSEX';
export type OptionType = 'CE' | 'PE';
export type TradingMode = 'PAPER' | 'LIVE';
export type SizingMode = 'COMPOUNDING' | 'FIXED_PREMIUM';

export type ExitReason =
  | 'PROFIT'
  | 'LOSS'
  | 'STOP_LOSS'
  | 'GAP_DOWN_STOP_LOSS';

export type StrategyState =
  | 'WAITING'
  | 'SIGNAL_READY'
  | 'CONTRACT_VALIDATED'
  | 'ENTRY_PENDING'
  | 'POSITION_OPEN'
  | 'OVERNIGHT_HOLD'
  | 'EXIT_MONITORING'
  | 'STOP_LOSS_TRIGGERED'
  | 'MANDATORY_EXIT_PENDING'
  | 'EXIT_PENDING'
  | 'CLOSED'
  | 'RECONCILIATION_REQUIRED'
  | 'ERROR';

export interface StrategySettingsDTO {
  id: string;
  version: number;
  totalCapital: number;
  startingCapital: number;
  niftyAllocationPct: number;
  sensexAllocationPct: number;
  sensex0920AllocationPct?: number;
  sensex0920SizingMode?: SizingMode;
  sensex0920StartingCapital?: number;
  sizingMode: SizingMode;
  tradingMode: TradingMode;
  liveTradingConfirmed: boolean;
  niftyEnabled: boolean;
  sensexEnabled: boolean;
  sensex0920Enabled?: boolean;
  evaluationTimeIst: string;
  referenceOpenTimeIst: string;
  referenceCloseTimeIst: string;
  niftyStrikeStep: number;
  sensexStrikeStep: number;
  stopLossPct: number;
  slActivationTimeIst: string;
  gapDownExitTimeIst: string;
  mandatoryExitTimeIst: string;
  brokeragePerLotPerOrder: number;
  sttSellPct: number;
  nseExchangeChargePct: number;
  bseExchangeChargePct: number;
  sebiChargePct: number;
  stampDutyBuyPct: number;
  gstPct: number;
  timezone: string;
  savedAt: string;
}

export interface AllocationPreview {
  totalCapital: number;
  basisCapital: number;
  sizingMode: SizingMode;
  niftyAllocationAmount: number;
  sensexAllocationAmount: number;
  sensex0920AllocationAmount?: number;
  combinedAllocationAmount: number;
  combinedAllocationPct: number;
  unusedCapitalAmount: number;
  unusedCapitalPct: number;
  nifty: {
    enabled: boolean;
    allocationAmount: number;
    lotSize: number;
    samplePremium: number;
    costPerLot: number;
    affordableLots: number;
    totalQuantity: number;
    estimatedInvested: number;
    skipReason: string | null;
  };
  sensex: {
    enabled: boolean;
    allocationAmount: number;
    lotSize: number;
    samplePremium: number;
    costPerLot: number;
    affordableLots: number;
    totalQuantity: number;
    estimatedInvested: number;
    skipReason: string | null;
  };
  sensex0920?: {
    enabled: boolean;
    allocationAmount: number;
    lotSize: number;
    samplePremium: number;
    costPerLot: number;
    affordableLots: number;
    totalQuantity: number;
    estimatedInvested: number;
    skipReason: string | null;
  };
}

export interface ChargesBreakdown {
  entryBrokerage: number;
  exitBrokerage: number;
  totalBrokerage: number;
  entryExchangeCharges: number;
  exitExchangeCharges: number;
  entrySebiCharges: number;
  exitSebiCharges: number;
  stampDuty: number;
  stt: number;
  entryGst: number;
  exitGst: number;
  entryChargesTotal: number;
  exitChargesTotal: number;
  totalStatutoryCharges: number;
  totalCharges: number;
}

export interface IndexCandlePoint {
  minuteIndex: number; // 0 = 09:15, 374 = 15:29
  timeIst: string;     // "09:15" .. "15:29"
  timestampUtc: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface TradeChartData {
  tradeId: string;
  index: IndexSymbol;
  entryDate: string;
  exitDate: string;
  optionContract: string;
  optionType: OptionType;
  strike: number;
  expiry: string;
  entryTimeIst: string;
  exitTimeIst: string;
  entryPremium: number;
  stopLossPremium: number;
  stopLossPct: number;
  exitPremium: number;
  exitReason: ExitReason;
  points: number;
  dayOpenIndex: number;
  signalSpotIndex: number;
  entrySession: {
    date: string;
    source: string | null;
    complete: boolean;
    candles: (IndexCandlePoint | null)[];
  };
  exitSession: {
    date: string;
    source: string | null;
    complete: boolean;
    candles: (IndexCandlePoint | null)[];
  };
  dataWarning: string | null;
}

export interface TradeLedgerRow {
  id: string;
  tradingDate: string;
  exitDate: string;
  index: IndexSymbol;
  expiry: string;
  entryTimeIst: string;
  exitTimeIst: string;
  signalTimeIst: string;
  indexSpotPrice: number;
  dayOpenPrice: number;
  optionContract: string;
  optionType: OptionType;
  strike: number;
  buyingPremium: number;
  sellingPremium: number;
  stopLossPremium: number;
  exitReason: ExitReason;
  optionPoints: number;
  highestIndexPrice: number | null;
  deepestIndexPrice: number | null;
  timeHighestReached: string | null;
  timeDeepestReached: string | null;
  pnlPerLot: number;
  lots: number;
  lotSize: number;
  totalQuantity: number;
  amountInvested: number;
  grossPnl: number;
  totalBrokerage: number;
  totalStatutoryCharges: number;
  totalCharges: number;
  netPnl: number;
  returnPct: number;
  capitalAfterTrade: number;
  executionSource: 'HISTORICAL_REPORT' | 'PAPER' | 'LIVE';
  dataStatus: 'COMPLETE' | 'INCOMPLETE';
}

export interface LivePositionDTO {
  id: string;
  index: IndexSymbol;
  contractSymbol: string;
  optionType: OptionType;
  strike: number;
  expiry: string;
  entryDate: string;
  entryTimeIst: string;
  exitTimeIst?: string;
  entryPremium: number;
  quantity: number;
  lots: number;
  lotSize: number;
  originalStopLoss: number;
  currentPremium: number;
  unrealizedPnl: number;
  unrealizedPnlPct: number;
  nextScheduledAction: string;
  state: StrategyState;
  mode: TradingMode;
  slActive: boolean;
  entryOrderId: string;
}

export interface IndexEngineStatus {
  index: IndexSymbol;
  enabled: boolean;
  state: StrategyState;
  tradingDate: string;
  dayOpen0915: number | null;
  close1519: number | null;
  signalDirection: OptionType | null;
  selectedStrike: number | null;
  selectedExpiry: string | null;
  contractSymbol: string | null;
  lotSize: number;
  currentOptionPremium: number | null;
  allocationAmount: number;
  affordableLots: number;
  position: LivePositionDTO | null;
  lastUpdatedUtc: string;
  lastError: string | null;
}

export interface DashboardSummaryDTO {
  tradingMode: TradingMode;
  timezone: string;
  serverTimeIst: string;
  nextScheduledEvent: {
    label: string;
    timeIst: string;
    countdownSeconds: number;
  };
  capital: {
    totalCapital: number;
    niftyAllocation: number;
    sensexAllocation: number;
    combinedAllocation: number;
    unusedCapital: number;
    sizingMode: SizingMode;
  };
  indices: {
    NIFTY: IndexEngineStatus;
    SENSEX: IndexEngineStatus;
  };
  portfolio: {
    openPositionsCount: number;
    unrealizedPnl: number;
    completedTrades: number;
    totalNetPnl: number;
    todayTradesCount?: number;
    todayNetPnl?: number;
    winRatePct: number;
    currentEquity: number;
  };
  connections: {
    broker: { connected: boolean; provider: string; status: string };
    marketData: { connected: boolean; provider: string; status: string };
    instrumentMaster: { synced: boolean; lastSyncedUtc: string | null; count: number };
    exchangeCalendar: { isTradingDay: boolean; nextTradingDay: string; holidayName: string | null };
  };
}
