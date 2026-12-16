import crypto from 'crypto';
import { env } from '../../config/env';
import { addDays, getIstParts, istDateTimeToUtc } from '../../common/time';

function toBase64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
}

function fromBase64Url(str: string): Buffer {
  const norm = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4));
  return Buffer.from(norm + pad, 'base64');
}

export function generateFernetKey(): string {
  return toBase64Url(crypto.randomBytes(32));
}

function getKeyBytes(explicitKey?: string): { signingKey: Buffer; encryptionKey: Buffer } {
  const rawKey = (explicitKey ?? env.CREDENTIAL_ENCRYPTION_KEY).trim();
  if (!rawKey) {
    throw new Error(
      'CREDENTIAL_ENCRYPTION_KEY is missing. Generate a 32-byte URL-safe base64 Fernet key in .env.'
    );
  }
  const keyBuf = fromBase64Url(rawKey);
  if (keyBuf.length !== 32) {
    throw new Error(
      `Invalid CREDENTIAL_ENCRYPTION_KEY length (${keyBuf.length} bytes; expected 32-byte Fernet key).`
    );
  }
  return {
    signingKey: keyBuf.subarray(0, 16),
    encryptionKey: keyBuf.subarray(16, 32),
  };
}

/**
 * RFC-compliant Fernet encryption (Version 0x80 + 8B timestamp + 16B IV + AES-128-CBC + 32B HMAC-SHA256).
 * Interoperable with Python cryptography.fernet.
 */
export function fernetEncrypt(plaintext: string, explicitKey?: string): string {
  const { signingKey, encryptionKey } = getKeyBytes(explicitKey);
  const version = Buffer.from([0x80]);
  const timestamp = Buffer.alloc(8);
  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  timestamp.writeBigUInt64BE(nowSec, 0);
  const iv = crypto.randomBytes(16);

  const cipher = crypto.createCipheriv('aes-128-cbc', encryptionKey, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);

  const body = Buffer.concat([version, timestamp, iv, ciphertext]);
  const hmac = crypto.createHmac('sha256', signingKey).update(body).digest();
  return toBase64Url(Buffer.concat([body, hmac]));
}

/**
 * RFC-compliant Fernet decryption with constant-time HMAC verification.
 */
export function fernetDecrypt(token: string, explicitKey?: string): string {
  const { signingKey, encryptionKey } = getKeyBytes(explicitKey);
  const data = fromBase64Url(token.trim());
  if (data.length < 57) {
    throw new Error('Invalid Fernet token length');
  }
  if (data[0] !== 0x80) {
    throw new Error('Unsupported Fernet token version');
  }
  const body = data.subarray(0, data.length - 32);
  const providedHmac = data.subarray(data.length - 32);
  const expectedHmac = crypto.createHmac('sha256', signingKey).update(body).digest();
  if (!crypto.timingSafeEqual(providedHmac, expectedHmac)) {
    throw new Error('Fernet HMAC verification failed — invalid key or corrupted ciphertext');
  }

  const iv = body.subarray(9, 25);
  const ciphertext = body.subarray(25);
  const decipher = crypto.createDecipheriv('aes-128-cbc', encryptionKey, iv);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString('utf8');
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function decodeBase32(input: string): Buffer {
  const cleaned = input.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/**
 * Resolves either a direct 6-digit OTP or a Base32 TOTP secret (RFC 6238, SHA-1, 30s step).
 */
export function resolveTotp(totpInput: string, nowMs: number = Date.now()): string {
  const trimmed = totpInput.trim().replace(/\s+/g, '');
  if (/^\d{6}$/.test(trimmed)) {
    return trimmed;
  }
  const secretBuf = decodeBase32(trimmed);
  if (secretBuf.length === 0) {
    throw new Error('Invalid TOTP input: provide a 6-digit OTP or valid Base32 TOTP secret');
  }
  const counter = BigInt(Math.floor(nowMs / 1000 / 30));
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(counter, 0);

  const hmac = crypto.createHmac('sha1', secretBuf).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
}

/**
 * Computes the next 06:00:00 AM IST boundary in UTC for Zebu MYNT session expiry.
 */
export function computeNext0600IstUtc(now: Date = new Date()): Date {
  const ist = getIstParts(now);
  const targetDate = ist.hours < 6 ? ist.dateStr : addDays(ist.dateStr, 1);
  return istDateTimeToUtc(targetDate, '06:00:00');
}
