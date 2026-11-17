import { and, desc, eq, gt, lt } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { log } from '../../logger.js';
import { DEFAULT_OTP_POLICY, type AuthStore, type OtpPolicy, type OtpRequestDecision, type OtpVerifyResult } from '../store.js';
import { authOtps, teacherPhones } from '../../pg/schema.js';

/**
 * PostgreSQL auth-state driver (`STORE_DRIVER=postgres` + `AUTH_MODE=otp`).
 * Anti-abuse rules live in the shared `AuthStore` contract; this
 * implementation enforces the same cooldown / window / attempt / expiry
 * semantics in SQL. Migrations for these tables ship in drizzle/0001 and run
 * at boot with the rest.
 */
export class PgAuthStore implements AuthStore {
  private readonly sql: postgres.Sql;
  private readonly db: PostgresJsDatabase<Record<string, never>>;

  private constructor(
    sql: postgres.Sql,
    db: PostgresJsDatabase<Record<string, never>>,
    readonly policy: OtpPolicy,
  ) {
    this.sql = sql;
    this.db = db;
  }

  static async create(databaseUrl: string, policy: OtpPolicy = DEFAULT_OTP_POLICY): Promise<PgAuthStore> {
    const sql = postgres(databaseUrl, { max: 5, idle_timeout: 20, connect_timeout: 10 });
    const db = drizzle(sql);
    // Standalone use (importer, tests, auth-only deploys) must still have the
    // auth tables; the migrator skips already-applied revisions.
    const folder = fileURLToPath(new URL('../../../../drizzle', import.meta.url));
    await migrate(db, { migrationsFolder: folder });
    log.info('auth_db_ready', {});
    return new PgAuthStore(sql, db, policy);
  }

  async requestOtp(phone: string, codeHash: string, now: number): Promise<OtpRequestDecision> {
    return this.db.transaction(async (tx) => {
      const windowStart = new Date(now - this.policy.windowMs);
      const recent = await tx
        .select({ createdAt: authOtps.createdAt })
        .from(authOtps)
        .where(and(eq(authOtps.phone, phone), gt(authOtps.createdAt, windowStart)))
        .orderBy(desc(authOtps.createdAt));
      const last = recent[0]?.createdAt?.getTime();
      if (last !== undefined && now - last < this.policy.cooldownMs) {
        return {
          ok: false,
          reason: 'cooldown' as const,
          retryAfterSeconds: Math.ceil((this.policy.cooldownMs - (now - last)) / 1000),
        };
      }
      if (recent.length >= this.policy.maxPerWindow) {
        const oldest = recent[recent.length - 1]!.createdAt.getTime();
        return {
          ok: false,
          reason: 'rate_limited' as const,
          retryAfterSeconds: Math.ceil((this.policy.windowMs - (now - oldest)) / 1000),
        };
      }
      // Housekeeping: drop this phone's EXPIRED rows only — live rows are the
      // request history the window cap counts on, so they must survive.
      await tx
        .delete(authOtps)
        .where(and(eq(authOtps.phone, phone), lt(authOtps.expiresAt, new Date(now))));
      await tx.insert(authOtps).values({
        phone,
        codeHash,
        attempts: 0,
        createdAt: new Date(now),
        expiresAt: new Date(now + this.policy.ttlMs),
      });
      return { ok: true };
    });
  }

  async verifyOtp(phone: string, codeHash: string, now: number): Promise<OtpVerifyResult> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(authOtps)
        .where(eq(authOtps.phone, phone))
        .orderBy(desc(authOtps.createdAt))
        .limit(1);
      const rec = rows[0];
      if (!rec) return 'invalid';
      if (rec.expiresAt.getTime() < now) {
        await tx.delete(authOtps).where(eq(authOtps.id, rec.id));
        return 'expired';
      }
      if (rec.attempts >= this.policy.maxAttempts) {
        await tx.delete(authOtps).where(eq(authOtps.id, rec.id));
        return 'locked';
      }
      if (rec.codeHash !== codeHash) {
        const attempts = rec.attempts + 1;
        if (attempts >= this.policy.maxAttempts) {
          await tx.delete(authOtps).where(eq(authOtps.id, rec.id));
          return 'locked';
        }
        await tx.update(authOtps).set({ attempts }).where(eq(authOtps.id, rec.id));
        return 'invalid';
      }
      await tx.delete(authOtps).where(eq(authOtps.id, rec.id)); // consume
      return 'ok';
    });
  }

  async resolveTeacher(phone: string): Promise<string | undefined> {
    const rows = await this.db
      .select({ teacherId: teacherPhones.teacherId })
      .from(teacherPhones)
      .where(eq(teacherPhones.phone, phone))
      .limit(1);
    return rows[0]?.teacherId;
  }

  async linkTeacher(phone: string, teacherId: string): Promise<void> {
    await this.db
      .insert(teacherPhones)
      .values({ phone, teacherId, linkedAt: new Date() })
      .onConflictDoUpdate({
        target: teacherPhones.phone,
        set: { teacherId, linkedAt: new Date() },
      });
  }

  async close(): Promise<void> {
    await this.sql.end({ timeout: 5 });
  }
}
