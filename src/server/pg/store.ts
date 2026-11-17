import { fileURLToPath } from 'node:url';
import { count, desc, eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import type { AttemptRecord, TeacherState } from '../../core/types.js';
import { log } from '../logger.js';
import type { StorageAdapter } from '../storage.js';
import { attemptRecords, teachers } from './schema.js';

/**
 * PostgreSQL storage driver (`STORE_DRIVER=postgres`).
 *
 * - Migrations run at boot (single-process pilot: boot-migrate is safe and
 *   keeps ops simple; a separate migrate step comes with multi-instance deploys).
 * - `recordAttempt` runs in a transaction with `SELECT … FOR UPDATE` on the
 *   teacher row, so concurrent scorings for one teacher serialise cleanly and
 *   a missing teacher rolls back the record insert (no orphaned attempts).
 * - Sessions deliberately stay in-memory (ephemeral, 2 h TTL by design).
 */
export class PgStore implements StorageAdapter {
  private readonly sql: postgres.Sql;
  private readonly db: PostgresJsDatabase<Record<string, never>>;

  private constructor(sql: postgres.Sql, db: PostgresJsDatabase<Record<string, never>>) {
    this.sql = sql;
    this.db = db;
  }

  /** Create the driver and apply pending migrations. */
  static async create(databaseUrl: string): Promise<PgStore> {
    const sql = postgres(databaseUrl, { max: 10, idle_timeout: 20, connect_timeout: 10 });
    const db = drizzle(sql);
    const folder = fileURLToPath(new URL('../../../drizzle', import.meta.url));
    await migrate(db, { migrationsFolder: folder });
    log.info('db_migrated', { folder });
    return new PgStore(sql, db);
  }

  async getTeacher(id: string): Promise<TeacherState | undefined> {
    const rows = await this.db.select().from(teachers).where(eq(teachers.id, id)).limit(1);
    return (rows[0]?.state ?? undefined) as TeacherState | undefined;
  }

  async upsertTeacher(state: TeacherState): Promise<void> {
    await this.db
      .insert(teachers)
      .values({ id: state.profile.id, state })
      .onConflictDoUpdate({
        target: teachers.id,
        set: { state, updatedAt: new Date() },
      });
  }

  async deleteTeacher(id: string): Promise<{ removedAttempts: number }> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select({ n: count() })
        .from(attemptRecords)
        .where(eq(attemptRecords.teacherId, id));
      await tx.delete(teachers).where(eq(teachers.id, id)); // records cascade
      return { removedAttempts: rows[0]?.n ?? 0 };
    });
  }

  async hasRecord(id: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: attemptRecords.id })
      .from(attemptRecords)
      .where(eq(attemptRecords.id, id))
      .limit(1);
    return rows.length > 0;
  }

  async getRecord(id: string): Promise<AttemptRecord | undefined> {
    const rows = await this.db.select().from(attemptRecords).where(eq(attemptRecords.id, id)).limit(1);
    return (rows[0]?.record ?? undefined) as AttemptRecord | undefined;
  }

  async addRecord(record: AttemptRecord): Promise<void> {
    // Map.set semantics: last write wins (sync dedupes upstream, but keep the
    // behaviour identical to the JSON driver).
    await this.db
      .insert(attemptRecords)
      .values(toRow(record))
      .onConflictDoUpdate({
        target: attemptRecords.id,
        set: {
          teacherId: record.attempt.teacherId,
          scenarioId: record.attempt.scenarioId,
          scenarioVersion: record.attempt.scenarioVersion,
          clientCreatedAt: new Date(record.attempt.clientCreatedAt),
          syncedAt: new Date(record.syncedAt ?? record.attempt.clientCreatedAt),
          record,
        },
      });
  }

  async listRecords(teacherId: string): Promise<AttemptRecord[]> {
    const rows = await this.db
      .select()
      .from(attemptRecords)
      .where(eq(attemptRecords.teacherId, teacherId))
      .orderBy(desc(attemptRecords.clientCreatedAt));
    return rows.map((r) => r.record as AttemptRecord);
  }

  async allRecords(): Promise<AttemptRecord[]> {
    const rows = await this.db.select().from(attemptRecords).orderBy(desc(attemptRecords.clientCreatedAt));
    return rows.map((r) => r.record as AttemptRecord);
  }

  async countTeachers(): Promise<number> {
    const rows = await this.db.select({ n: count() }).from(teachers);
    return rows[0]?.n ?? 0;
  }

  async countRecords(): Promise<number> {
    const rows = await this.db.select({ n: count() }).from(attemptRecords);
    return rows[0]?.n ?? 0;
  }

  async recordAttempt<R>(
    record: AttemptRecord,
    computeNext: (before: TeacherState | undefined) => { next: TeacherState; result: R },
  ): Promise<R> {
    return this.db.transaction(async (tx) => {
      const teacherId = record.attempt.teacherId;
      const rows = await tx.select().from(teachers).where(eq(teachers.id, teacherId)).for('update');
      const before = (rows[0]?.state ?? undefined) as TeacherState | undefined;
      const { next, result } = computeNext(before); // may throw → whole tx rolls back
      await tx
        .insert(attemptRecords)
        .values(toRow(record))
        .onConflictDoUpdate({
          target: attemptRecords.id,
          set: {
            teacherId: record.attempt.teacherId,
            scenarioId: record.attempt.scenarioId,
            scenarioVersion: record.attempt.scenarioVersion,
            clientCreatedAt: new Date(record.attempt.clientCreatedAt),
            syncedAt: new Date(record.syncedAt ?? record.attempt.clientCreatedAt),
            record,
          },
        });
      await tx
        .insert(teachers)
        .values({ id: teacherId, state: next })
        .onConflictDoUpdate({ target: teachers.id, set: { state: next, updatedAt: new Date() } });
      return result;
    });
  }

  async close(): Promise<void> {
    await this.sql.end({ timeout: 5 });
  }
}

function toRow(record: AttemptRecord) {
  return {
    id: record.attempt.id,
    teacherId: record.attempt.teacherId,
    scenarioId: record.attempt.scenarioId,
    scenarioVersion: record.attempt.scenarioVersion,
    clientCreatedAt: new Date(record.attempt.clientCreatedAt),
    syncedAt: new Date(record.syncedAt ?? record.attempt.clientCreatedAt),
    record,
  };
}

/** Factory used by the server entry and the JSON importer (constructs + migrates). */
export async function createPgStore(databaseUrl: string): Promise<PgStore> {
  return PgStore.create(databaseUrl);
}
