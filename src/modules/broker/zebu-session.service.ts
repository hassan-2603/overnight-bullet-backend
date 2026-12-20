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
  ZebuQuickAuthInput,
  ZebuSession,
  zebuMyntClient,
} from './zebu-mynt.client';
import { NorenWstpClient, norenWstpClient } from './noren-wstp.client';
import { ttsSharedSessionService } from './tts-shared-session.service';
import { env } from '../../config/env';
import { store } from '../../database/store';

export interface ZebuConnectionStatus {
  connected: boolean;
  wsConnected: boolean;
  clientId: string | null;
  vendorCode: string | null;
  expiresAtUtc: string | null;
  lastLoginAtUtc: string | null;
  availableMargin: number | null;
  cash: number | null;
  lastError: string | null;
}

/**
 * Manages Fernet-encrypted Zebu MYNT credentials & sessions in PostgreSQL `broker_accounts`.
 * - Zero secrets ever sent to frontend or localStorage.
 * - Always queries ORDER BY updated_at DESC, id DESC LIMIT 1.
 * - Session expires at next 06:00:00 AM IST (UTC).
 * - Auto-restores unexpired sessions on backend startup without re-calling QuickAuth.
 */
export class ZebuSessionService {
  private readonly rest: ZebuMyntClient;
  private readonly ws: NorenWstpClient;
  private activeExpiresAt: Date | null = null;
  private activeAccountId: number | null = null;

  constructor(rest: ZebuMyntClient = zebuMyntClient, ws: NorenWstpClient = norenWstpClient) {
    this.rest = rest;
    this.ws = ws;
    this.rest.setSessionExpiredHandler(async (uid) => {
      const shared = await ttsSharedSessionService.fetchActiveSession(uid);
      if (shared) {
        this.ws.connect(shared.session);
        if (this.activeAccountId) {
          await prisma.brokerAccount
            .update({
              where: { id: this.activeAccountId },
              data: {
                encryptedSession: fernetEncrypt(JSON.stringify(shared.session)),
                isConnected: true,
                lastError: null,
              },
            })
            .catch(() => {});
        }
        return shared.session;
      }
      return null;
    });
  }

  public async getLatestAccount() {
    return prisma.brokerAccount.findFirst({
      where: { brokerName: 'ZEBU_MYNT' },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    });
  }

  public async saveEncryptedCredentials(input: {
    clientId: string;
    vendorCode?: string;
    password?: string;
    apiSecret?: string;
    totpOrSecret?: string;
  }): Promise<{ saved: boolean; clientId: string; hasTotpSecret: boolean }> {
    const clientId = (input.clientId || '').trim();
    if (!clientId) {
      throw new Error('clientId is required to save Zebu MYNT credentials.');
    }

    const latest = await this.getLatestAccount();
    const isSameClient = latest && latest.clientId.trim().toUpperCase() === clientId.toUpperCase();

    const rawTotp = (input.totpOrSecret || '').trim();
    // Only save encryptedTotpSecret when input is a Base32 secret, NEVER a one-time 6-digit OTP
    const newEncryptedTotp =
      rawTotp && !/^\d{6}$/.test(rawTotp) ? fernetEncrypt(rawTotp) : undefined;
    const newEncryptedPassword =
      input.password && input.password.length > 0 ? fernetEncrypt(input.password) : undefined;
    const newEncryptedApiSecret =
      input.apiSecret && input.apiSecret.length > 0 ? fernetEncrypt(input.apiSecret) : undefined;
    const vendorCode = (input.vendorCode || latest?.vendorCode || clientId).trim();

    if (isSameClient && latest) {
      const updated = await prisma.brokerAccount.update({
        where: { id: latest.id },
        data: {
          clientId,
          vendorCode,
          ...(newEncryptedPassword ? { encryptedPassword: newEncryptedPassword } : {}),
          ...(newEncryptedApiSecret ? { encryptedApiSecret: newEncryptedApiSecret } : {}),
          ...(newEncryptedTotp ? { encryptedTotpSecret: newEncryptedTotp } : {}),
        },
      });
      this.activeAccountId = updated.id;
      return {
        saved: true,
        clientId: updated.clientId,
        hasTotpSecret: Boolean(updated.encryptedTotpSecret),
      };
    }

    if (!newEncryptedPassword || !newEncryptedApiSecret) {
      throw new Error('password and apiSecret are required when saving a new Zebu MYNT account.');
    }

    const created = await prisma.brokerAccount.create({
      data: {
        brokerName: 'ZEBU_MYNT',
        clientId,
        vendorCode,
        encryptedPassword: newEncryptedPassword,
        encryptedApiSecret: newEncryptedApiSecret,
        encryptedTotpSecret: newEncryptedTotp ?? null,
        isConnected: false,
        wsConnected: false,
      },
    });
    this.activeAccountId = created.id;
    return {
      saved: true,
      clientId: created.clientId,
      hasTotpSecret: Boolean(created.encryptedTotpSecret),
    };
  }

  /**
   * Automatic morning QuickAuth login using Fernet-encrypted credentials from PostgreSQL.
   * - Reuses fresh shared TTS session if already active & valid (prevents bumping read-only TTS).
   * - Otherwise authenticates directly via QuickAuth with decrypted password, apiSecret & Base32 TOTP.
   * - Fetches /Limits, reconnects NorenWSTP, and logs under category AUTO_LOGIN.
   */
  public async autoLoginFromSavedCredentials(trigger: string): Promise<{
    success: boolean;
    message: string;
    availableMargin: number | null;
  }> {
    const account = await this.getLatestAccount();
    if (!account) {
      return { success: false, message: 'No saved Zebu MYNT account in broker_accounts.', availableMargin: null };
    }

    const now = new Date();
    // If already connected with an unexpired session, just refresh /Limits + ensure WS is up
    if (
      this.rest.isAuthenticated() &&
      this.activeExpiresAt &&
      now < this.activeExpiresAt
    ) {
      try {
        const limits = await this.rest.getLimits();
        await prisma.brokerAccount.update({
          where: { id: account.id },
          data: {
            lastMarginCash: limits.cash.toFixed(4),
            lastMarginAvailable: limits.availableMargin.toFixed(4),
            lastError: null,
          },
        });
        if (!this.ws.isConnected() && this.rest.getSession()) {
          this.ws.connect(this.rest.getSession()!);
        }
        return {
          success: true,
          message: `Already connected (${trigger})`,
          availableMargin: limits.availableMargin.toNumber(),
        };
      } catch {
        // Token expired/invalid on Zebu side — proceed to fresh login below
      }
    }

    try {
      // 1. Check if read-only TTS already holds a live valid session for this clientId
      const shared = await ttsSharedSessionService.fetchActiveSession(account.clientId.trim());
      let session: ZebuSession | null = null;
      if (shared && shared.expiresAt && now < shared.expiresAt) {
        this.rest.setSession(shared.session);
        try {
          await this.rest.getLimits();
          session = shared.session;
        } catch {
          session = null;
        }
      }

      // 2. Otherwise run full QuickAuth directly from Fernet-encrypted PostgreSQL credentials
      if (!session) {
        if (!account.encryptedTotpSecret) {
          throw new Error('Encrypted Base32 TOTP secret not saved in broker_accounts.');
        }
        const password = fernetDecrypt(account.encryptedPassword);
        const apiSecret = fernetDecrypt(account.encryptedApiSecret);
        const totpSecret = fernetDecrypt(account.encryptedTotpSecret);
        if (password === 'SHARED_TTS_SESSION' || apiSecret === 'SHARED_TTS_SESSION') {
          throw new Error('Real Zebu password/API secret not saved yet via /api/broker/credentials.');
        }
        session = await this.rest.quickAuth({
          clientId: account.clientId.trim(),
          password,
          vendorCode: account.vendorCode.trim(),
          apiSecret,
          totpOrSecret: totpSecret,
          imei: 'abc1234',
        });
      }

      const expiresAt = computeNext0600IstUtc(now);
      const encryptedSession = fernetEncrypt(JSON.stringify(session));

      let limits: ZebuMarginLimits | null = null;
      try {
        limits = await this.rest.getLimits();
      } catch {
        limits = null;
      }

      await prisma.brokerAccount.update({
        where: { id: account.id },
        data: {
          encryptedSession,
          isConnected: true,
          lastLoginAt: now,
          expiresAt,
          lastMarginCash: limits ? limits.cash.toFixed(4) : account.lastMarginCash,
          lastMarginAvailable: limits ? limits.availableMargin.toFixed(4) : account.lastMarginAvailable,
          lastError: null,
        },
      });

      this.activeAccountId = account.id;
      this.activeExpiresAt = expiresAt;
      this.ws.connect(session);

      await prisma.executionLog
        .create({
          data: {
            level: 'INFO',
            category: 'AUTO_LOGIN',
            action: `AUTO_LOGIN_SUCCESS_${trigger}`,
            entityType: 'BrokerAccount',
            entityId: String(account.id),
            message: `Auto-login succeeded (${trigger}) for ${account.clientId}`,
            details: {
              trigger,
              expiresAtUtc: expiresAt.toISOString(),
              availableMargin: limits ? limits.availableMargin.toFixed(4) : null,
            },
          },
        })
        .catch(() => {});

      return {
        success: true,
        message: `Auto-login succeeded (${trigger})`,
        availableMargin: limits ? limits.availableMargin.toNumber() : null,
      };
    } catch (err) {
      const emsg = (err as Error).message;
      await prisma.brokerAccount
        .update({
          where: { id: account.id },
          data: { lastError: `Auto-login (${trigger}): ${emsg}` },
        })
        .catch(() => {});
      await prisma.executionLog
        .create({
          data: {
            level: 'ERROR',
            category: 'AUTO_LOGIN',
            action: `AUTO_LOGIN_FAILED_${trigger}`,
            entityType: 'BrokerAccount',
            entityId: String(account.id),
            message: `Auto-login failed (${trigger}): ${emsg}`,
          },
        })
        .catch(() => {});
      return { success: false, message: emsg, availableMargin: null };
    }
  }

  /**
   * Syncs the active susertoken from read-only TTS (`tts_db.broker_sessions`)
   * without calling QuickAuth (prevents session-key collisions).
   */
  public async syncFromSharedTts(explicitClientId?: string): Promise<boolean> {
    if (!ttsSharedSessionService.isConfigured()) return false;
    const latest = await this.getLatestAccount().catch(() => null);
    const clientId = (explicitClientId || env.TTS_SHARED_CLIENT_ID || latest?.clientId || '').trim();
    if (!clientId) return false;

    const shared = await ttsSharedSessionService.fetchActiveSession(clientId);
    if (!shared) return false;

    const currentToken = this.rest.getSession()?.susertoken;
    if (currentToken === shared.session.susertoken && this.ws.isConnected()) {
      return true;
    }

    this.rest.setSession(shared.session);
    const expiresAt = shared.expiresAt || computeNext0600IstUtc(new Date());
    this.activeExpiresAt = expiresAt;

    let limits: ZebuMarginLimits | null = null;
    try {
      limits = await this.rest.getLimits();
    } catch {
      limits = null;
    }

    // Auto-sync untouched initial default capital (v1) to real live Zebu available margin
    if (limits && limits.availableMargin.gt(0)) {
      const st = store.getState();
      if (st.settings.version === 1) {
        const liveCap = limits.availableMargin.floor().toNumber();
        st.settings.totalCapital = liveCap;
        st.settings.startingCapital = liveCap;
        store.persist();
      }
    }

    const encryptedSession = fernetEncrypt(JSON.stringify(shared.session));
    if (latest && latest.clientId === clientId) {
      const updated = await prisma.brokerAccount.update({
        where: { id: latest.id },
        data: {
          encryptedSession,
          isConnected: true,
          expiresAt,
          lastMarginCash: limits ? limits.cash.toFixed(4) : latest.lastMarginCash,
          lastMarginAvailable: limits ? limits.availableMargin.toFixed(4) : latest.lastMarginAvailable,
          lastError: null,
        },
      });
      this.activeAccountId = updated.id;
    } else {
      const created = await prisma.brokerAccount.create({
        data: {
          brokerName: 'ZEBU_MYNT',
          clientId,
          vendorCode: clientId,
          encryptedPassword: fernetEncrypt('SHARED_TTS_SESSION'),
          encryptedApiSecret: fernetEncrypt('SHARED_TTS_SESSION'),
          encryptedSession,
          isConnected: true,
          wsConnected: false,
          lastLoginAt: new Date(),
          expiresAt,
          lastMarginCash: limits ? limits.cash.toFixed(4) : null,
          lastMarginAvailable: limits ? limits.availableMargin.toFixed(4) : null,
          lastError: null,
        },
      });
      this.activeAccountId = created.id;
    }

    this.ws.connect(shared.session);
    return true;
  }

  public async connectWithQuickAuth(input: ZebuQuickAuthInput): Promise<{
    session: ZebuSession;
    expiresAt: Date;
    limits: ZebuMarginLimits | null;
  }> {
    // If read-only TTS already holds a live susertoken for this clientId, reuse it
    // instead of calling QuickAuth (prevents bumping TTS & triggering a 5s relogin loop)
    const shared = await ttsSharedSessionService.fetchActiveSession(input.clientId.trim());
    let session: ZebuSession;
    if (shared) {
      this.rest.setSession(shared.session);
      session = shared.session;
    } else {
      session = await this.rest.quickAuth(input);
    }
    const now = new Date();
    const expiresAt = computeNext0600IstUtc(now);

    const encryptedPassword = fernetEncrypt(input.password);
    const encryptedApiSecret = fernetEncrypt(input.apiSecret);
    const encryptedTotpSecret =
      !/^\d{6}$/.test(input.totpOrSecret.trim())
        ? fernetEncrypt(input.totpOrSecret.trim())
        : null;
    const encryptedSession = fernetEncrypt(JSON.stringify(session));

    let limits: ZebuMarginLimits | null = null;
    try {
      limits = await this.rest.getLimits();
    } catch {
      limits = null;
    }

    // Auto-sync untouched initial default capital (v1) to real live Zebu available margin
    if (limits && limits.availableMargin.gt(0)) {
      const st = store.getState();
      if (st.settings.version === 1) {
        const liveCap = limits.availableMargin.floor().toNumber();
        st.settings.totalCapital = liveCap;
        st.settings.startingCapital = liveCap;
        store.persist();
      }
    }

    const account = await prisma.brokerAccount.create({
      data: {
        brokerName: 'ZEBU_MYNT',
        clientId: input.clientId.trim(),
        vendorCode: input.vendorCode.trim(),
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

    this.activeAccountId = account.id;
    this.activeExpiresAt = expiresAt;
    this.ws.connect(session);

    await prisma.executionLog.create({
      data: {
        level: 'INFO',
        category: 'AUTH',
        action: 'ZEBU_QUICKAUTH_CONNECTED',
        entityType: 'BrokerAccount',
        entityId: String(account.id),
        message: `Connected Zebu MYNT (${session.uid}), expires ${expiresAt.toISOString()}`,
        details: {
          uid: session.uid,
          expiresAtUtc: expiresAt.toISOString(),
          availableMargin: limits ? limits.availableMargin.toFixed(4) : null,
        },
      },
    });

    return { session, expiresAt, limits };
  }

  /**
   * Auto-restores an unexpired Fernet session from PostgreSQL on startup without re-calling QuickAuth.
   */
  public async restoreSessionOnStartup(): Promise<boolean> {
    const account = await this.getLatestAccount();
    if (!account || !account.isConnected || !account.encryptedSession || !account.expiresAt) {
      return false;
    }
    if (new Date() >= account.expiresAt) {
      await this.markDisconnected(account.id, 'Session expired at 06:00 AM IST boundary');
      return false;
    }

    try {
      const session = JSON.parse(fernetDecrypt(account.encryptedSession)) as ZebuSession;
      this.rest.setSession(session);
      this.activeAccountId = account.id;
      this.activeExpiresAt = account.expiresAt;
      this.ws.connect(session);
      return true;
    } catch (err) {
      await this.markDisconnected(
        account.id,
        `Failed to decrypt stored session: ${(err as Error).message}`
      );
      return false;
    }
  }

  /**
   * Enforces automatic 06:00:00 AM IST session expiry (called by 1-second server clock).
   * When sharing a read-only TTS session, clears local state WITHOUT calling POST /Logout
   * so TTS's morning token is never invalidated on Zebu.
   */
  public async enforceExpiryIfNeeded(now: Date = new Date()): Promise<boolean> {
    if (!this.activeExpiresAt || !this.activeAccountId) return false;
    if (now >= this.activeExpiresAt) {
      const id = this.activeAccountId;
      if (ttsSharedSessionService.isConfigured()) {
        this.ws.disconnect();
        this.rest.setSession(null);
        this.activeAccountId = null;
        this.activeExpiresAt = null;
        await this.markDisconnected(id, 'Cleared local shared session at 06:00:00 AM IST boundary');
      } else {
        await this.disconnect('Auto-disconnected at 06:00:00 AM IST session expiry', id);
      }
      return true;
    }
    return false;
  }

  public async disconnect(reason = 'User disconnected', accountId?: number): Promise<void> {
    this.ws.disconnect();
    try {
      await this.rest.logout();
    } catch {
      this.rest.setSession(null);
    }
    const id = accountId ?? this.activeAccountId;
    this.activeAccountId = null;
    this.activeExpiresAt = null;
    if (id) {
      await this.markDisconnected(id, reason);
    }
  }

  private async markDisconnected(accountId: number, reason: string): Promise<void> {
    await prisma.brokerAccount.update({
      where: { id: accountId },
      data: {
        isConnected: false,
        wsConnected: false,
        lastError: reason,
      },
    });
  }

  public async updateWsStatus(wsConnected: boolean): Promise<void> {
    if (!this.activeAccountId) return;
    await prisma.brokerAccount.update({
      where: { id: this.activeAccountId },
      data: { wsConnected },
    });
  }

  /**
   * Morning ₹0 BOD Guard:
   * Fetches live /Limits margin strictly via Decimal.
   * Rejects locking/enabling a live session if availableMargin <= 0.
   * Auto-refreshes any earlier ₹0 TradingSession snapshot once margin loads.
   */
  public async verifyLiveAvailableMargin(tradingDate?: string): Promise<ZebuMarginLimits> {
    const limits = await this.rest.getLimits();
    if (this.activeAccountId) {
      await prisma.brokerAccount.update({
        where: { id: this.activeAccountId },
        data: {
          lastMarginCash: limits.cash.toFixed(4),
          lastMarginAvailable: limits.availableMargin.toFixed(4),
        },
      });
    }

    if (limits.availableMargin.lte(0)) {
      throw new Error(
        `Morning BOD margin guard: live availableMargin is ₹${limits.availableMargin.toFixed(2)} (<= ₹0). Wait for Zebu's 08:45 AM BOD margin file before locking a live session.`
      );
    }

    // Auto-refresh any earlier ₹0 session snapshot for today once margin loads
    if (tradingDate) {
      await prisma.tradingSession.updateMany({
        where: {
          tradingDate,
          OR: [
            { lockedAvailableMargin: null },
            { lockedAvailableMargin: { lte: new Decimal(0).toFixed(4) } },
          ],
        },
        data: {
          lockedAvailableMargin: limits.availableMargin.toFixed(4),
        },
      });
    }

    return limits;
  }

  public async getStatus(): Promise<ZebuConnectionStatus> {
    try {
      const account = await this.getLatestAccount();
      if (!account) {
        return {
          connected: false,
          wsConnected: false,
          clientId: null,
          vendorCode: null,
          expiresAtUtc: null,
          lastLoginAtUtc: null,
          availableMargin: null,
          cash: null,
          lastError: null,
        };
      }
      const expired = account.expiresAt ? new Date() >= account.expiresAt : true;
      return {
        connected: account.isConnected && !expired && this.rest.isAuthenticated(),
        wsConnected: this.ws.isConnected(),
        clientId: account.clientId,
        vendorCode: account.vendorCode,
        expiresAtUtc: account.expiresAt ? account.expiresAt.toISOString() : null,
        lastLoginAtUtc: account.lastLoginAt ? account.lastLoginAt.toISOString() : null,
        availableMargin: account.lastMarginAvailable ? Number(account.lastMarginAvailable) : null,
        cash: account.lastMarginCash ? Number(account.lastMarginCash) : null,
        lastError: account.lastError,
      };
    } catch (err) {
      return {
        connected: false,
        wsConnected: false,
        clientId: null,
        vendorCode: null,
        expiresAtUtc: null,
        lastLoginAtUtc: null,
        availableMargin: null,
        cash: null,
        lastError: (err as Error).message,
      };
    }
  }
}

export const zebuSessionService = new ZebuSessionService();
