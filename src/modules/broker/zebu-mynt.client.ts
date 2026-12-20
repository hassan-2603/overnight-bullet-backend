import https from 'https';
import http from 'http';
import { URL } from 'url';
import Decimal from 'decimal.js';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { IndexSymbol, OptionType } from '../../shared/types';
import { env } from '../../config/env';
import { resolveTotp, sha256Hex } from './fernet.crypto';
import { globalOrderRateLimiter } from './order-rate-limiter';
import { d } from '../../database/prisma';
import { getIstParts, istDateTimeToUtc } from '../../common/time';

export interface ZebuSession {
  uid: string;
  actid: string;
  susertoken: string;
}

export interface ZebuQuickAuthInput {
  clientId: string;
  password: string;
  totpOrSecret: string;
  vendorCode: string;
  apiSecret: string;
  imei?: string;
}

export interface ZebuMarginLimits {
  cash: Decimal;
  payin: Decimal;
  brkcollamt: Decimal;
  marginused: Decimal;
  availableMargin: Decimal;
  raw: Record<string, unknown>;
}

export interface ZebuOrderBookEntry {
  norenordno: string;
  exch: string;
  tsym: string;
  token?: string;
  trantype: 'B' | 'S';
  prctyp: string;
  prd: string;
  qty: string;
  fillshares?: string;
  prc?: string;
  trgprc?: string;
  avgprc?: string;
  status: string; // COMPLETE, OPEN, TRIGGER_PENDING, CANCELED, REJECTED
  rejreason?: string;
  remarks?: string;
}

export interface ZebuTradeBookEntry {
  norenordno: string;
  flid?: string;
  exch: string;
  tsym: string;
  trantype: 'B' | 'S';
  flqty: string;
  flprc: string;
  fltm?: string;
}

export interface ZebuPositionBookEntry {
  exch: string;
  tsym: string;
  token: string;
  prd: string;
  netqty: string;
  daybuyqty?: string;
  daysellqty?: string;
  daybuyavgprc?: string;
  daysellavgprc?: string;
  lp?: string;
  urmtom?: string;
  rpnl?: string;
}

export interface ResolvedOptionContract {
  index: IndexSymbol;
  exchange: 'NFO' | 'BFO';
  tsym: string;
  dname: string;
  token: string;
  optionType: OptionType;
  strike: number;
  expiryDate: string; // YYYY-MM-DD
  lotSize: number;
  freezeQty: number;
  tickSize: Decimal;
}

export interface ZebuTpSeriesCandle {
  timeStr: string;     // "DD-MM-YYYY HH:mm:ss"
  tradingDate: string; // "YYYY-MM-DD"
  timeIst: string;     // "HH:mm"
  minuteIndex: number; // 0 = 09:15 .. 374 = 15:29
  timestampUtc: Date;
  open: Decimal;
  high: Decimal;
  low: Decimal;
  close: Decimal;
  volume: Decimal;
}

const MONTH_MAP: Record<string, string> = {
  JAN: '01',
  FEB: '02',
  MAR: '03',
  APR: '04',
  MAY: '05',
  JUN: '06',
  JUL: '07',
  AUG: '08',
  SEP: '09',
  OCT: '10',
  NOV: '11',
  DEC: '12',
};

/**
 * Parses both Zebu DD-MMM-YYYY (e.g. "17-DEC-2026") and ISO YYYY-MM-DD into YYYY-MM-DD.
 */
export function parseExpiryToIso(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const s = raw.trim().toUpperCase();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{1,2})-([A-Z]{3})-(\d{4})$/);
  if (m) {
    const mon = MONTH_MAP[m[2]];
    if (!mon) return null;
    return `${m[3]}-${mon}-${m[1].padStart(2, '0')}`;
  }
  return null;
}

/**
 * Parses strike from Zebu BFO/NFO `dname` (e.g. "SENSEX 17 DEC 84500 CE" or "NIFTY 22 DEC 26000 PE")
 * when `strprc` is omitted by Zebu SearchScrip.
 */
export function parseStrikeFromDname(dname: string | undefined | null): number | null {
  if (!dname) return null;
  const m = dname.trim().match(/(\d+(?:\.\d+)?)\s+(CE|PE)\s*$/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

export function isNoDataError(resp: unknown): boolean {
  if (!resp || typeof resp !== 'object') return false;
  const emsg = String((resp as { emsg?: unknown }).emsg ?? '').toLowerCase();
  return emsg.includes('no data');
}

export type ZebuHttpTransport = (params: {
  url: string;
  body: string;
  proxyUrl?: string;
}) => Promise<{ status: number; text: string }>;

/**
 * Raw UTF-8 HTTP POST transport that NEVER URL-encodes JSON in `jData=...`.
 * Supports optional static-IP proxy via `ZEBU_HTTPS_PROXY` / `HTTPS_PROXY`.
 */
export const defaultZebuHttpTransport: ZebuHttpTransport = ({ url, body, proxyUrl }) => {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === 'https:';
    const payload = Buffer.from(body, 'utf8');
    const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;

    const req = (isHttps ? https : http).request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: 'POST',
        agent,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': payload.length,
        },
        timeout: 15_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Zebu MYNT request timeout (${url})`));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
};

export class ZebuMyntClient {
  private readonly baseUrl: string;
  private readonly proxyUrl: string;
  private readonly transport: ZebuHttpTransport;
  private session: ZebuSession | null = null;
  private onSessionExpired?: (uid: string) => Promise<ZebuSession | null>;

  constructor(options?: {
    baseUrl?: string;
    proxyUrl?: string;
    transport?: ZebuHttpTransport;
  }) {
    this.baseUrl = (options?.baseUrl || env.ZEBU_REST_BASE_URL).replace(/\/+$/, '');
    this.proxyUrl = options?.proxyUrl ?? env.ZEBU_PROXY_URL;
    this.transport = options?.transport ?? defaultZebuHttpTransport;
  }

  public setSessionExpiredHandler(handler: (uid: string) => Promise<ZebuSession | null>): void {
    this.onSessionExpired = handler;
  }

  public setSession(session: ZebuSession | null): void {
    this.session = session;
  }

  public getSession(): ZebuSession | null {
    return this.session;
  }

  public isAuthenticated(): boolean {
    return Boolean(this.session?.susertoken && this.session?.uid);
  }

  /**
   * Executes a raw UTF-8 Zebu MYNT POST call.
   * Always parses resp.json() BEFORE throwing on HTTP >= 400 so NorenOMS `emsg` is surfaced directly.
   */
  private async postRaw<T = Record<string, unknown>>(
    endpoint: string,
    payload: Record<string, unknown>,
    authenticated = true,
    allowRetry = true
  ): Promise<T> {
    const compactJson = JSON.stringify(payload);
    let body = `jData=${compactJson}`;

    if (authenticated) {
      if (!this.session?.susertoken) {
        throw new Error('Zebu MYNT session not authenticated');
      }
      body = `${body}&jKey=${this.session.susertoken}`;
    }

    const url = `${this.baseUrl}/${endpoint.replace(/^\/+/, '')}`;
    const resp = await this.transport({ url, body, proxyUrl: this.proxyUrl || undefined });

    let parsed: unknown = null;
    try {
      parsed = JSON.parse(resp.text);
    } catch {
      parsed = null;
    }

    const emsgLower =
      parsed && typeof parsed === 'object' && 'emsg' in parsed
        ? String((parsed as { emsg?: unknown }).emsg || '').toLowerCase()
        : '';
    const isExpired =
      emsgLower.includes('session expired') || emsgLower.includes('invalid session key');

    if (authenticated && allowRetry && isExpired && this.onSessionExpired && this.session?.uid) {
      const refreshed = await this.onSessionExpired(this.session.uid);
      if (refreshed && refreshed.susertoken !== this.session.susertoken) {
        this.session = refreshed;
        return this.postRaw<T>(endpoint, payload, true, false);
      }
    }

    if (resp.status >= 400) {
      if (parsed && typeof parsed === 'object' && 'emsg' in parsed) {
        const emsg = String((parsed as { emsg?: unknown }).emsg || `HTTP ${resp.status}`);
        throw new Error(`Zebu MYNT (${endpoint}): ${emsg}`);
      }
      throw new Error(`Zebu MYNT (${endpoint}) HTTP ${resp.status}: ${resp.text.slice(0, 200)}`);
    }

    if (parsed === null) {
      throw new Error(`Zebu MYNT (${endpoint}) returned non-JSON response`);
    }

    return parsed as T;
  }

  /**
   * Exact QuickAuth Login (Zero OAuth):
   * - apkversion: "1.0.0"
   * - uid: clientId.trim()
   * - pwd: sha256(password)
   * - factor2: resolveTotp(6-digit OTP or Base32 secret)
   * - vc: vendorCode.trim()
   * - appkey: sha256(uid + "|" + apiSecret)  [ALWAYS uid|apiSecret, NEVER vc|apiSecret]
   * - imei: "abc1234"
   * - source: "API"
   */
  public async quickAuth(input: ZebuQuickAuthInput): Promise<ZebuSession> {
    const uid = input.clientId.trim();
    const vc = input.vendorCode.trim();
    const pwd = sha256Hex(input.password);
    const factor2 = resolveTotp(input.totpOrSecret);
    const appkey = sha256Hex(`${uid}|${input.apiSecret}`);

    const res = await this.postRaw<Record<string, unknown>>(
      'QuickAuth',
      {
        apkversion: '1.0.0',
        uid,
        pwd,
        factor2,
        vc,
        appkey,
        imei: (input.imei || 'abc1234').trim() || 'abc1234',
        source: 'API',
      },
      false
    );

    if (res.stat !== 'Ok' || !res.susertoken) {
      throw new Error(`QuickAuth failed: ${String(res.emsg || 'Unknown error')}`);
    }

    const session: ZebuSession = {
      uid: String(res.uid || uid),
      actid: String(res.actid || uid),
      susertoken: String(res.susertoken),
    };
    this.session = session;
    return session;
  }

  public async logout(): Promise<void> {
    if (!this.session) return;
    try {
      await this.postRaw('Logout', { uid: this.session.uid }, true);
    } finally {
      this.session = null;
    }
  }

  /**
   * Exact Decimal available margin: cash + payin + brkcollamt - marginused
   */
  public async getLimits(): Promise<ZebuMarginLimits> {
    if (!this.session) throw new Error('Zebu MYNT session not authenticated');
    const res = await this.postRaw<Record<string, unknown>>('Limits', {
      uid: this.session.uid,
      actid: this.session.actid,
    });

    if (res.stat && res.stat !== 'Ok') {
      throw new Error(`Limits failed: ${String(res.emsg || 'Unknown error')}`);
    }

    const cash = d(res.cash as string | number | undefined, 0);
    const payin = d(res.payin as string | number | undefined, 0);
    const brkcollamt = d(res.brkcollamt as string | number | undefined, 0);
    const marginused = d(res.marginused as string | number | undefined, 0);
    const availableMargin = cash.plus(payin).plus(brkcollamt).minus(marginused);

    return {
      cash,
      payin,
      brkcollamt,
      marginused,
      availableMargin,
      raw: res,
    };
  }

  public async getOrderBook(): Promise<ZebuOrderBookEntry[]> {
    if (!this.session) throw new Error('Zebu MYNT session not authenticated');
    const res = await this.postRaw<ZebuOrderBookEntry[] | Record<string, unknown>>('OrderBook', {
      uid: this.session.uid,
    });
    if (Array.isArray(res)) return res;
    if (isNoDataError(res)) return [];
    throw new Error(`OrderBook failed: ${String((res as { emsg?: unknown }).emsg || 'Unknown')}`);
  }

  public async getTradeBook(): Promise<ZebuTradeBookEntry[]> {
    if (!this.session) throw new Error('Zebu MYNT session not authenticated');
    const res = await this.postRaw<ZebuTradeBookEntry[] | Record<string, unknown>>('TradeBook', {
      uid: this.session.uid,
      actid: this.session.actid,
    });
    if (Array.isArray(res)) return res;
    if (isNoDataError(res)) return [];
    throw new Error(`TradeBook failed: ${String((res as { emsg?: unknown }).emsg || 'Unknown')}`);
  }

  public async getPositionBook(): Promise<ZebuPositionBookEntry[]> {
    if (!this.session) throw new Error('Zebu MYNT session not authenticated');
    const res = await this.postRaw<ZebuPositionBookEntry[] | Record<string, unknown>>(
      'PositionBook',
      {
        uid: this.session.uid,
        actid: this.session.actid,
      }
    );
    if (Array.isArray(res)) return res;
    if (isNoDataError(res)) return [];
    throw new Error(
      `PositionBook failed: ${String((res as { emsg?: unknown }).emsg || 'Unknown')}`
    );
  }

  public async getQuotes(exch: string, token: string): Promise<{
    lp: Decimal;
    open: Decimal | null;
    high: Decimal | null;
    low: Decimal | null;
    raw: Record<string, unknown>;
  }> {
    if (!this.session) throw new Error('Zebu MYNT session not authenticated');
    const res = await this.postRaw<Record<string, unknown>>('GetQuotes', {
      uid: this.session.uid,
      exch,
      token,
    });
    if (res.stat !== 'Ok') {
      throw new Error(`GetQuotes failed: ${String(res.emsg || 'Unknown')}`);
    }
    return {
      lp: d(res.lp as string | number, 0),
      open: res.o != null ? d(res.o as string | number) : null,
      high: res.h != null ? d(res.h as string | number) : null,
      low: res.l != null ? d(res.l as string | number) : null,
      raw: res,
    };
  }

  public async searchScrip(exch: string, stext: string): Promise<Array<Record<string, unknown>>> {
    if (!this.session) throw new Error('Zebu MYNT session not authenticated');
    const res = await this.postRaw<Record<string, unknown>>('SearchScrip', {
      uid: this.session.uid,
      exch,
      stext,
    });
    if (isNoDataError(res)) return [];
    if (res.stat !== 'Ok') {
      throw new Error(`SearchScrip failed: ${String(res.emsg || 'Unknown')}`);
    }
    return Array.isArray(res.values) ? (res.values as Array<Record<string, unknown>>) : [];
  }

  public async getSecurityInfo(exch: string, token: string): Promise<{
    lotSize: number;
    freezeQty: number;
    tickSize: Decimal;
    raw: Record<string, unknown>;
  }> {
    if (!this.session) throw new Error('Zebu MYNT session not authenticated');
    const res = await this.postRaw<Record<string, unknown>>('GetSecurityInfo', {
      uid: this.session.uid,
      exch,
      token,
    });
    if (res.stat !== 'Ok') {
      throw new Error(`GetSecurityInfo failed: ${String(res.emsg || 'Unknown')}`);
    }
    return {
      lotSize: Number(res.ls || 0),
      freezeQty: Number(res.frzqty || 0),
      tickSize: d((res.ti as string | number | undefined) ?? '0.05', '0.05'),
      raw: res,
    };
  }

  /**
   * Exact BFO SENSEX & NFO NIFTY option contract resolution:
   * - On BFO, Zebu returns `symname: "BSXOPT"` and omits `strprc` -> parses strike from `dname`.
   * - Enforces `dname.startsWith("SENSEX ")` so SENSEX (lot=20) NEVER collides with SENSEX50 (lot=75).
   * - Sorts expiries chronologically by parsing both DD-MMM-YYYY and YYYY-MM-DD, filtering out `< tradingDate`.
   * - Selects nearest upcoming weekly expiry strictly `> tradingDate` (rolls to next week on expiry day).
   * - Never substitutes a missing strike or expiry.
   */
  public async resolveOptionContract(params: {
    index: IndexSymbol;
    strike: number;
    optionType: OptionType;
    tradingDate: string;
  }): Promise<ResolvedOptionContract | null> {
    const exch = params.index === 'SENSEX' ? 'BFO' : 'NFO';
    const searchPrefix = `${params.index} ${params.strike} ${params.optionType}`;
    const values = await this.searchScrip(exch, searchPrefix);

    const candidates: Array<{
      tsym: string;
      dname: string;
      token: string;
      expiryIso: string;
      lotSize: number;
      tickSize: Decimal;
    }> = [];

    for (const item of values) {
      const dname = String(item.dname || '').trim();
      const tsym = String(item.tsym || '').trim();
      const optt = String(item.optt || '').toUpperCase();
      if (optt && optt !== params.optionType) continue;

      // Critical SENSEX vs SENSEX50 guard
      if (params.index === 'SENSEX') {
        if (!dname.toUpperCase().startsWith('SENSEX ')) continue;
      } else {
        if (!dname.toUpperCase().startsWith('NIFTY ')) continue;
      }

      const parsedStrike =
        item.strprc != null && String(item.strprc).trim() !== ''
          ? Number(item.strprc)
          : parseStrikeFromDname(dname);
      if (parsedStrike !== params.strike) continue;

      const expiryIso = parseExpiryToIso(String(item.exd || ''));
      if (!expiryIso) continue;
      // Rule 4: Must be strictly AFTER tradingDate (never expired, never today's expiry)
      if (expiryIso <= params.tradingDate) continue;

      candidates.push({
        tsym,
        dname,
        token: String(item.token || ''),
        expiryIso,
        lotSize: Number(item.ls || (params.index === 'SENSEX' ? 20 : 65)),
        tickSize: d((item.ti as string | number | undefined) ?? '0.05', '0.05'),
      });
    }

    if (candidates.length === 0) return null;

    // Sort chronologically (ISO YYYY-MM-DD sorts identically to Date)
    candidates.sort((a, b) => a.expiryIso.localeCompare(b.expiryIso));
    const chosen = candidates[0];

    let freezeQty = params.index === 'SENSEX' ? 1000 : 1800;
    let lotSize = chosen.lotSize;
    let tickSize = chosen.tickSize;
    try {
      const info = await this.getSecurityInfo(exch, chosen.token);
      if (info.freezeQty > 0) freezeQty = info.freezeQty;
      if (info.lotSize > 0) lotSize = info.lotSize;
      if (info.tickSize.gt(0)) tickSize = info.tickSize;
    } catch {
      // Use safe fallback freezeQty/lotSize if GetSecurityInfo is temporarily unavailable
    }

    return {
      index: params.index,
      exchange: exch,
      tsym: chosen.tsym,
      dname: chosen.dname,
      token: chosen.token,
      optionType: params.optionType,
      strike: params.strike,
      expiryDate: chosen.expiryIso,
      lotSize,
      freezeQty,
      tickSize,
    };
  }

  /**
   * Fetches 1-minute historical candles from Zebu /TPSeries (e.g. NSE|26000 or BSE|1).
   * Filters strictly to official Indian market hours (09:15–15:30 IST).
   */
  public async getTpSeries(params: {
    exch: string;
    token: string;
    fromUtcSec: number;
    toUtcSec: number;
    intervalMinutes?: number;
  }): Promise<ZebuTpSeriesCandle[]> {
    if (!this.session) throw new Error('Zebu MYNT session not authenticated');
    const res = await this.postRaw<Array<Record<string, unknown>> | Record<string, unknown>>(
      'TPSeries',
      {
        uid: this.session.uid,
        exch: params.exch,
        token: params.token,
        st: String(Math.floor(params.fromUtcSec)),
        et: String(Math.floor(params.toUtcSec)),
        intrv: String(params.intervalMinutes ?? 1),
      }
    );

    if (!Array.isArray(res)) {
      if (isNoDataError(res)) return [];
      throw new Error(`TPSeries failed: ${String((res as { emsg?: unknown }).emsg || 'Unknown')}`);
    }

    const candles: ZebuTpSeriesCandle[] = [];
    for (const row of res) {
      if (row.stat !== 'Ok') continue;
      // Zebu TPSeries time format: "DD-MM-YYYY HH:mm:ss"
      const timeStr = String(row.time || '').trim();
      const m = timeStr.match(/^(\d{2})-(\d{2})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/);
      if (!m) continue;
      const tradingDate = `${m[3]}-${m[2]}-${m[1]}`;
      const hh = Number(m[4]);
      const mm = Number(m[5]);
      const totalMin = hh * 60 + mm;
      // Strictly official market hours 09:15 (555) to 15:29 (929)
      if (totalMin < 555 || totalMin > 929) continue;

      const timeIst = `${m[4]}:${m[5]}`;
      candles.push({
        timeStr,
        tradingDate,
        timeIst,
        minuteIndex: totalMin - 555,
        timestampUtc: istDateTimeToUtc(tradingDate, `${timeIst}:00`),
        open: d(row.into as string | number),
        high: d(row.inth as string | number),
        low: d(row.intl as string | number),
        close: d(row.intc as string | number),
        volume: d((row.intv as string | number | undefined) ?? 0, 0),
      });
    }

    candles.sort((a, b) => a.timestampUtc.getTime() - b.timestampUtc.getTime());
    return candles;
  }

  /**
   * Fetches official 09:15 AM IST opening candle via /TPSeries (NEVER login-time LTP).
   */
  public async fetchOfficial0915Open(params: {
    index: IndexSymbol;
    tradingDate?: string;
  }): Promise<Decimal | null> {
    const dateStr = params.tradingDate ?? getIstParts().dateStr;
    const exch = params.index === 'SENSEX' ? 'BSE' : 'NSE';
    const token = params.index === 'SENSEX' ? '1' : '26000';
    const fromSec = Math.floor(istDateTimeToUtc(dateStr, '09:15:00').getTime() / 1000);
    const toSec = Math.floor(istDateTimeToUtc(dateStr, '09:20:00').getTime() / 1000);

    const candles = await this.getTpSeries({ exch, token, fromUtcSec: fromSec, toUtcSec: toSec });
    const c0915 = candles.find((c) => c.tradingDate === dateStr && c.minuteIndex === 0);
    return c0915 ? c0915.open : null;
  }

  /**
   * Rate-limited PlaceOrder with required Zebu MYNT fields:
   * dscqty: "0", ordersource: "API", ret: "DAY", prd: "M" (NRML).
   */
  public async placeOrder(params: {
    exch: string;
    tsym: string;
    qty: number;
    prc: Decimal.Value;
    trgprc?: Decimal.Value;
    trantype: 'B' | 'S';
    prctyp: 'LMT' | 'SL-LMT' | 'MKT';
    remarks?: string;
  }): Promise<{ norenordno: string; raw: Record<string, unknown> }> {
    if (!this.session) throw new Error('Zebu MYNT session not authenticated');
    const payload: Record<string, unknown> = {
      uid: this.session.uid,
      actid: this.session.actid,
      exch: params.exch,
      tsym: params.tsym,
      qty: String(params.qty),
      prc: new Decimal(params.prc).toFixed(2),
      dscqty: '0',
      prd: 'M',
      trantype: params.trantype,
      prctyp: params.prctyp,
      ret: 'DAY',
      ordersource: 'API',
      remarks: params.remarks || '',
    };
    if (params.trgprc !== undefined) {
      payload.trgprc = new Decimal(params.trgprc).toFixed(2);
    }

    const res = await globalOrderRateLimiter.schedule(() =>
      this.postRaw<Record<string, unknown>>('PlaceOrder', payload)
    );
    if (res.stat !== 'Ok' || !res.norenordno) {
      throw new Error(`PlaceOrder failed: ${String(res.emsg || 'Unknown error')}`);
    }
    return { norenordno: String(res.norenordno), raw: res };
  }

  /**
   * Rate-limited ModifyOrder (used for SL-LMT ratchets with ret: "DAY").
   */
  public async modifyOrder(params: {
    norenordno: string;
    exch: string;
    tsym: string;
    qty: number;
    prctyp: 'LMT' | 'SL-LMT';
    prc: Decimal.Value;
    trgprc?: Decimal.Value;
  }): Promise<Record<string, unknown>> {
    if (!this.session) throw new Error('Zebu MYNT session not authenticated');
    const payload: Record<string, unknown> = {
      uid: this.session.uid,
      exch: params.exch,
      norenordno: params.norenordno,
      tsym: params.tsym,
      qty: String(params.qty),
      prctyp: params.prctyp,
      prc: new Decimal(params.prc).toFixed(2),
      ret: 'DAY',
    };
    if (params.trgprc !== undefined) {
      payload.trgprc = new Decimal(params.trgprc).toFixed(2);
    }

    const res = await globalOrderRateLimiter.schedule(() =>
      this.postRaw<Record<string, unknown>>('ModifyOrder', payload)
    );
    if (res.stat !== 'Ok') {
      throw new Error(`ModifyOrder failed: ${String(res.emsg || 'Unknown error')}`);
    }
    return res;
  }

  /**
   * Rate-limited CancelOrder.
   */
  public async cancelOrder(norenordno: string): Promise<Record<string, unknown>> {
    const sess = this.session;
    if (!sess) throw new Error('Zebu MYNT session not authenticated');
    const res = await globalOrderRateLimiter.schedule(() =>
      this.postRaw<Record<string, unknown>>('CancelOrder', {
        uid: sess.uid,
        norenordno,
      })
    );
    if (res.stat !== 'Ok') {
      throw new Error(`CancelOrder failed: ${String(res.emsg || 'Unknown error')}`);
    }
    return res;
  }
}

export const zebuMyntClient = new ZebuMyntClient();
