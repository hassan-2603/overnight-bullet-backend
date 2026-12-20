import Decimal from 'decimal.js';
import { prisma } from '../../database/prisma';
import {
  computeNext0600IstUtc,
  fernetDecrypt,
  fernetEncrypt,
} from './fernet.crypto';
import {
  ZebuMarginLimits,
  ZebuMyntClient,
  ZebuSession,
} from './zebu-mynt.client';
import { store } from '../../database/store';

export const OVERNIGHT_SENSEX_0920_BROKER_NAME = 'zebu_strategy_overnight_sensex_0920';

export interface StrategyBrokerStateDTO {
  strategy: 'OVERNIGHT_SENSEX_0920';
  broker_connected: boolean;
  broker_user_id_masked: string | null;
  expires_at: string | null;
  available_margin: number | null;
  enabled: boolean;
  allocation_pct: number;
  sizing_mode: 'COMPOUNDING' | 'FIXED_PREMIUM';
  starting_capital: number;
  last_error: string | null;
}

export interface StrategyQuickAuthConnectInput {
  user_id: string;
  password: string;
  factor2?: string;
  totp_secret?: string;
  vendor_code: string;
  api_secret: string;
  imei?: string;
}

/**
 * Masks a broker user ID for safe frontend display (e.g. "47000S34" -> "47****34").
 */
export function maskUserId(uid: string): string {
  const clean = uid.trim();
  if (clean.length <= 4) {
    return clean.length <= 2 ? '**' : `${clean[0]}**${clean[clean.length - 1]}`;
  }
  const head = clean.slice(0, 2);
  const tail = clean.slice(-2);
  return `${head}${'*'.repeat(Math.max(2, clean.length - 4))}${tail}`;
}

/**
 * Strictly isolated Zebu MYNT QuickAuth service for Overnight SENSEX 09:20 ONLY.
 * - Uses its own unique `brokerName = 'zebu_strategy_overnight_sensex_0920'` in `broker_accounts`.
 * - Uses its own dedicated `ZebuMyntClient` instance (NEVER shares or falls back to main `zebuMyntClient`).
 * - Auto-expires at 06:00:00 AM IST (UTC).
 * - Never returns secrets or `susertoken` to the frontend.
 */
export class StrategyZebuAuthService {
  private readonly brokerName: string;
  private readonly rest: ZebuMyntClient;

  constructor(
    brokerName: string = OVERNIGHT_SENSEX_0920_BROKER_NAME,
    rest: ZebuMyntClient = new ZebuMyntClient()
  ) {
    this.brokerName = brokerName;
    this.rest = rest;
  }

  public getBrokerName(): string {
    return this.brokerName;
  }

  public getDedicatedClient(): ZebuMyntClient {
    return this.rest;
  }

  public async getLatestRecord() {
    return prisma.brokerAccount.findFirst({
      where: { brokerName: this.brokerName },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    });
  }

  /**
   * Returns the active decrypted ZebuSession for this strategy ONLY.
   * Automatically enforces 06:00:00 AM IST expiry — if expired, marks `isConnected = false`
   * in DB and returns `null` (never falls back to main website session).
   */
  public async getActiveSession(now: Date = new Date()): Promise<ZebuSession | null> {
    const rec = await this.getLatestRecord();
    if (!rec || !rec.isConnected || !rec.encryptedSession || !rec.expiresAt) {
      this.rest.setSession(null);
      return null;
    }

    if (now >= rec.expiresAt) {
      this.rest.setSession(null);
      await prisma.brokerAccount
        .update({
          where: { id: rec.id },
          data: {
            isConnected: false,
            wsConnected: false,
            lastError: 'Session expired at 06:00:00 AM IST boundary',
          },
        })
        .catch(() => {});
      return null;
    }

    try {
      const session = JSON.parse(fernetDecrypt(rec.encryptedSession)) as ZebuSession;
      if (!session?.uid || !session?.susertoken) {
        this.rest.setSession(null);
        return null;
      }
      this.rest.setSession(session);
      return session;
    } catch {
      this.rest.setSession(null);
      return null;
    }
  }

  /**
   * Authenticates directly against Zebu MYNT `/QuickAuth` and persists the Fernet-encrypted
   * session under this strategy's isolated `brokerName`.
   */
  public async connect(input: StrategyQuickAuthConnectInput): Promise<StrategyBrokerStateDTO> {
    const uid = (input.user_id || '').trim();
    const password = input.password || '';
    const vendorCode = (input.vendor_code || '').trim();
    const apiSecret = input.api_secret || '';
    const totpOrSecret = (input.factor2 || input.totp_secret || '').trim();
    const imei = (input.imei || 'abc1234').trim() || 'abc1234';

    if (!uid || !password || !vendorCode || !apiSecret || !totpOrSecret) {
      throw new Error(
        'Missing required Zebu QuickAuth fields: user_id, password, vendor_code, api_secret, and factor2 or totp_secret.'
      );
    }

    const session = await this.rest.quickAuth({
      clientId: uid,
      password,
      vendorCode,
      apiSecret,
      totpOrSecret,
      imei,
    });

    const now = new Date();
    const expiresAt = computeNext0600IstUtc(now);
    const encryptedSession = fernetEncrypt(
      JSON.stringify({
        uid: session.uid,
        actid: session.actid || session.uid,
        susertoken: session.susertoken,
      })
    );
    const encryptedPassword = fernetEncrypt(password);
    const encryptedApiSecret = fernetEncrypt(apiSecret);
    const encryptedTotpSecret =
      input.totp_secret && input.totp_secret.trim()
        ? fernetEncrypt(input.totp_secret.trim())
        : !/^\d{6}$/.test(totpOrSecret)
        ? fernetEncrypt(totpOrSecret)
        : null;

    let limits: ZebuMarginLimits | null = null;
    try {
      limits = await this.rest.getLimits();
    } catch {
      limits = null;
    }

    const existing = await this.getLatestRecord();
    if (existing) {
      await prisma.brokerAccount.update({
        where: { id: existing.id },
        data: {
          clientId: session.uid,
          vendorCode,
          encryptedPassword,
          encryptedApiSecret,
          encryptedTotpSecret,
          encryptedSession,
          isConnected: true,
          wsConnected: false,
          lastLoginAt: now,
          expiresAt,
          lastMarginCash: limits ? limits.cash.toFixed(4) : null,
          lastMarginAvailable: limits ? limits.availableMargin.toFixed(4) : null,
          lastError: null,
        },
      });
    } else {
      await prisma.brokerAccount.create({
        data: {
          brokerName: this.brokerName,
          clientId: session.uid,
          vendorCode,
          encryptedPassword,
          encryptedApiSecret,
          encryptedTotpSecret,
          encryptedSession,
          isConnected: true,
          wsConnected: false,
          lastLoginAt: now,
          expiresAt,
          lastMarginCash: limits ? limits.cash.toFixed(4) : null,
          lastMarginAvailable: limits ? limits.availableMargin.toFixed(4) : null,
          lastError: null,
        },
      });
    }

    await prisma.executionLog
      .create({
        data: {
          level: 'INFO',
          category: 'AUTH',
          action: 'STRATEGY_ZEBU_QUICKAUTH_CONNECTED',
          entityType: 'BrokerAccount',
          entityId: this.brokerName,
          message: `Connected dedicated Zebu MYNT account (${maskUserId(session.uid)}) for Overnight SENSEX 09:20`,
          details: {
            brokerName: this.brokerName,
            maskedUserId: maskUserId(session.uid),
            expiresAtUtc: expiresAt.toISOString(),
            availableMargin: limits ? limits.availableMargin.toFixed(4) : null,
          },
        },
      })
      .catch(() => {});

    return this.getState();
  }

  /**
   * Automatic morning QuickAuth login strictly for Overnight SENSEX 09:20 using its own
   * Fernet-encrypted credentials in PostgreSQL (`zebu_strategy_overnight_sensex_0920`).
   * NEVER reads or falls back to the main website's Zebu account.
   */
  public async autoLoginFromSavedCredentials(trigger: string): Promise<{
    success: boolean;
    message: string;
    availableMargin: number | null;
  }> {
    const rec = await this.getLatestRecord();
    if (!rec) {
      return {
        success: false,
        message: 'No saved dedicated Zebu account for Overnight SENSEX 09:20.',
        availableMargin: null,
      };
    }

    const now = new Date();
    // If already connected & unexpired, refresh /Limits
    const activeSess = await this.getActiveSession(now);
    if (activeSess) {
      try {
        const limits = await this.rest.getLimits();
        await prisma.brokerAccount.update({
          where: { id: rec.id },
          data: {
            lastMarginCash: limits.cash.toFixed(4),
            lastMarginAvailable: limits.availableMargin.toFixed(4),
            lastError: null,
          },
        });
        return {
          success: true,
          message: `Overnight SENSEX 09:20 already connected (${trigger})`,
          availableMargin: limits.availableMargin.toNumber(),
        };
      } catch {
        // Token invalid on Zebu side — proceed to fresh QuickAuth below
      }
    }

    try {
      if (!rec.encryptedTotpSecret) {
        throw new Error('Encrypted Base32 TOTP secret not saved for Overnight SENSEX 09:20.');
      }
      const password = fernetDecrypt(rec.encryptedPassword);
      const apiSecret = fernetDecrypt(rec.encryptedApiSecret);
      const totpSecret = fernetDecrypt(rec.encryptedTotpSecret);

      const session = await this.rest.quickAuth({
        clientId: rec.clientId.trim(),
        password,
        vendorCode: rec.vendorCode.trim(),
        apiSecret,
        totpOrSecret: totpSecret,
        imei: 'abc1234',
      });

      const expiresAt = computeNext0600IstUtc(now);
      const encryptedSession = fernetEncrypt(
        JSON.stringify({
          uid: session.uid,
          actid: session.actid || session.uid,
          susertoken: session.susertoken,
        })
      );

      let limits: ZebuMarginLimits | null = null;
      try {
        limits = await this.rest.getLimits();
      } catch {
        limits = null;
      }

      await prisma.brokerAccount.update({
        where: { id: rec.id },
        data: {
          encryptedSession,
          isConnected: true,
          wsConnected: false,
          lastLoginAt: now,
          expiresAt,
          lastMarginCash: limits ? limits.cash.toFixed(4) : rec.lastMarginCash,
          lastMarginAvailable: limits ? limits.availableMargin.toFixed(4) : rec.lastMarginAvailable,
          lastError: null,
        },
      });

      await prisma.executionLog
        .create({
          data: {
            level: 'INFO',
            category: 'AUTO_LOGIN',
            action: `SENSEX_0920_AUTO_LOGIN_SUCCESS_${trigger}`,
            entityType: 'BrokerAccount',
            entityId: this.brokerName,
            message: `Overnight SENSEX 09:20 auto-login succeeded (${trigger}) for ${maskUserId(session.uid)}`,
            details: {
              trigger,
              maskedUserId: maskUserId(session.uid),
              expiresAtUtc: expiresAt.toISOString(),
              availableMargin: limits ? limits.availableMargin.toFixed(4) : null,
            },
          },
        })
        .catch(() => {});

      return {
        success: true,
        message: `Overnight SENSEX 09:20 auto-login succeeded (${trigger})`,
        availableMargin: limits ? limits.availableMargin.toNumber() : null,
      };
    } catch (err) {
      const emsg = (err as Error).message;
      await prisma.brokerAccount
        .update({
          where: { id: rec.id },
          data: { lastError: `Auto-login (${trigger}): ${emsg}` },
        })
        .catch(() => {});
      await prisma.executionLog
        .create({
          data: {
            level: 'ERROR',
            category: 'AUTO_LOGIN',
            action: `SENSEX_0920_AUTO_LOGIN_FAILED_${trigger}`,
            entityType: 'BrokerAccount',
            entityId: this.brokerName,
            message: `Overnight SENSEX 09:20 auto-login failed (${trigger}): ${emsg}`,
          },
        })
        .catch(() => {});
      return { success: false, message: emsg, availableMargin: null };
    }
  }

  /**
   * Disconnects ONLY Overnight SENSEX 09:20's dedicated Zebu account:
   * - Sets `isConnected = false`, clears `encryptedSession` and `expiresAt`.
   * - If running in LIVE mode, automatically stops Overnight SENSEX 09:20 (`sensex0920Enabled = false`)
   *   WITHOUT closing any open positions on Zebu.
   */
  public async disconnect(): Promise<StrategyBrokerStateDTO> {
    this.rest.setSession(null);

    const rec = await this.getLatestRecord();
    if (rec) {
      await prisma.brokerAccount.update({
        where: { id: rec.id },
        data: {
          isConnected: false,
          wsConnected: false,
          encryptedSession: null,
          expiresAt: null,
          lastError: 'Disconnected by user',
        },
      });
    }

    // Auto-stop Overnight SENSEX 09:20 automation if currently LIVE (never exits open trades)
    const st = store.getState();
    if (st.settings.tradingMode === 'LIVE' && (st.settings.sensex0920Enabled ?? true)) {
      st.settings.sensex0920Enabled = false;
      store.persist();
      await prisma.tradingConfig
        .updateMany({
          where: { version: st.settings.version },
          data: { sensex0920Enabled: false },
        })
        .catch(() => {});
    }

    return this.getState();
  }

  /**
   * Fetches live /Limits strictly from this strategy's dedicated Zebu session (without throwing on ₹0).
   */
  public async refreshLiveLimits(): Promise<ZebuMarginLimits> {
    const session = await this.getActiveSession();
    if (!session) {
      throw new Error(
        'Connect a dedicated Zebu MYNT account inside Overnight SENSEX 09:20 first.'
      );
    }
    const limits = await this.rest.getLimits();
    const rec = await this.getLatestRecord();
    if (rec) {
      await prisma.brokerAccount
        .update({
          where: { id: rec.id },
          data: {
            lastMarginCash: limits.cash.toFixed(4),
            lastMarginAvailable: limits.availableMargin.toFixed(4),
            lastError: null,
          },
        })
        .catch(() => {});
    }
    return limits;
  }

  /**
   * Fetches live /Limits strictly from this strategy's dedicated Zebu session (enforces > ₹0 guard).
   */
  public async verifyLiveAvailableMargin(): Promise<ZebuMarginLimits> {
    const limits = await this.refreshLiveLimits();
    if (limits.availableMargin.lte(0)) {
      throw new Error(
        `Overnight SENSEX 09:20 margin guard: availableMargin is ₹${limits.availableMargin.toFixed(2)} (<= ₹0).`
      );
    }
    return limits;
  }

  /**
   * Safety guard: validates that Overnight SENSEX 09:20 has its own active dedicated session
   * AND is not colliding with the main website's Zebu Client ID while main strategies run LIVE.
   */
  public async assertLiveEligibility(params: {
    mainActiveUid: string | null;
    mainStrategiesLive: boolean;
    now?: Date;
  }): Promise<ZebuSession> {
    const session = await this.getActiveSession(params.now);
    if (!session) {
      throw new Error(
        'Connect a dedicated Zebu MYNT account inside Overnight SENSEX 09:20 before starting LIVE mode.'
      );
    }

    if (
      params.mainStrategiesLive &&
      params.mainActiveUid &&
      session.uid.trim().toUpperCase() === params.mainActiveUid.trim().toUpperCase()
    ) {
      throw new Error(
        `Overnight SENSEX 09:20 cannot use the same Zebu account (${maskUserId(session.uid)}) as the main website while main strategies are running LIVE. Connect a different Zebu MYNT account.`
      );
    }

    return session;
  }

  public async getState(now: Date = new Date()): Promise<StrategyBrokerStateDTO> {
    const settings = store.getState().settings;
    try {
      const session = await this.getActiveSession(now);
      const rec = await this.getLatestRecord();
      const connected = Boolean(session && rec?.isConnected);
      return {
        strategy: 'OVERNIGHT_SENSEX_0920',
        broker_connected: connected,
        broker_user_id_masked: connected && session ? maskUserId(session.uid) : null,
        expires_at: connected && rec?.expiresAt ? rec.expiresAt.toISOString() : null,
        available_margin:
          connected && rec?.lastMarginAvailable != null
            ? new Decimal(rec.lastMarginAvailable.toString()).toNumber()
            : null,
        enabled: settings.sensex0920Enabled ?? true,
        allocation_pct: settings.sensex0920AllocationPct ?? 0,
        sizing_mode: settings.sensex0920SizingMode ?? 'COMPOUNDING',
        starting_capital: settings.sensex0920StartingCapital ?? 0,
        last_error: connected ? null : rec?.lastError ?? null,
      };
    } catch (err) {
      return {
        strategy: 'OVERNIGHT_SENSEX_0920',
        broker_connected: false,
        broker_user_id_masked: null,
        expires_at: null,
        available_margin: null,
        enabled: settings.sensex0920Enabled ?? true,
        allocation_pct: settings.sensex0920AllocationPct ?? 0,
        sizing_mode: settings.sensex0920SizingMode ?? 'COMPOUNDING',
        starting_capital: settings.sensex0920StartingCapital ?? 0,
        last_error: (err as Error).message,
      };
    }
  }
}

export const overnightSensex0920AuthService = new StrategyZebuAuthService();
