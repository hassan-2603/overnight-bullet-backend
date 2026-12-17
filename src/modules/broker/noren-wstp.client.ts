import EventEmitter from 'events';
import WebSocket from 'ws';
import Decimal from 'decimal.js';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { env } from '../../config/env';
import { ZebuSession } from './zebu-mynt.client';

export interface NorenTickEvent {
  exchange: string;
  token: string;
  key: string; // EXCH|TOKEN
  ltp: Decimal;
  timestampMs: number;
  raw: Record<string, unknown>;
}

export interface NorenOrderUpdateEvent {
  norenordno: string;
  exch: string;
  tsym: string;
  trantype: 'B' | 'S';
  status: string;
  fillshares: number;
  avgprc: Decimal | null;
  rejreason?: string;
  raw: Record<string, unknown>;
}

export const SPOT_TOKENS = {
  NIFTY: 'NSE|26000',
  SENSEX: 'BSE|1',
} as const;

/**
 * Zebu MYNT NorenWSTP WebSocket Client:
 * - Handshake: {"t":"c","uid","actid","susertoken","source":"API"} -> waits explicitly for {"t":"ck","s":"OK"}
 * - Order updates: {"t":"o","actid"} -> emits "orderUpdate" on t="om"
 * - Market tokens: chunks of max 50, 50ms spacing: {"t":"t","k":"EXCH|TOKEN#..."}
 * - Keepalive: ping every 20s (10s pong timeout), {"t":"h"} every 15s inactivity
 * - Reconnect: exponential backoff 1s -> 30s
 */
export class NorenWstpClient extends EventEmitter {
  private readonly wsUrl: string;
  private readonly proxyUrl: string;
  private ws: WebSocket | null = null;
  private session: ZebuSession | null = null;
  private wsConnected = false;
  private intentionallyClosed = false;
  private subscribedTokens = new Set<string>([SPOT_TOKENS.NIFTY, SPOT_TOKENS.SENSEX]);
  private lastActivityMs = 0;
  private backoffMs = 1000;
  private pingTimer: NodeJS.Timeout | null = null;
  private pongTimeout: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor(options?: { wsUrl?: string; proxyUrl?: string }) {
    super();
    this.wsUrl = options?.wsUrl || env.ZEBU_WS_URL;
    this.proxyUrl = options?.proxyUrl ?? env.ZEBU_PROXY_URL;
  }

  public isConnected(): boolean {
    return this.wsConnected;
  }

  public connect(session: ZebuSession): void {
    this.session = session;
    this.intentionallyClosed = false;
    this.clearTimers();
    this.openSocket();
  }

  public disconnect(): void {
    this.intentionallyClosed = true;
    this.wsConnected = false;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore close error
      }
      this.ws = null;
    }
    this.emit('disconnected', { reason: 'manual' });
  }

  public async subscribeTokens(keys: string[]): Promise<void> {
    const fresh: string[] = [];
    for (const k of keys) {
      const norm = k.trim().toUpperCase();
      if (!norm) continue;
      this.subscribedTokens.add(norm);
      fresh.push(norm);
    }
    if (!this.wsConnected || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    await this.sendTokenChunks(fresh);
  }

  private async sendTokenChunks(keys: string[]): Promise<void> {
    if (!keys.length) return;
    const chunkSize = 50;
    for (let i = 0; i < keys.length; i += chunkSize) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const chunk = keys.slice(i, i + chunkSize).join('#');
      this.ws.send(JSON.stringify({ t: 't', k: chunk }));
      this.lastActivityMs = Date.now();
      if (i + chunkSize < keys.length) {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }

  private openSocket(): void {
    if (!this.session) return;
    const agent = this.proxyUrl ? new HttpsProxyAgent(this.proxyUrl) : undefined;
    const ws = new WebSocket(this.wsUrl, { agent });
    this.ws = ws;
    this.wsConnected = false;

    ws.on('open', () => {
      this.lastActivityMs = Date.now();
      // Send exact NorenWSTP handshake; do NOT set wsConnected until {"t":"ck","s":"OK"}
      ws.send(
        JSON.stringify({
          t: 'c',
          uid: this.session!.uid,
          actid: this.session!.actid,
          susertoken: this.session!.susertoken,
          source: 'API',
        })
      );
    });

    ws.on('pong', () => {
      this.lastActivityMs = Date.now();
      if (this.pongTimeout) {
        clearTimeout(this.pongTimeout);
        this.pongTimeout = null;
      }
    });

    ws.on('message', (data) => {
      this.lastActivityMs = Date.now();
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }

      const t = String(msg.t || '');
      if (t === 'ck') {
        if (String(msg.s || '').toUpperCase() === 'OK') {
          this.wsConnected = true;
          this.backoffMs = 1000;
          this.startKeepalive();
          // Subscribe live order updates
          ws.send(JSON.stringify({ t: 'o', actid: this.session!.actid }));
          // Subscribe all tracked tokens in 50-token chunks
          void this.sendTokenChunks([...this.subscribedTokens]);
          this.emit('authenticated', { uid: this.session!.uid });
        } else {
          this.emit('wsError', new Error(`NorenWSTP handshake rejected: ${JSON.stringify(msg)}`));
          ws.close();
        }
        return;
      }

      if (t === 'tk' || t === 'tf') {
        const lpRaw = msg.lp;
        if (lpRaw !== undefined && lpRaw !== null && String(lpRaw) !== '') {
          const exch = String(msg.e || '').toUpperCase();
          const token = String(msg.tk || '');
          const tick: NorenTickEvent = {
            exchange: exch,
            token,
            key: `${exch}|${token}`,
            ltp: new Decimal(String(lpRaw)),
            timestampMs: Date.now(),
            raw: msg,
          };
          this.emit('tick', tick);
        }
        return;
      }

      if (t === 'om') {
        const orderEvent: NorenOrderUpdateEvent = {
          norenordno: String(msg.norenordno || ''),
          exch: String(msg.exch || '').toUpperCase(),
          tsym: String(msg.tsym || ''),
          trantype: String(msg.trantype || 'B').toUpperCase() === 'S' ? 'S' : 'B',
          status: String(msg.status || '').toUpperCase(),
          fillshares: Number(msg.fillshares || 0),
          avgprc:
            msg.avgprc != null && String(msg.avgprc) !== ''
              ? new Decimal(String(msg.avgprc))
              : null,
          rejreason: msg.rejreason ? String(msg.rejreason) : undefined,
          raw: msg,
        };
        this.emit('orderUpdate', orderEvent);
      }
    });

    ws.on('close', () => {
      const wasConnected = this.wsConnected;
      this.wsConnected = false;
      this.clearKeepaliveTimers();
      if (wasConnected) {
        this.emit('disconnected', { reason: 'closed' });
      }
      if (!this.intentionallyClosed) {
        this.scheduleReconnect();
      }
    });

    ws.on('error', (err) => {
      this.emit('wsError', err);
    });
  }

  private startKeepalive(): void {
    this.clearKeepaliveTimers();

    // Ping every 20s with 10s pong timeout
    this.pingTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      try {
        this.ws.ping();
        this.pongTimeout = setTimeout(() => {
          this.ws?.terminate();
        }, 10_000);
      } catch {
        this.ws?.terminate();
      }
    }, 20_000);

    // Send {"t":"h"} every 15s of inactivity
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - this.lastActivityMs >= 15_000) {
        try {
          this.ws.send(JSON.stringify({ t: 'h' }));
          this.lastActivityMs = Date.now();
        } catch {
          // ignore
        }
      }
    }, 5_000);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.intentionallyClosed) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(30_000, this.backoffMs * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }

  private clearKeepaliveTimers(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pongTimeout) clearTimeout(this.pongTimeout);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.pingTimer = null;
    this.pongTimeout = null;
    this.heartbeatTimer = null;
  }

  private clearTimers(): void {
    this.clearKeepaliveTimers();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }
}

export const norenWstpClient = new NorenWstpClient();
