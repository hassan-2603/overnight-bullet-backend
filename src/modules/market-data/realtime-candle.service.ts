import EventEmitter from 'events';
import Decimal from 'decimal.js';
import { IndexSymbol } from '../../shared/types';
import { prisma } from '../../database/prisma';
import { getIstParts, istDateTimeToUtc, minuteIndexToIst } from '../../common/time';
import { NorenTickEvent, SPOT_TOKENS } from '../broker/noren-wstp.client';
import { ZebuMyntClient, zebuMyntClient } from '../broker/zebu-mynt.client';

export interface LiveCandleBar {
  index: IndexSymbol;
  exchange: 'NSE' | 'BSE';
  token: string;
  tradingDate: string;
  minuteIndex: number; // 0 = 09:15 .. 374 = 15:29
  timeIst: string;
  timeSec: number; // Unix seconds (for lightweight-charts)
  open: Decimal;
  high: Decimal;
  low: Decimal;
  close: Decimal;
}

const MARKET_OPEN_MIN = 9 * 60 + 15;  // 555 (09:15 IST)
const MARKET_CLOSE_MIN = 15 * 60 + 30; // 930 (15:30 IST exclusive -> last 1m bar is 15:29)

/**
 * Real-time 1-minute candle aggregator for NIFTY (NSE|26000) & SENSEX (BSE|1):
 * - Builds 1-minute candles ONLY during official Indian market hours (09:15–15:30 IST).
 * - On minute rollover, emits `candle_close` BEFORE emitting the new minute's `tick`.
 * - `flushCompletedCandleIfMinuteRolled()` is called every 1s by the server clock.
 * - Captures official `openingReference` ONLY from the exact 09:15 candle (minuteIndex === 0).
 * - Auto-backfills today's candles from Zebu `/TPSeries` on startup and on every `NorenWSTP` reconnect.
 */
export class RealtimeCandleService extends EventEmitter {
  private readonly activeBars = new Map<IndexSymbol, LiveCandleBar>();
  private readonly openingReferences = new Map<string, Decimal>(); // key: "INDEX|YYYY-MM-DD"
  private readonly latestSpotLtp = new Map<IndexSymbol, Decimal>();
  private readonly todayCandlesCache = new Map<IndexSymbol, LiveCandleBar[]>();
  private readonly rest: ZebuMyntClient;

  constructor(rest: ZebuMyntClient = zebuMyntClient) {
    super();
    this.rest = rest;
  }

  public getLatestSpotLtp(index: IndexSymbol): Decimal | null {
    return this.latestSpotLtp.get(index) ?? null;
  }

  public getOfficial0915Open(index: IndexSymbol, tradingDate: string): Decimal | null {
    return this.openingReferences.get(`${index}|${tradingDate}`) ?? null;
  }

  public getTodayCandles(index: IndexSymbol): LiveCandleBar[] {
    const list = [...(this.todayCandlesCache.get(index) || [])];
    const active = this.activeBars.get(index);
    if (active && (!list.length || list[list.length - 1].minuteIndex !== active.minuteIndex)) {
      list.push(active);
    }
    return list;
  }

  public resolveIndexFromTokenKey(key: string): IndexSymbol | null {
    if (key === SPOT_TOKENS.NIFTY) return 'NIFTY';
    if (key === SPOT_TOKENS.SENSEX) return 'SENSEX';
    return null;
  }

  /**
   * Processes an incoming spot tick.
   * Strictly ignores off-hours ticks for candle building (< 09:15 or >= 15:30 IST).
   */
  public onSpotTick(tick: NorenTickEvent, now: Date = new Date()): void {
    const index = this.resolveIndexFromTokenKey(tick.key);
    if (!index) return;

    this.latestSpotLtp.set(index, tick.ltp);

    const ist = getIstParts(now);
    const curMin = ist.hours * 60 + ist.minutes;

    // Never pollute PostgreSQL or candles with off-hours ticks
    if (curMin < MARKET_OPEN_MIN || curMin >= MARKET_CLOSE_MIN) {
      this.emit('tick', { index, key: tick.key, ltp: tick.ltp.toNumber(), timeIst: ist.timeStr });
      return;
    }

    const minuteIndex = curMin - MARKET_OPEN_MIN;
    const exchange: 'NSE' | 'BSE' = index === 'NIFTY' ? 'NSE' : 'BSE';
    const token = index === 'NIFTY' ? '26000' : '1';
    const existing = this.activeBars.get(index);

    // Minute rollover: MUST close & emit candle_close BEFORE emitting new minute's tick
    if (existing && (existing.tradingDate !== ist.dateStr || existing.minuteIndex < minuteIndex)) {
      this.closeAndPersistBar(existing);
      this.activeBars.delete(index);
    }

    const cur = this.activeBars.get(index);
    if (!cur) {
      const timeIst = minuteIndexToIst(minuteIndex);
      const timeSec = Math.floor(istDateTimeToUtc(ist.dateStr, `${timeIst}:00`).getTime() / 1000);
      const bar: LiveCandleBar = {
        index,
        exchange,
        token,
        tradingDate: ist.dateStr,
        minuteIndex,
        timeIst,
        timeSec,
        open: tick.ltp,
        high: tick.ltp,
        low: tick.ltp,
        close: tick.ltp,
      };
      this.activeBars.set(index, bar);

      // Capture official 09:15 AM IST opening reference ONLY from exact 09:15 candle
      if (minuteIndex === 0 && !this.openingReferences.has(`${index}|${ist.dateStr}`)) {
        this.openingReferences.set(`${index}|${ist.dateStr}`, tick.ltp);
        void this.persistOpeningReference(index, ist.dateStr, tick.ltp);
      }

      this.emit('tick', { index, key: tick.key, ltp: tick.ltp.toNumber(), timeIst: ist.timeStr });
      this.emit('candle_update', this.serializeBar(bar));
      return;
    }

    if (tick.ltp.gt(cur.high)) cur.high = tick.ltp;
    if (tick.ltp.lt(cur.low)) cur.low = tick.ltp;
    cur.close = tick.ltp;

    this.emit('tick', { index, key: tick.key, ltp: tick.ltp.toNumber(), timeIst: ist.timeStr });
    this.emit('candle_update', this.serializeBar(cur));
  }

  /**
   * Called every 1 second by the server clock so completed candles close promptly at :00
   * even if the next minute's first tick is delayed.
   */
  public flushCompletedCandleIfMinuteRolled(now: Date = new Date()): void {
    const ist = getIstParts(now);
    const curMin = ist.hours * 60 + ist.minutes;

    for (const [index, bar] of this.activeBars.entries()) {
      const barMin = MARKET_OPEN_MIN + bar.minuteIndex;
      if (bar.tradingDate !== ist.dateStr || curMin > barMin) {
        this.closeAndPersistBar(bar);
        this.activeBars.delete(index);
      }
    }
  }

  private closeAndPersistBar(bar: LiveCandleBar): void {
    const list = this.todayCandlesCache.get(bar.index) || [];
    const idx = list.findIndex((b) => b.minuteIndex === bar.minuteIndex && b.tradingDate === bar.tradingDate);
    if (idx >= 0) list[idx] = bar;
    else list.push(bar);
    this.todayCandlesCache.set(bar.index, list);

    this.emit('candle_close', this.serializeBar(bar));

    // Persist asynchronously to PostgreSQL (never blocking tick hot path)
    void prisma.candle
      .upsert({
        where: {
          index_tradingDate_minuteIndex: {
            index: bar.index,
            tradingDate: bar.tradingDate,
            minuteIndex: bar.minuteIndex,
          },
        },
        update: {
          open: bar.open.toFixed(4),
          high: bar.high.toFixed(4),
          low: bar.low.toFixed(4),
          close: bar.close.toFixed(4),
        },
        create: {
          index: bar.index,
          exchange: bar.exchange,
          token: bar.token,
          tradingDate: bar.tradingDate,
          minuteIndex: bar.minuteIndex,
          timeIst: bar.timeIst,
          timestampUtc: new Date(bar.timeSec * 1000),
          open: bar.open.toFixed(4),
          high: bar.high.toFixed(4),
          low: bar.low.toFixed(4),
          close: bar.close.toFixed(4),
          source: 'noren_wstp',
        },
      })
      .catch(() => {});
  }

  private async persistOpeningReference(
    index: IndexSymbol,
    tradingDate: string,
    open0915: Decimal
  ): Promise<void> {
    try {
      await prisma.tradingSession.upsert({
        where: { tradingDate_index: { tradingDate, index } },
        update: { openingReference: open0915.toFixed(4) },
        create: {
          tradingDate,
          index,
          openingReference: open0915.toFixed(4),
        },
      });
    } catch {
      // Ignore if DB unavailable during isolated unit test
    }
  }

  /**
   * Auto-backfills today's 1-minute candles from Zebu `/TPSeries` for both NIFTY & SENSEX
   * on startup AND on every `NorenWSTP` reconnect (`ck: OK`) for zero-gap charts
   * and official 09:15 AM IST opening reference recovery on late login.
   */
  public async backfillTodayFromTpSeries(now: Date = new Date()): Promise<void> {
    if (!this.rest.isAuthenticated()) return;
    const ist = getIstParts(now);
    const fromSec = Math.floor(istDateTimeToUtc(ist.dateStr, '09:15:00').getTime() / 1000);
    const toSec = Math.floor(now.getTime() / 1000);
    if (toSec < fromSec) return;

    for (const index of ['NIFTY', 'SENSEX'] as IndexSymbol[]) {
      const exchange: 'NSE' | 'BSE' = index === 'NIFTY' ? 'NSE' : 'BSE';
      const token = index === 'NIFTY' ? '26000' : '1';
      try {
        const rows = await this.rest.getTpSeries({
          exch: exchange,
          token,
          fromUtcSec: fromSec,
          toUtcSec: toSec,
        });
        const bars: LiveCandleBar[] = rows
          .filter((r) => r.tradingDate === ist.dateStr)
          .map((r) => ({
            index,
            exchange,
            token,
            tradingDate: r.tradingDate,
            minuteIndex: r.minuteIndex,
            timeIst: r.timeIst,
            timeSec: Math.floor(r.timestampUtc.getTime() / 1000),
            open: r.open,
            high: r.high,
            low: r.low,
            close: r.close,
          }));

        if (bars.length > 0) {
          this.todayCandlesCache.set(index, bars);
          const c0915 = bars.find((b) => b.minuteIndex === 0);
          if (c0915) {
            this.openingReferences.set(`${index}|${ist.dateStr}`, c0915.open);
            await this.persistOpeningReference(index, ist.dateStr, c0915.open);
          }
          // Persist backfilled candles to PostgreSQL
          await prisma.candle.createMany({
            data: bars.map((b) => ({
              index: b.index,
              exchange: b.exchange,
              token: b.token,
              tradingDate: b.tradingDate,
              minuteIndex: b.minuteIndex,
              timeIst: b.timeIst,
              timestampUtc: new Date(b.timeSec * 1000),
              open: b.open.toFixed(4),
              high: b.high.toFixed(4),
              low: b.low.toFixed(4),
              close: b.close.toFixed(4),
              source: 'zebu_tpseries',
            })),
            skipDuplicates: true,
          });
        }
      } catch {
        // Non-fatal; live ticks continue
      }
    }
  }

  private serializeBar(bar: LiveCandleBar) {
    return {
      index: bar.index,
      exchange: bar.exchange,
      token: bar.token,
      tradingDate: bar.tradingDate,
      minuteIndex: bar.minuteIndex,
      timeIst: bar.timeIst,
      time: bar.timeSec,
      open: bar.open.toNumber(),
      high: bar.high.toNumber(),
      low: bar.low.toNumber(),
      close: bar.close.toNumber(),
    };
  }
}

export const realtimeCandleService = new RealtimeCandleService();
