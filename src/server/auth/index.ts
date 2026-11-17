import { resolve } from 'node:path';
import { log } from '../logger.js';
import { ConsoleOtpTransport, type OtpTransport } from './otp.js';
import { JsonAuthStore, type AuthStore } from './store.js';
import { PgAuthStore } from './pg/store.js';

export { JwtError, newTeacherId, signJwt, verifyJwt, type JwtClaims } from './jwt.js';
export { generateOtp, hashOtp, normalizePhone, scrubPhone, OtpFormatError } from './otp.js';
export {
  DEFAULT_OTP_POLICY,
  OTP_COOLDOWN_MS,
  OTP_MAX_ATTEMPTS,
  OTP_MAX_PER_WINDOW,
  OTP_TTL_MS,
  OTP_WINDOW_MS,
  JsonAuthStore,
  type AuthStore,
  type OtpPolicy,
  type OtpRequestDecision,
  type OtpVerifyResult,
} from './store.js';

export type AuthMode = 'uuid' | 'otp';

export interface AuthContext {
  mode: AuthMode;
  /** Present only in otp mode. */
  jwtSecret?: string;
  /** Present only in otp mode. */
  authStore?: AuthStore;
  /** Present only in otp mode. */
  otpTransport?: OtpTransport;
  /** Token lifetime in seconds (otp mode; default 24 h). */
  tokenTtlSeconds: number;
  /** Per-IP cap on OTP requests per minute (otp mode; default 10 — raise on
   * NAT'd school networks where many teachers share one address). */
  otpRequestRatePerMinute?: number;
}

/**
 * Build the auth context from the environment.
 *
 * - `AUTH_MODE=uuid` (default): the device-generated pseudonymous id IS the
 *   credential — the offline/recovery story. No routes, no secrets.
 * - `AUTH_MODE=otp`: phone-OTP login issues an HS256 JWT. Requires
 *   `JWT_SECRET` (≥ 32 chars); the OTP transport is pluggable
 *   (`OTP_TRANSPORT=console` for local development; an SMS gateway
 *   implements `OtpTransport` later).
 */
export async function createAuthContext(): Promise<AuthContext> {
  const mode = (process.env.AUTH_MODE ?? 'uuid').trim().toLowerCase() as AuthMode;
  const tokenTtlHours = Number.parseInt(process.env.AUTH_TOKEN_TTL_HOURS ?? '24', 10);
  const tokenTtlSeconds = Number.isFinite(tokenTtlHours) ? tokenTtlHours * 3600 : 24 * 3600;
  const ratePerMinute = Number.parseInt(process.env.AUTH_OTP_RATE_PER_MINUTE ?? '10', 10);

  if (mode !== 'otp') {
    return { mode: 'uuid', tokenTtlSeconds };
  }
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret || jwtSecret.length < 32) {
    throw new Error('AUTH_MODE=otp requires JWT_SECRET (at least 32 characters). Generate one with: openssl rand -hex 32');
  }

  const driver = (process.env.STORE_DRIVER ?? 'json').trim().toLowerCase();
  const authStore: AuthStore =
    driver === 'postgres' || driver === 'postgresql' || driver === 'pg'
      ? await createPgAuthStore()
      : new JsonAuthStore(resolve(process.env.AUTH_DATA_FILE ?? 'data/abhyas-auth.json'));

  const transportName = (process.env.OTP_TRANSPORT ?? 'console').trim().toLowerCase();
  if (transportName !== 'console') {
    throw new Error(`Unknown OTP_TRANSPORT '${transportName}'. Supported: console (an SMS gateway lands in M3).`);
  }
  const otpTransport: OtpTransport = new ConsoleOtpTransport();

  log.info('auth_mode', { mode: 'otp', store: driver, transport: transportName });
  return {
    mode: 'otp',
    jwtSecret,
    authStore,
    otpTransport,
    tokenTtlSeconds,
    otpRequestRatePerMinute: Number.isFinite(ratePerMinute) ? ratePerMinute : 10,
  };
}

async function createPgAuthStore(): Promise<PgAuthStore> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('STORE_DRIVER=postgres requires DATABASE_URL for the auth store.');
  }
  return PgAuthStore.create(url);
}
