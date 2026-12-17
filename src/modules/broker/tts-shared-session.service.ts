import crypto from 'crypto';
import { Pool } from 'pg';
import { env } from '../../config/env';
import { fernetDecrypt } from './fernet.crypto';
import { ZebuSession } from './zebu-mynt.client';

const TTS_PBKDF2_SALT = 'tts_token_salt_constant_v1';

export interface SharedTtsSessionResult {
  session: ZebuSession;
  expiresAt: Date | null;
  updatedAt: Date | null;
}

/**
 * Optional read-only adapter that reads an active Zebu MYNT `susertoken` from
 * `tts_db.broker_sessions` so Overnight Bullet and read-only TTS share the exact
 * same Zebu session key without fighting over QuickAuth.
 *
 * Strictly READ-ONLY (only executes SELECT, never writes to tts_db).
 */
export class TtsSharedSessionService {
  private pool: Pool | null = null;
  private derivedFernetKey: string | null = null;

  public isConfigured(): boolean {
    return Boolean(env.TTS_DATABASE_URL && env.TTS_TOKEN_ENCRYPTION_KEY);
  }

  private getDerivedFernetKey(): string {
    if (!this.derivedFernetKey) {
      const derived = crypto.pbkdf2Sync(
        Buffer.from(env.TTS_TOKEN_ENCRYPTION_KEY, 'utf8'),
        Buffer.from(TTS_PBKDF2_SALT, 'utf8'),
        100_000,
        32,
        'sha256'
      );
      this.derivedFernetKey = derived
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');
    }
    return this.derivedFernetKey;
  }

  private getPool(): Pool | null {
    if (!this.isConfigured()) return null;
    if (!this.pool) {
      this.pool = new Pool({
        connectionString: env.TTS_DATABASE_URL,
        max: 2,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
      });
    }
    return this.pool;
  }

  public async fetchActiveSession(clientId: string): Promise<SharedTtsSessionResult | null> {
    const pool = this.getPool();
    if (!pool) return null;

    const uid = clientId.trim();
    if (!uid) return null;

    try {
      const res = await pool.query<{
        account_id: string;
        access_token_enc: string | null;
        expires_at: Date | null;
        status: string | null;
        updated_at: Date | null;
      }>(
        `SELECT account_id, access_token_enc, expires_at, status, updated_at
         FROM broker_sessions
         WHERE account_id = $1
         LIMIT 1`,
        [uid]
      );

      const row = res.rows[0];
      if (!row || !row.access_token_enc) return null;
      if (row.expires_at && new Date() >= new Date(row.expires_at)) return null;

      const rawToken = fernetDecrypt(row.access_token_enc, this.getDerivedFernetKey()).trim();
      if (!rawToken) return null;

      // Support either raw susertoken string or JSON bundle
      let susertoken = rawToken;
      let actid = uid;
      if (rawToken.startsWith('{')) {
        try {
          const parsed = JSON.parse(rawToken) as { susertoken?: string; access_token?: string; actid?: string };
          susertoken = String(parsed.susertoken || parsed.access_token || '').trim();
          if (parsed.actid) actid = String(parsed.actid).trim();
        } catch {
          // treat as plain token
        }
      }

      if (!susertoken) return null;

      return {
        session: { uid, actid, susertoken },
        expiresAt: row.expires_at ? new Date(row.expires_at) : null,
        updatedAt: row.updated_at ? new Date(row.updated_at) : null,
      };
    } catch {
      return null;
    }
  }

  public async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end().catch(() => {});
      this.pool = null;
    }
  }
}

export const ttsSharedSessionService = new TtsSharedSessionService();
