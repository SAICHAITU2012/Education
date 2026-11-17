import { createHash, randomInt } from 'node:crypto';
import { log } from '../logger.js';

/**
 * Phone-OTP primitives. India-format numbers for the pilot (+91), normalised
 * before storage so `9876543210`, `09876543210`, `919876543210` and
 * `+919876543210` are all the same identity.
 *
 * Codes are 6 digits from crypto.randomInt, stored only as SHA-256 hashes
 * (never plaintext at rest), verified by hash comparison (no plaintext
 * compare → no timing signal on the code itself).
 */

export class OtpFormatError extends Error {}

/** Normalise to +91XXXXXXXXXX; throws OtpFormatError on anything else. */
export function normalizePhone(input: string): string {
  const digits = String(input ?? '').replace(/[^\d]/g, '');
  let local: string | undefined;
  if (digits.length === 10 && /^[6-9]/.test(digits)) local = digits;
  else if (digits.length === 11 && digits.startsWith('0') && /^[6-9]/.test(digits.slice(1))) {
    local = digits.slice(1);
  } else if (digits.length === 12 && digits.startsWith('91') && /^[6-9]/.test(digits.slice(2))) {
    local = digits.slice(2);
  } else if (digits.length === 13 && digits.startsWith('091') && /^[6-9]/.test(digits.slice(3))) {
    local = digits.slice(3);
  }
  if (!local) {
    throw new OtpFormatError('Expected a 10-digit Indian mobile number (e.g. 98765 43210).');
  }
  return `+91${local}`;
}

/** Last 4 digits only — the form every log line and error must use. */
export function scrubPhone(phone: string): string {
  return phone.length >= 4 ? `••••${phone.slice(-4)}` : '••••';
}

export function generateOtp(): string {
  // 100000..999999 — 6 digits, no leading-zero ambiguity for humans.
  return String(randomInt(100000, 1000000));
}

export function hashOtp(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}

/**
 * Where OTP codes go. The console transport exists for local development —
 * the code NEVER travels in an API response; the only production-grade
 * transport (an SMS gateway) plugs in here.
 */
export interface OtpTransport {
  send(phone: string, code: string): Promise<void>;
}

export class ConsoleOtpTransport implements OtpTransport {
  async send(phone: string, code: string): Promise<void> {
    log.info('auth_otp_sent', { phone: scrubPhone(phone) });
    // eslint-disable-next-line no-console -- deliberate: the dev transport
    console.log(`[abhyas] OTP for ${scrubPhone(phone)}: ${code} (valid 5 minutes)`);
  }
}
