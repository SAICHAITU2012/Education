import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { log } from '../logger.js';

/**
 * Persistence seam for authentication state (M2-C2).
 *
 * Two drivers, one contract:
 * - `JsonAuthStore` (this file) — default, mirrors the rehearsal store's
 *   atomic single-file pattern (`STORE_DRIVER=json`).
 * - `PgAuthStore` (pg/store.ts) — PostgreSQL (`STORE_DRIVER=postgres`).
 *
 * The store owns the anti-abuse rules so both drivers enforce them
 * identically:
 * - resend cooldown between OTP requests per phone
 * - cap on OTP requests per phone per rolling window
 * - per-OTP attempt limit (wrong guesses lock the code)
 * - expiry; expired records are swept on the next request
 *
 * A phone maps to at most one pseudonymous teacher id. The teacher row in
 * the rehearsal store may not exist yet at first verify (the client creates
 * the profile via PUT right after), so `teacher_id` here is deliberately
 * FK-free in the PG schema — auth mints the id, rehearsal data references it.
 */

export const OTP_TTL_MS = 5 * 60_000;
export const OTP_COOLDOWN_MS = 60_000;
export const OTP_WINDOW_MS = 10 * 60_000;
export const OTP_MAX_PER_WINDOW = 3;
export const OTP_MAX_ATTEMPTS = 5;

/** Anti-abuse parameters. Stores take these as constructor args (ops-tunable). */
export interface OtpPolicy {
  ttlMs: number;
  cooldownMs: number;
  windowMs: number;
  maxPerWindow: number;
  maxAttempts: number;
}

export const DEFAULT_OTP_POLICY: OtpPolicy = {
  ttlMs: OTP_TTL_MS,
  cooldownMs: OTP_COOLDOWN_MS,
  windowMs: OTP_WINDOW_MS,
  maxPerWindow: OTP_MAX_PER_WINDOW,
  maxAttempts: OTP_MAX_ATTEMPTS,
};

export interface OtpRequestDecision {
  ok: boolean;
  reason?: 'cooldown' | 'rate_limited';
  /** Seconds until the phone may request again (for client messaging). */
  retryAfterSeconds?: number;
}

export type OtpVerifyResult = 'ok' | 'invalid' | 'expired' | 'locked';

export interface AuthStore {
  /** The active anti-abuse policy (response metadata reads this). */
  readonly policy: OtpPolicy;
  requestOtp(phone: string, codeHash: string, now: number): Promise<OtpRequestDecision>;
  verifyOtp(phone: string, codeHash: string, now: number): Promise<OtpVerifyResult>;
  resolveTeacher(phone: string): Promise<string | undefined>;
  linkTeacher(phone: string, teacherId: string): Promise<void>;
  close(): Promise<void>;
}

interface OtpRecord {
  codeHash: string;
  attempts: number;
  createdAt: number;
  expiresAt: number;
}

interface AuthFile {
  version: 1;
  savedAt: string;
  otps: Record<string, OtpRecord>;
  requestLog: Record<string, number[]>;
  phoneToTeacher: Record<string, string>;
}

export class JsonAuthStore implements AuthStore {
  private otps = new Map<string, OtpRecord>();
  private requestLog = new Map<string, number[]>();
  private phoneToTeacher = new Map<string, string>();
  private writeQueue: Promise<void> = Promise.resolve();
  private dirty = false;

  constructor(
    private readonly filePath?: string,
    readonly policy: OtpPolicy = DEFAULT_OTP_POLICY,
  ) {
    if (filePath && existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as AuthFile;
        if (parsed.version === 1) {
          for (const [k, v] of Object.entries(parsed.otps ?? {})) this.otps.set(k, v);
          for (const [k, v] of Object.entries(parsed.requestLog ?? {})) this.requestLog.set(k, v);
          for (const [k, v] of Object.entries(parsed.phoneToTeacher ?? {})) this.phoneToTeacher.set(k, v);
        }
      } catch (err) {
        console.error(`[abhyas] could not read auth store ${filePath}:`, err);
      }
    }
  }

  async requestOtp(phone: string, codeHash: string, now: number): Promise<OtpRequestDecision> {
    const recent = (this.requestLog.get(phone) ?? []).filter((t) => now - t < this.policy.windowMs);
    const last = recent.length > 0 ? recent[recent.length - 1]! : undefined;
    if (last !== undefined && now - last < this.policy.cooldownMs) {
      return {
        ok: false,
        reason: 'cooldown',
        retryAfterSeconds: Math.ceil((this.policy.cooldownMs - (now - last)) / 1000),
      };
    }
    if (recent.length >= this.policy.maxPerWindow) {
      return {
        ok: false,
        reason: 'rate_limited',
        retryAfterSeconds: Math.ceil((this.policy.windowMs - (now - recent[0]!)) / 1000),
      };
    }
    // Housekeeping: the sweep is per-phone, which is enough at pilot scale.
    this.requestLog.set(phone, [...recent, now]);
    for (const [p, rec] of this.otps) {
      if (rec.expiresAt < now) this.otps.delete(p);
    }
    this.otps.set(phone, { codeHash, attempts: 0, createdAt: now, expiresAt: now + this.policy.ttlMs });
    this.touch();
    return { ok: true };
  }

  async verifyOtp(phone: string, codeHash: string, now: number): Promise<OtpVerifyResult> {
    const rec = this.otps.get(phone);
    if (!rec) return 'invalid';
    if (rec.expiresAt < now) {
      this.otps.delete(phone);
      this.touch();
      return 'expired';
    }
    if (rec.attempts >= this.policy.maxAttempts) {
      this.otps.delete(phone); // locked → force a fresh request
      this.touch();
      return 'locked';
    }
    if (rec.codeHash !== codeHash) {
      rec.attempts += 1;
      const locked = rec.attempts >= this.policy.maxAttempts;
      if (locked) this.otps.delete(phone);
      this.touch();
      return locked ? 'locked' : 'invalid';
    }
    this.otps.delete(phone); // consume: a verified code cannot be replayed
    this.touch();
    return 'ok';
  }

  async resolveTeacher(phone: string): Promise<string | undefined> {
    return this.phoneToTeacher.get(phone);
  }

  async linkTeacher(phone: string, teacherId: string): Promise<void> {
    this.phoneToTeacher.set(phone, teacherId);
    this.touch();
  }

  async close(): Promise<void> {
    await this.writeQueue;
  }

  private touch(): void {
    this.dirty = true;
    if (!this.filePath) return;
    this.writeQueue = this.writeQueue
      .then(() => this.persist())
      .catch((err) => log.error('auth_store_write_failed', { file: this.filePath, error: String(err) }));
  }

  private async persist(): Promise<void> {
    if (!this.filePath || !this.dirty) return;
    this.dirty = false;
    const payload: AuthFile = {
      version: 1,
      savedAt: new Date().toISOString(),
      otps: Object.fromEntries(this.otps),
      requestLog: Object.fromEntries(this.requestLog),
      phoneToTeacher: Object.fromEntries(this.phoneToTeacher),
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    renameSync(tmp, this.filePath);
  }
}
