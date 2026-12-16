export const STRATEGY_CONSTANTS = {
  NAME: 'Overnight Bullet',
  TIMEZONE: 'Asia/Kolkata',
  EVALUATION_TIME_IST: '15:20',
  REFERENCE_OPEN_TIME_IST: '09:15',
  REFERENCE_CLOSE_TIME_IST: '15:19',
  SL_ACTIVATION_TIME_IST: '09:15',
  GAP_DOWN_EXIT_TIME_IST: '09:15',
  MANDATORY_EXIT_TIME_IST: '09:16',
  DEFAULT_STOP_LOSS_PCT: 30,
  DEFAULT_NIFTY_ALLOCATION_PCT: 20,
  DEFAULT_SENSEX_ALLOCATION_PCT: 20,
  DEFAULT_TOTAL_CAPITAL: 1_000_000,
  NIFTY_STRIKE_STEP: 50,
  SENSEX_STRIKE_STEP: 100,
  DEFAULT_NIFTY_LOT_SIZE: 65,
  DEFAULT_SENSEX_LOT_SIZE: 20,
  ENTRY_SESSION_MINUTES: 375, // 09:15 to 15:29
  EXIT_SESSION_MINUTES: 46,   // 09:15 to 10:00
  DEFAULT_CHARGES: {
    brokeragePerLotPerOrder: 20,
    sttSellPct: 0.001,            // 0.1% on sell value
    nseExchangeChargePct: 0.0003503, // 0.03503% NSE options
    bseExchangeChargePct: 0.000325,  // 0.0325% BSE options
    sebiChargePct: 0.000001,      // 0.0001% (₹10/Cr)
    stampDutyBuyPct: 0.00003,     // 0.003% on buy value
    gstPct: 0.18,                 // 18% on brokerage + exchange + SEBI
  },
} as const;

export const PLAYBOOK_RULES = [
  {
    number: 1,
    title: 'Daily Signal at 15:20 IST',
    description:
      'Every trading day at exactly 15:20 IST, evaluate NIFTY and SENSEX separately using today’s 09:15 opening price and 15:19 closing price.',
  },
  {
    number: 2,
    title: 'Independent CE / PE Selection',
    description:
      'If 15:19 close > 09:15 open, buy CE. If 15:19 close <= 09:15 open, buy PE (equality always selects PE). NIFTY and SENSEX run independently.',
  },
  {
    number: 3,
    title: 'ATM Strike Selection',
    description:
      'Round the 15:19 index closing price to the nearest 50 for NIFTY and nearest 100 for SENSEX, validated against the official instrument master.',
  },
  {
    number: 4,
    title: 'Weekly Expiry Selection',
    description:
      'Select the nearest upcoming weekly expiry. On the selected index’s expiry day, buy next week’s contract so the position can be held overnight.',
  },
  {
    number: 5,
    title: 'Overnight Holding',
    description:
      'Hold the option overnight into the next trading session with no intraday target, trailing stop-loss, or break-even stop-loss.',
  },
  {
    number: 6,
    title: '30% Option Premium Stop-Loss',
    description:
      'SL = Entry Premium × 0.70. Inactive overnight, active at 09:15 IST next trading day. Gap-down at or below SL exits immediately at 09:15 market price; otherwise monitor SL and mandatory market exit at 09:16 IST.',
  },
  {
    number: 7,
    title: 'Capital Allocation & Position Sizing',
    description:
      'Default 20% capital for NIFTY and 20% for SENSEX (40% combined, 60% unused). Lots = FLOOR(allocation / (premium × official lot size)). Never exceed allocation or transfer unused funds between indices.',
  },
  {
    number: 8,
    title: 'Brokerage & Statutory Charges',
    description:
      '₹20 per lot per order plus STT, NSE/BSE exchange charges, SEBI turnover fees, stamp duty, and 18% GST calculated separately on entry and exit.',
  },
] as const;
