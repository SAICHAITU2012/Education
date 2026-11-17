import { fileURLToPath } from 'node:url';
import { and, count, desc, eq, inArray } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import type { AttemptRecord, TeacherState } from '../../core/types.js';
import { log } from '../logger.js';
import { StorageAdapter, TenantViolationError } from '../storage.js';
import { attemptRecords, orgs, teachers, teacherOrgs } from './schema.js';

/**
 * PostgreSQL storage driver (`STORE_DRIVER=postgres`).
 *
 * - Migrations run at boot (single-process pilot: boot-migrate is safe and
 *   keeps ops simple; a separate migrate step comes with multi-instance deploys).
 * - `recordAttempt` runs in a transaction with `SELECT … FOR UPDATE` on the
 *   teacher row, so concurrent scorings for one teacher serialise cleanly and
 *   a missing teacher rolls back the record insert (no orphaned attempts).
 * - Sessions deliberately stay in-memory (ephemeral, 2 h TTL by design).
 * - Tenancy (M2-C3, docs/11 §4): `forTenant(orgId)` returns another instance
 *   sharing the pool with `scopeOrgId` set; every teacher/record method then
 *   applies org membership (fail-closed). Registry ops stay root-level.
 */
export class PgStore implements StorageAdapter {
  private readonly sql: postgres.Sql;
  private readonly db: PostgresJsDatabase<Record<string, never>>;
  private readonly root: PgStore | undefined;
  private readonly scopeOrgId?: string;

  private constructor(
    sql: postgres.Sql,
    db: PostgresJsDatabase<Record<string, never>>,
    shared?: { root: PgStore; orgId: string },
  ) {
    this.sql = sql;
    this.db = db;
    if (shared) {
      this.root = shared.root;
      this.scopeOrgId = shared.orgId;
    }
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

  private get scope(): string | undefined {
    return this.scopeOrgId;
  }

  /** Org membership of one teacher (unscoped views trivially pass). */
  private async memberOf(teacherId: string): Promise<boolean> {
    if (!this.scope) return true;
    const rows = await this.db
      .select({ teacherId: teacherOrgs.teacherId })
      .from(teacherOrgs)
      .where(and(eq(teacherOrgs.teacherId, teacherId), eq(teacherOrgs.orgId, this.scope)))
      .limit(1);
    return rows.length > 0;
  }

  /** All teacher ids in the scoped org (one indexed query per list call). */
  private async memberIds(): Promise<Set<string>> {
    const rows = await this.db
      .select({ teacherId: teacherOrgs.teacherId })
      .from(teacherOrgs)
      .where(eq(teacherOrgs.orgId, this.scope!));
    return new Set(rows.map((r) => r.teacherId));
  }

  async getTeacher(id: string): Promise<TeacherState | undefined> {
    if (this.scope && !(await this.memberOf(id))) return undefined; // not-found, no leak
    const rows = await this.db.select().from(teachers).where(eq(teachers.id, id)).limit(1);
    return (rows[0]?.state ?? undefined) as TeacherState | undefined;
  }

  async upsertTeacher(state: TeacherState): Promise<void> {
    if (this.scope && !(await this.memberOf(state.profile.id))) {
      // A scoped view can never create out-of-org teachers; sign-ups get
      // their org at mint time, ops re-assignment goes through the registry.
      throw new TenantViolationError('upsertTeacher for a non-member teacher');
    }
    await this.db
      .insert(teachers)
      .values({ id: state.profile.id, state })
      .onConflictDoUpdate({
        target: teachers.id,
        set: { state, updatedAt: new Date() },
      });
  }

  async deleteTeacher(id: string): Promise<{ removedAttempts: number }> {
    if (this.scope && !(await this.memberOf(id))) return { removedAttempts: 0 }; // not-found semantics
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
      .select({ teacherId: attemptRecords.teacherId })
      .from(attemptRecords)
      .where(eq(attemptRecords.id, id))
      .limit(1);
    if (rows.length === 0) return false;
    if (this.scope && !(await this.memberOf(rows[0]!.teacherId))) return false;
    return true;
  }

  async getRecord(id: string): Promise<AttemptRecord | undefined> {
    const rows = await this.db.select().from(attemptRecords).where(eq(attemptRecords.id, id)).limit(1);
    const record = (rows[0]?.record ?? undefined) as AttemptRecord | undefined;
    if (this.scope && (!record || !(await this.memberOf(record.attempt.teacherId)))) return undefined;
    return record;
  }

  async addRecord(record: AttemptRecord): Promise<void> {
    if (this.scope && !(await this.memberOf(record.attempt.teacherId))) {
      throw new TenantViolationError('addRecord for a non-member teacher');
    }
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
    if (this.scope && !(await this.memberOf(teacherId))) return [];
    const rows = await this.db
      .select()
      .from(attemptRecords)
      .where(eq(attemptRecords.teacherId, teacherId))
      .orderBy(desc(attemptRecords.clientCreatedAt));
    return rows.map((r) => r.record as AttemptRecord);
  }

  async allRecords(): Promise<AttemptRecord[]> {
    const rows = await this.db.select().from(attemptRecords).orderBy(desc(attemptRecords.clientCreatedAt));
    const records = rows.map((r) => r.record as AttemptRecord);
    if (!this.scope) return records;
    // Membership filter (pilot scale: two queries beat a join-builder detour).
    const members = await this.memberIds();
    return records.filter((r) => members.has(r.attempt.teacherId));
  }

  async countTeachers(): Promise<number> {
    if (!this.scope) {
      const rows = await this.db.select({ n: count() }).from(teachers);
      return rows[0]?.n ?? 0;
    }
    const members = await this.memberIds();
    if (members.size === 0) return 0;
    const rows = await this.db
      .select({ id: teachers.id })
      .from(teachers)
      .where(inArray(teachers.id, [...members]));
    return rows.length;
  }

  async countRecords(): Promise<number> {
    if (!this.scope) {
      const rows = await this.db.select({ n: count() }).from(attemptRecords);
      return rows[0]?.n ?? 0;
    }
    return (await this.allRecords()).length;
  }

  async recordAttempt<R>(
    record: AttemptRecord,
    computeNext: (before: TeacherState | undefined) => { next: TeacherState; result: R },
  ): Promise<R> {
    if (this.scope && !(await this.memberOf(record.attempt.teacherId))) {
      throw new TenantViolationError('recordAttempt for a non-member teacher');
    }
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

  /* ------------------------------------------------------------------ */
  /* Org registry (M2-C3)                                               */
  /* ------------------------------------------------------------------ */

  async ensureOrg(orgId: string, name?: string): Promise<void> {
    await this.db
      .insert(orgs)
      .values({ id: orgId, name: name ?? orgId })
      .onConflictDoNothing({ target: orgs.id });
  }

  async resolveOrg(teacherId: string): Promise<string | undefined> {
    const rows = await this.db
      .select({ orgId: teacherOrgs.orgId })
      .from(teacherOrgs)
      .where(eq(teacherOrgs.teacherId, teacherId))
      .limit(1);
    return rows[0]?.orgId;
  }

  async assignTeacher(teacherId: string, orgId: string): Promise<void> {
    await this.ensureOrg(orgId);
    await this.db
      .insert(teacherOrgs)
      .values({ teacherId, orgId })
      .onConflictDoUpdate({ target: teacherOrgs.teacherId, set: { orgId, joinedAt: new Date() } });
  }

  async countOrgsWithRecords(): Promise<number> {
    const rows = await this.db
      .select({ orgId: teacherOrgs.orgId })
      .from(attemptRecords)
      .innerJoin(teacherOrgs, eq(teacherOrgs.teacherId, attemptRecords.teacherId))
      .groupBy(teacherOrgs.orgId);
    return rows.length;
  }

  forTenant(orgId: string): StorageAdapter {
    if (this.scope) throw new TenantViolationError('forTenant on an already-scoped view');
    return new PgStore(this.sql, this.db, { root: this, orgId });
  }

  async close(): Promise<void> {
    if (!this.root) await this.sql.end({ timeout: 5 }); // scoped views share the pool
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
