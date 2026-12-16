import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import {
  computeNext0600IstUtc,
  fernetDecrypt,
  fernetEncrypt,
  generateFernetKey,
  resolveTotp,
  sha256Hex,
} from '../src/modules/broker/fernet.crypto';
import { GlobalOrderRateLimiter } from '../src/modules/broker/order-rate-limiter';
import { buildFreezeSlices } from '../src/modules/broker/freeze-slicer';
import {
  parseExpiryToIso,
  parseStrikeFromDname,
  ZebuMyntClient,
} from '../src/modules/broker/zebu-mynt.client';
import {
  computeBudgetSafeBuyLimitPrice,
  computeMarketableSellLimitPrice,
  computeSlLmtPrices,
  ZebuLiveExecutionEngine,
} from '../src/modules/execution/zebu-execution.engine';
import { RealtimeCandleService } from '../src/modules/market-data/realtime-candle.service';
import { SPOT_TOKENS } from '../src/modules/broker/noren-wstp.client';

describe('Zebu MYNT Production Upgrade — QuickAuth, Crypto, BFO, Rate Limiter, SL-LMT, Safe Exit', () => {
  it('1. QuickAuth sends raw UTF-8 jData (NOT URL-encoded) and computes appkey=sha256(uid|apiSecret)', async () => {
    let capturedBody = '';
    const client = new ZebuMyntClient({
      transport: async ({ body }) => {
        capturedBody = body;
        return {
          status: 200,
          text: JSON.stringify({ stat: 'Ok', uid: 'FA12345', actid: 'FA12345', susertoken: 'tok_abc' }),
        };
      },
    });

    const session = await client.quickAuth({
      clientId: ' FA12345 ',
      password: 'MyPassword!1',
      totpOrSecret: '654321',
      vendorCode: 'FA12345_U',
      apiSecret: 'secret_xyz',
    });

    expect(session.susertoken).toBe('tok_abc');
    expect(capturedBody.startsWith('jData={')).toBe(true);
    expect(capturedBody).not.toContain('%7B'); // Must NOT URL-encode JSON

    const payload = JSON.parse(capturedBody.slice('jData='.length));
    expect(payload.apkversion).toBe('1.0.0');
    expect(payload.uid).toBe('FA12345');
    expect(payload.vc).toBe('FA12345_U');
    expect(payload.pwd).toBe(sha256Hex('MyPassword!1'));
    expect(payload.factor2).toBe('654321');
    expect(payload.appkey).toBe(sha256Hex('FA12345|secret_xyz'));
    expect(payload.appkey).not.toBe(sha256Hex('FA12345_U|secret_xyz'));
    expect(payload.imei).toBe('abc1234');
    expect(payload.source).toBe('API');
  });

  it('2. HTTP >= 400 parses NorenOMS JSON emsg BEFORE throwing', async () => {
    const client = new ZebuMyntClient({
      transport: async () => ({
        status: 400,
        text: JSON.stringify({ stat: 'Not_Ok', emsg: 'Invalid Input : Wrong Password' }),
      }),
    });

    await expect(
      client.quickAuth({
        clientId: 'FA1',
        password: 'bad',
        totpOrSecret: '123456',
        vendorCode: 'FA1_U',
        apiSecret: 'sec',
      })
    ).rejects.toThrow('Invalid Input : Wrong Password');
  });

  it('3. Empty OrderBook / TradeBook / PositionBook "no data" returns [] cleanly', async () => {
    const client = new ZebuMyntClient({
      transport: async () => ({
        status: 200,
        text: JSON.stringify({ stat: 'Not_Ok', emsg: 'Error Occurred : 5 "no data"' }),
      }),
    });
    client.setSession({ uid: 'FA1', actid: 'FA1', susertoken: 'tok' });

    expect(await client.getOrderBook()).toEqual([]);
    expect(await client.getTradeBook()).toEqual([]);
    expect(await client.getPositionBook()).toEqual([]);
  });

  it('4. Fernet encryption roundtrip, Base32 TOTP, and next 06:00:00 AM IST UTC expiry', () => {
    const key = generateFernetKey();
    const secret = JSON.stringify({ uid: 'FA1', actid: 'FA1', susertoken: 's_123' });
    const token = fernetEncrypt(secret, key);
    expect(fernetDecrypt(token, key)).toBe(secret);
    expect(() => fernetDecrypt(token, generateFernetKey())).toThrow();

    // Base32 RFC 6238 TOTP returns 6 digits
    const otp = resolveTotp('JBSWY3DPEHPK3PXP', 1_700_000_000_000);
    expect(otp).toMatch(/^\d{6}$/);

    // 05:30 IST -> expires same day 06:00 IST (00:30 UTC)
    const expBefore6 = computeNext0600IstUtc(new Date('2026-12-16T00:00:00Z')); // 05:30 IST
    expect(expBefore6.toISOString()).toBe('2026-12-16T00:30:00.000Z');

    // 09:15 IST -> expires next day 06:00 IST (00:30 UTC next day)
    const expAfter6 = computeNext0600IstUtc(new Date('2026-12-16T03:45:00Z')); // 09:15 IST
    expect(expAfter6.toISOString()).toBe('2026-12-17T00:30:00.000Z');
  });

  it('5. Exact BFO SENSEX resolution prevents SENSEX50 collision & sorts DD-MMM-YYYY expiries chronologically', async () => {
    expect(parseExpiryToIso('17-DEC-2026')).toBe('2026-12-17');
    expect(parseExpiryToIso('2026-12-24')).toBe('2026-12-24');
    expect(parseStrikeFromDname('SENSEX 17 DEC 84500 CE')).toBe(84500);

    const client = new ZebuMyntClient({
      transport: async ({ url }) => {
        if (url.endsWith('/SearchScrip')) {
          return {
            status: 200,
            text: JSON.stringify({
              stat: 'Ok',
              values: [
                // SENSEX50 must be ignored!
                {
                  symname: 'SX50OPT',
                  tsym: 'SENSEX5026D1784500CE',
                  dname: 'SENSEX50 17 DEC 84500 CE',
                  token: '99999',
                  optt: 'CE',
                  exd: '17-DEC-2026',
                  ls: '75',
                },
                // Today's expiry (2026-12-17) must be skipped on expiry day!
                {
                  symname: 'BSXOPT',
                  tsym: 'SENSEX26D1784500CE',
                  dname: 'SENSEX 17 DEC 84500 CE',
                  token: '11111',
                  optt: 'CE',
                  exd: '17-DEC-2026',
                  ls: '20',
                },
                // Next week's expiry (24-DEC-2026) listed AFTER Jan 2027 to verify chronological sort
                {
                  symname: 'BSXOPT',
                  tsym: 'SENSEX27JAN84500CE',
                  dname: 'SENSEX 07 JAN 84500 CE',
                  token: '33333',
                  optt: 'CE',
                  exd: '07-JAN-2027',
                  ls: '20',
                },
                {
                  symname: 'BSXOPT',
                  tsym: 'SENSEX26D2484500CE',
                  dname: 'SENSEX 24 DEC 84500 CE',
                  token: '22222',
                  optt: 'CE',
                  exd: '24-DEC-2026',
                  ls: '20',
                },
              ],
            }),
          };
        }
        return {
          status: 200,
          text: JSON.stringify({ stat: 'Ok', ls: '20', frzqty: '1000', ti: '0.05' }),
        };
      },
    });
    client.setSession({ uid: 'FA1', actid: 'FA1', susertoken: 'tok' });

    const contract = await client.resolveOptionContract({
      index: 'SENSEX',
      strike: 84500,
      optionType: 'CE',
      tradingDate: '2026-12-17',
    });

    expect(contract).not.toBeNull();
    expect(contract!.tsym).toBe('SENSEX26D2484500CE');
    expect(contract!.expiryDate).toBe('2026-12-24');
    expect(contract!.lotSize).toBe(20);
    expect(contract!.freezeQty).toBe(1000);
  });

  it('6. Decimal-safe /Limits margin: cash + payin + brkcollamt - marginused', async () => {
    const client = new ZebuMyntClient({
      transport: async () => ({
        status: 200,
        text: JSON.stringify({
          stat: 'Ok',
          cash: '500000.25',
          payin: '100000.50',
          brkcollamt: '250000.00',
          marginused: '50000.75',
        }),
      }),
    });
    client.setSession({ uid: 'FA1', actid: 'FA1', susertoken: 'tok' });

    const limits = await client.getLimits();
    expect(limits.availableMargin.toFixed(2)).toBe('800000.00');
  });

  it('7. Global order rate limiter enforces >= 115ms spacing', async () => {
    const limiter = new GlobalOrderRateLimiter({ minSpacingMs: 115, maxPerWindow: 8, windowMs: 1000 });
    const times: number[] = [];
    await Promise.all([
      limiter.schedule(async () => times.push(Date.now())),
      limiter.schedule(async () => times.push(Date.now())),
      limiter.schedule(async () => times.push(Date.now())),
    ]);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(105);
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(105);
  });

  it('8. Freeze slicing splits BFO SENSEX (>1000) and NFO NIFTY (>1800) into valid lotSize slices', () => {
    const sensexSlices = buildFreezeSlices({
      index: 'SENSEX',
      totalQuantity: 2300,
      lotSize: 20,
      freezeQty: 1000,
      baseIdempotencyKey: 'ENT:SX',
    });
    expect(sensexSlices.map((s) => s.quantity)).toEqual([1000, 1000, 300]);
    expect(new Set(sensexSlices.map((s) => s.idempotencyKey)).size).toBe(3);

    const niftySlices = buildFreezeSlices({
      index: 'NIFTY',
      totalQuantity: 2600,
      lotSize: 65,
      freezeQty: 1800,
      baseIdempotencyKey: 'ENT:NF',
    });
    // floor(1800 / 65) * 65 = 27 * 65 = 1755
    expect(niftySlices.map((s) => s.quantity)).toEqual([1755, 845]);
  });

  it('9-10. SL-LMT inner ₹5 offset, upward ratchet, budget-safe BUY limit & marketable SELL limit', () => {
    const initial = computeSlLmtPrices({ exactSl: 140.03, tickSize: 0.05 });
    expect(initial.trgprc.toFixed(2)).toBe('140.05');
    expect(initial.prc.toFixed(2)).toBe('135.05');

    const ratchet = computeSlLmtPrices({ exactSl: 200.0, tickSize: 0.05, isUpwardRatchet: true });
    expect(ratchet.prc.toFixed(2)).toBe('200.00');
    expect(ratchet.trgprc.toFixed(2)).toBe('205.00');

    const sellLmt = computeMarketableSellLimitPrice(100, 0.05);
    expect(sellLmt.toFixed(2)).toBe('85.00');

    const buyLmt = computeBudgetSafeBuyLimitPrice({
      refreshedLtp: 200,
      bufferPct: 5, // 210 buffered
      allocationBudget: 200_000,
      quantity: 975, // 15 lots * 65 -> max unit price ~204.70
      lots: 15,
      lotSize: 65,
      index: 'NIFTY',
      tickSize: 0.05,
    });
    expect(buyLmt.toNumber()).toBeLessThanOrEqual(205);
    expect(buyLmt.mul(975).toNumber()).toBeLessThan(200_000);
  });

  it('11. Real-time candle builder ignores off-hours, captures official 09:15 open, emits candle_close BEFORE new tick', () => {
    const svc = new RealtimeCandleService();
    const events: string[] = [];
    svc.on('candle_close', () => events.push('candle_close'));
    svc.on('tick', () => events.push('tick'));

    // Off-hours 08:30 IST -> must NOT create a candle or set openingReference
    svc.onSpotTick(
      { exchange: 'NSE', token: '26000', key: SPOT_TOKENS.NIFTY, ltp: new Decimal(25800), timestampMs: Date.now(), raw: {} },
      new Date('2026-12-16T08:30:00+05:30')
    );
    expect(svc.getTodayCandles('NIFTY').length).toBe(0);
    expect(svc.getOfficial0915Open('NIFTY', '2026-12-16')).toBeNull();

    // Official 09:15 IST tick -> sets openingReference
    svc.onSpotTick(
      { exchange: 'NSE', token: '26000', key: SPOT_TOKENS.NIFTY, ltp: new Decimal(25950), timestampMs: Date.now(), raw: {} },
      new Date('2026-12-16T09:15:05+05:30')
    );
    expect(svc.getOfficial0915Open('NIFTY', '2026-12-16')?.toNumber()).toBe(25950);

    // Rollover to 09:16 IST -> candle_close MUST fire BEFORE tick
    events.length = 0;
    svc.onSpotTick(
      { exchange: 'NSE', token: '26000', key: SPOT_TOKENS.NIFTY, ltp: new Decimal(25975), timestampMs: Date.now(), raw: {} },
      new Date('2026-12-16T09:16:01+05:30')
    );
    expect(events[0]).toBe('candle_close');
    expect(events[1]).toBe('tick');
  });

  it('12. Shared isExitInProgress lock skips reconciliation mid-exit', async () => {
    const engine = new ZebuLiveExecutionEngine();
    engine.setExitInProgressForTest(true);
    const res = await engine.reconcileScopedPositions();
    expect(res.skipped).toBe(true);
    engine.setExitInProgressForTest(false);
  });
});
