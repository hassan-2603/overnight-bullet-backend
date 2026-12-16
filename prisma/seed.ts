import path from 'path';
import bcrypt from 'bcryptjs';
import Decimal from 'decimal.js';
import { prisma } from '../src/database/prisma';
import { parseStrategyReportHtml, computeHoldingIndexExtremes } from '../src/database/report-parser';
import {
  calculatePositionSizing,
  calculateStopLossPremium,
  classifyHistoricalExitReason,
} from '../src/modules/strategy/strategy-rules';
import { calculateTradePnl } from '../src/modules/charges/charges.service';
import { STRATEGY_CONSTANTS } from '../src/shared/constants';
import { istDateTimeToUtc, minuteIndexToIst } from '../src/common/time';

async function main() {
  const reportPath =
    process.env.REPORT_HTML_PATH || path.resolve(__dirname, '../../Strategy_Report.html');

  console.log('Seeding Overnight Bullet PostgreSQL database (NUMERIC(18,4))...');

  const passwordHash = await bcrypt.hash('OvernightBullet#2026', 10);
  await prisma.user.upsert({
    where: { email: 'trader@overnightbullet.local' },
    update: {},
    create: {
      email: 'trader@overnightbullet.local',
      name: 'Overnight Bullet Trader',
      passwordHash,
      role: 'ADMIN',
    },
  });

  const existingConfig = await prisma.tradingConfig.findFirst({
    orderBy: { version: 'desc' },
  });
  if (!existingConfig) {
    const created = await prisma.tradingConfig.create({
      data: {
        version: 1,
        totalCapital: new Decimal(STRATEGY_CONSTANTS.DEFAULT_TOTAL_CAPITAL).toFixed(4),
        startingCapital: new Decimal(STRATEGY_CONSTANTS.DEFAULT_TOTAL_CAPITAL).toFixed(4),
        niftyAllocationPct: new Decimal(STRATEGY_CONSTANTS.DEFAULT_NIFTY_ALLOCATION_PCT).toFixed(4),
        sensexAllocationPct: new Decimal(STRATEGY_CONSTANTS.DEFAULT_SENSEX_ALLOCATION_PCT).toFixed(4),
        sizingMode: 'COMPOUNDING',
        tradingMode: 'PAPER',
        liveTradingConfirmed: false,
      },
    });
    await prisma.settingsVersion.create({
      data: {
        version: 1,
        snapshotJson: created as unknown as object,
        previewJson: {},
      },
    });
  }

  const parsed = parseStrategyReportHtml(reportPath);
  console.log(
    `Parsed ${parsed.trades.length} Overnight Bullet trades and ${Object.keys(parsed.indexCandles).length} index candle days.`
  );

  let equity = new Decimal(STRATEGY_CONSTANTS.DEFAULT_TOTAL_CAPITAL);
  const byDate = new Map<string, typeof parsed.trades>();
  for (const t of parsed.trades) {
    const list = byDate.get(t.d) || [];
    list.push(t);
    byDate.set(t.d, list);
  }

  for (const date of [...byDate.keys()].sort()) {
    const baseEquity = equity;
    let dayPnl = new Decimal(0);
    const dayTrades = byDate.get(date)!;

    for (const t of dayTrades) {
      const leg = t.v[0];
      const lotSize = parsed.lotSizes[t.ix];
      const sizing = calculatePositionSizing({
        currentCapital: baseEquity.toNumber(),
        startingCapital: STRATEGY_CONSTANTS.DEFAULT_TOTAL_CAPITAL,
        allocationPct: 20,
        sizingMode: 'COMPOUNDING',
        optionPremium: leg.in,
        lotSize,
      });
      const slPremium = calculateStopLossPremium(leg.in, 30);
      const exitReason = classifyHistoricalExitReason({
        why: leg.why,
        entryPremium: leg.in,
        exitPremium: leg.out,
        stopLossPremium: slPremium,
        exitTimeIst: leg.xh,
      });
      const pnl = calculateTradePnl({
        index: t.ix,
        lots: sizing.affordableLots,
        lotSize,
        entryPremium: leg.in,
        exitPremium: leg.out,
      });
      dayPnl = dayPnl.plus(pnl.netPnl);

      const extremes = computeHoldingIndexExtremes(
        parsed.indexCandles[`${t.ix}|${t.d}`],
        parsed.indexCandles[`${t.ix}|${t.nd}`],
        leg.xh
      );
      const optionContract = `${t.ix} ${t.K} ${t.t}`;

      await prisma.tradeRecord.upsert({
        where: {
          index_tradingDate_optionContract_executionSource: {
            index: t.ix,
            tradingDate: t.d,
            optionContract,
            executionSource: 'HISTORICAL_REPORT',
          },
        },
        update: {},
        create: {
          tradingDate: t.d,
          exitDate: t.nd,
          index: t.ix,
          expiryDate: t.E,
          entryTimeIst: parsed.params.at,
          exitTimeIst: leg.xh,
          dayOpenPrice: new Decimal(t.o0).toFixed(4),
          indexSpotPrice: new Decimal(t.s).toFixed(4),
          optionContract,
          optionType: t.t,
          strike: t.K,
          buyingPremium: new Decimal(leg.in).toFixed(4),
          sellingPremium: new Decimal(leg.out).toFixed(4),
          stopLossPremium: new Decimal(slPremium).toFixed(4),
          exitReason,
          optionPoints: new Decimal(pnl.points).toFixed(4),
          highestIndexPrice:
            extremes.highestIndexPrice != null
              ? new Decimal(extremes.highestIndexPrice).toFixed(4)
              : null,
          deepestIndexPrice:
            extremes.deepestIndexPrice != null
              ? new Decimal(extremes.deepestIndexPrice).toFixed(4)
              : null,
          timeHighestReached: extremes.timeHighestReached,
          timeDeepestReached: extremes.timeDeepestReached,
          pnlPerLot: new Decimal(pnl.pnlPerLot).toFixed(4),
          lots: sizing.affordableLots,
          lotSize,
          totalQuantity: pnl.totalQuantity,
          amountInvested: new Decimal(pnl.amountInvested).toFixed(4),
          grossPnl: new Decimal(pnl.grossPnl).toFixed(4),
          totalBrokerage: new Decimal(pnl.charges.totalBrokerage).toFixed(4),
          totalStatutoryCharges: new Decimal(pnl.charges.totalStatutoryCharges).toFixed(4),
          totalCharges: new Decimal(pnl.charges.totalCharges).toFixed(4),
          netPnl: new Decimal(pnl.netPnl).toFixed(4),
          returnPct: new Decimal(pnl.returnPct).toFixed(4),
          capitalAfterTrade: baseEquity.plus(dayPnl).toFixed(4),
          executionSource: 'HISTORICAL_REPORT',
        },
      });
    }
    equity = baseEquity.plus(dayPnl);
  }

  const candleBatch: Array<{
    index: 'NIFTY' | 'SENSEX';
    exchange: string;
    token: string;
    tradingDate: string;
    minuteIndex: number;
    timeIst: string;
    timestampUtc: Date;
    open: string;
    high: string;
    low: string;
    close: string;
    source: string;
  }> = [];

  for (const [key, day] of Object.entries(parsed.indexCandles)) {
    const [ix, dateStr] = key.split('|') as ['NIFTY' | 'SENSEX', string];
    const exchange = ix === 'NIFTY' ? 'NSE' : 'BSE';
    const token = ix === 'NIFTY' ? '26000' : '1';
    for (let i = 0; i < day.o.length; i++) {
      if (day.o[i] == null || day.h[i] == null || day.l[i] == null || day.c[i] == null) continue;
      const timeIst = minuteIndexToIst(i);
      candleBatch.push({
        index: ix,
        exchange,
        token,
        tradingDate: dateStr,
        minuteIndex: i,
        timeIst,
        timestampUtc: istDateTimeToUtc(dateStr, timeIst),
        open: new Decimal(day.o[i]!).toFixed(4),
        high: new Decimal(day.h[i]!).toFixed(4),
        low: new Decimal(day.l[i]!).toFixed(4),
        close: new Decimal(day.c[i]!).toFixed(4),
        source: day.src || 'fyers',
      });
    }
  }

  console.log(`Inserting ${candleBatch.length} 1-minute candles into PostgreSQL...`);
  const chunkSize = 5000;
  for (let i = 0; i < candleBatch.length; i += chunkSize) {
    await prisma.candle.createMany({
      data: candleBatch.slice(i, i + chunkSize),
      skipDuplicates: true,
    });
  }

  console.log('PostgreSQL seed complete.');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
