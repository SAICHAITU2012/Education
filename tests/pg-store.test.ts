import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emptyTeacherState } from '../src/core/progression.js';
import type { AttemptRecord, TeacherState } from '../src/core/types.js';
import { PgStore } from '../src/server/pg/store.js';
import { PgAuthStore } from '../src/server/auth/pg/store.js';
import { hashOtp } from '../src/server/auth/otp.js';
import { TenantViolationError } from '../src/server/storage.js';

/**
 * Postgres integration tests for the M2 storage layer.
 *
 * Skipped unless TEST_DATABASE_URL is set, so `npm test` (and CI) stay green
 * without a database. Run locally with:
 *   docker compose up -d db
 *   TEST_DATABASE_URL=postgres://abhyas:abhyas@localhost:5433/abhyas npm test
 */
const DATABASE_URL = process.env.TEST_DATABASE_URL;
const suite = DATABASE_URL ? describe : describe.skip;

suite('PgStore (Postgres integration)', () => {
  let store: PgStore;
  let sql: postgres.Sql;

  beforeAll(async () => {
    store = await PgStore.create(DATABASE_URL!);
    sql = postgres(DATABASE_URL!, { max: 2 });
    await sql`DELETE FROM attempt_records`;
    await sql`DELETE FROM teachers`;
  });

  afterAll(async () => {
    await sql`DELETE FROM attempt_records`;
    await sql`DELETE FROM teachers`;
    await sql.end({ timeout: 2 });
    await store.close();
  });

  const teacherA = (): TeacherState =>
    emptyTeacherState({
      id: 'pg_test_a',
      createdAt: '2026-11-17T09:00:00.000Z',
      curriculum: { class: 3, subject: 'maths' },
      language: 'hi',
      currentLevel: 1,
    });

  const teacherB = (): TeacherState =>
    emptyTeacherState({
      id: 'pg_test_b',
      createdAt: '2026-11-17T09:00:00.000Z',
      curriculum: { class: 2, subject: 'hindi' },
      language: 'en',
      currentLevel: 1,
    });

  const makeRecord = (id: string, teacherId: string, clientCreatedAt: string): AttemptRecord => ({
    attempt: {
      id,
      teacherId,
      scenarioId: 'maths-c3-l1-addition',
      scenarioVersion: '1.0.0',
      rubricId: 'rubric-npst-teach',
      rubricVersion: '1.0.0',
      turns: [{ role: 'teacher', text: 'देखो और सोचो।', ts: 1 }],
      mode: 'online',
      clientCreatedAt,
      heardCorrectly: true,
    },
    score: {
      attemptId: id,
      competencyScores: [],
      summary: { en: 'ok', hi: 'ठीक' },
      suggestion: { en: 'keep going', hi: 'आगे बढ़ें' },
      overallConfidence: 0.9,
      engine: 'mock',
      rubricVersion: '1.0.0',
      scoredAt: clientCreatedAt,
    },
    decision: {
      status: 'retry',
      weighted: 0.4,
      level: 1,
      rationale: { en: 'test', hi: 'जाँच' },
      rubricVersion: '1.0.0',
      weightsHash: 'test',
      computedAt: clientCreatedAt,
    },
    verified: true,
    syncedAt: clientCreatedAt,
  });

  it('upserts, reads and round-trips teacher state through jsonb', async () => {
    await store.upsertTeacher(teacherA());
    const fetched = await store.getTeacher('pg_test_a');
    expect(fetched?.profile.id).toBe('pg_test_a');
    expect(fetched?.profile.language).toBe('hi');
    expect(fetched?.competencyHealth.accuracy.ema).toBe(0.5);
    expect(await store.getTeacher('pg_test_missing')).toBeUndefined();

    // Update path
    const updated = teacherA();
    updated.profile.currentLevel = 2;
    updated.levelHistory[2] = '2026-11-17T10:00:00.000Z';
    await store.upsertTeacher(updated);
    expect((await store.getTeacher('pg_test_a'))?.profile.currentLevel).toBe(2);
  });

  it('adds records, orders listRecords newest-first, counts', async () => {
    // The schema enforces referential integrity the JSON store never had:
    // records cannot exist without their teacher.
    await store.upsertTeacher(teacherB());
    await store.addRecord(makeRecord('pg_a_1', 'pg_test_a', '2026-11-10T09:00:00.000Z'));
    await store.addRecord(makeRecord('pg_a_2', 'pg_test_a', '2026-11-12T09:00:00.000Z'));
    await store.addRecord(makeRecord('pg_b_1', 'pg_test_b', '2026-11-11T09:00:00.000Z'));

    expect(await store.hasRecord('pg_a_1')).toBe(true);
    expect(await store.hasRecord('pg_missing')).toBe(false);
    expect((await store.getRecord('pg_a_2'))?.attempt.scenarioId).toBe('maths-c3-l1-addition');

    const listed = await store.listRecords('pg_test_a');
    expect(listed.map((r) => r.attempt.id)).toEqual(['pg_a_2', 'pg_a_1']);

    expect(await store.countTeachers()).toBe(2);
    expect(await store.countRecords()).toBe(3);
    expect((await store.allRecords()).length).toBe(3);
  });

  it('recordAttempt advances teacher state and returns the computed result', async () => {
    await store.upsertTeacher(teacherB());
    const result = await store.recordAttempt(
      makeRecord('pg_b_2', 'pg_test_b', '2026-11-13T09:00:00.000Z'),
      (before) => {
        expect(before?.profile.id).toBe('pg_test_b');
        const next = structuredClone(before!);
        next.profile.currentLevel = 2;
        return { next, result: `leveled:${next.profile.currentLevel}` };
      },
    );
    expect(result).toBe('leveled:2');
    expect((await store.getTeacher('pg_test_b'))?.profile.currentLevel).toBe(2);
    expect(await store.countRecords()).toBe(4);
  });

  it('recordAttempt with an unknown teacher throws and inserts nothing', async () => {
    const orphan = makeRecord('pg_orphan', 'pg_test_ghost', '2026-11-13T10:00:00.000Z');
    await expect(
      store.recordAttempt(orphan, (before) => {
        if (!before) throw new Error('teacher_not_found');
        return { next: before, result: 'unreachable' };
      }),
    ).rejects.toThrow('teacher_not_found');
    expect(await store.getRecord('pg_orphan')).toBeUndefined();
    expect(await store.countRecords()).toBe(4);
  });

  it('deleteTeacher cascades records and reports how many were removed', async () => {
    const removed = await store.deleteTeacher('pg_test_a');
    expect(removed.removedAttempts).toBe(2);
    expect(await store.getTeacher('pg_test_a')).toBeUndefined();
    expect(await store.hasRecord('pg_a_1')).toBe(false);
    expect(await store.countRecords()).toBe(2);
    expect(await store.countTeachers()).toBe(1);
  });
});

suite('PgAuthStore (Postgres integration)', () => {
  let auth: PgAuthStore;

  beforeAll(async () => {
    auth = await PgAuthStore.create(DATABASE_URL!);
    await auth.close(); // recreate with a fresh pool after the migration warm-up
    auth = await PgAuthStore.create(DATABASE_URL!);
    await rawWipeAuth();
  });

  async function rawWipeAuth(): Promise<void> {
    const sql = postgres(DATABASE_URL!, { max: 1 });
    await sql`DELETE FROM auth_otps`;
    await sql`DELETE FROM teacher_phones`;
    await sql.end({ timeout: 2 });
  }

  afterAll(async () => {
    await rawWipeAuth();
    await auth.close();
  });

  const phone = '+919876501234';
  const T0 = 1_737_000_000_000; // fixed clock

  it('request → verify → resolve rounds a login through SQL', async () => {
    expect((await auth.requestOtp(phone, hashOtp('654321'), T0)).ok).toBe(true);
    expect(await auth.verifyOtp(phone, hashOtp('000000'), T0 + 10_000)).toBe('invalid');
    expect(await auth.verifyOtp(phone, hashOtp('654321'), T0 + 20_000)).toBe('ok');
    // consumed — replay is dead
    expect(await auth.verifyOtp(phone, hashOtp('654321'), T0 + 30_000)).toBe('invalid');
  });

  it('enforces cooldown and window caps in SQL', async () => {
    const p = '+919876501235';
    expect((await auth.requestOtp(p, hashOtp('111111'), T0)).ok).toBe(true);
    const denied = await auth.requestOtp(p, hashOtp('222222'), T0 + 1_000);
    expect(denied.ok).toBe(false);
    expect(denied.reason).toBe('cooldown');
    // window cap: 3 more requests inside the window → rate_limited
    let last: { ok: boolean; reason?: string } = { ok: true };
    for (let i = 0; i < 3; i++) {
      last = await auth.requestOtp(p, hashOtp(String(333330 + i)), T0 + 60_000 * (i + 1));
    }
    expect(last.ok).toBe(false);
    expect(last.reason).toBe('rate_limited');
  });

  it('locks after max wrong attempts and expires past the TTL', async () => {
    const p = '+919876501236';
    await auth.requestOtp(p, hashOtp('999999'), T0);
    let result = '';
    for (let i = 0; i < 5; i++) {
      result = await auth.verifyOtp(p, hashOtp('000000'), T0 + 1_000 * (i + 1));
    }
    expect(result).toBe('locked');
    // record consumed by the lock → even the right code is gone
    expect(await auth.verifyOtp(p, hashOtp('999999'), T0 + 10_000)).toBe('invalid');

    const p2 = '+919876501237';
    await auth.requestOtp(p2, hashOtp('888888'), T0);
    expect(await auth.verifyOtp(p2, hashOtp('888888'), T0 + 6 * 60_000)).toBe('expired');
  });

  it('links a phone to a teacher id and resolves it', async () => {
    await auth.linkTeacher('+919876501238', 't_pg_auth_teacher_1');
    expect(await auth.resolveTeacher('+919876501238')).toBe('t_pg_auth_teacher_1');
    await auth.linkTeacher('+919876501238', 't_pg_auth_teacher_2'); // relink overwrites
    expect(await auth.resolveTeacher('+919876501238')).toBe('t_pg_auth_teacher_2');
    expect(await auth.resolveTeacher('+919876509999')).toBeUndefined();
  });
});

suite('PgStore tenant isolation (M2-C3, Postgres integration)', () => {
  let store: PgStore;
  const ORG_A = 'org_pg_iso_a';
  const ORG_B = 'org_pg_iso_b';

  const orgTeacher = (id: string): TeacherState =>
    emptyTeacherState({
      id,
      createdAt: '2026-11-18T09:00:00.000Z',
      curriculum: { class: 2, subject: 'maths' },
      language: 'hi',
      currentLevel: 1,
    });

  const isoRecord = (id: string, teacherId: string): AttemptRecord => ({
    attempt: {
      id,
      teacherId,
      scenarioId: 'maths-c3-l1-addition',
      scenarioVersion: '1.0.0',
      rubricId: 'rubric-npst-teach',
      rubricVersion: '1.0.0',
      turns: [{ role: 'teacher', text: 'देखो और सोचो।', ts: 1 }],
      mode: 'online',
      clientCreatedAt: '2026-11-18T09:00:00.000Z',
      heardCorrectly: true,
    },
    score: {
      attemptId: id,
      competencyScores: [],
      summary: { en: 'ok', hi: 'ठीक' },
      suggestion: { en: 'x', hi: 'x' },
      overallConfidence: 0.9,
      engine: 'mock',
      rubricVersion: '1.0.0',
      scoredAt: '2026-11-18T09:00:00.000Z',
    },
    decision: {
      status: 'retry',
      weighted: 0.4,
      level: 1,
      rationale: { en: 'test', hi: 'जाँच' },
      rubricVersion: '1.0.0',
      weightsHash: 'test',
      computedAt: '2026-11-18T09:00:00.000Z',
    },
    verified: true,
    syncedAt: '2026-11-18T09:00:00.000Z',
  });

  beforeAll(async () => {
    store = await PgStore.create(DATABASE_URL!);
    await store.assignTeacher('pg_iso_a1', ORG_A);
    await store.assignTeacher('pg_iso_a2', ORG_A);
    await store.assignTeacher('pg_iso_b1', ORG_B);
    await store.upsertTeacher(orgTeacher('pg_iso_a1'));
    await store.upsertTeacher(orgTeacher('pg_iso_a2'));
    await store.upsertTeacher(orgTeacher('pg_iso_b1'));
    await store.addRecord(isoRecord('pg_iso_rec_a1', 'pg_iso_a1'));
    await store.addRecord(isoRecord('pg_iso_rec_b1', 'pg_iso_b1'));
  });

  afterAll(async () => {
    await store.deleteTeacher('pg_iso_a1');
    await store.deleteTeacher('pg_iso_a2');
    await store.deleteTeacher('pg_iso_b1');
    await store.close();
  });

  it('scoped views filter reads by org membership', async () => {
    const scopedA = store.forTenant(ORG_A);
    const scopedB = store.forTenant(ORG_B);
    const scopedUnknown = store.forTenant('org_pg_never_created');

    await expect(scopedA.getTeacher('pg_iso_b1')).resolves.toBeUndefined();
    await expect(scopedA.getTeacher('pg_iso_a1')).resolves.toMatchObject({ profile: { id: 'pg_iso_a1' } });
    await expect((await scopedA.allRecords()).map((r) => r.attempt.id)).toEqual(['pg_iso_rec_a1']);
    await expect((await scopedB.allRecords()).map((r) => r.attempt.id)).toEqual(['pg_iso_rec_b1']);
    await expect(scopedA.getRecord('pg_iso_rec_b1')).resolves.toBeUndefined();
    await expect(scopedA.hasRecord('pg_iso_rec_b1')).resolves.toBe(false);
    await expect(scopedA.listRecords('pg_iso_b1')).resolves.toEqual([]);
    await expect(scopedUnknown.countTeachers()).resolves.toBe(0);
    await expect(scopedUnknown.countRecords()).resolves.toBe(0);
    await expect(scopedUnknown.getTeacher('pg_iso_a1')).resolves.toBeUndefined();
  });

  it('scoped views refuse cross-org writes and deletes', async () => {
    const scopedA = store.forTenant(ORG_A);
    const foreign = await store.getTeacher('pg_iso_b1');
    expect(foreign).toBeDefined();
    await expect(scopedA.upsertTeacher(foreign!)).rejects.toThrow(TenantViolationError);
    await expect(
      scopedA.addRecord(isoRecord('pg_iso_rec_forge', 'pg_iso_b1')),
    ).rejects.toThrow(TenantViolationError);
    await expect(scopedA.deleteTeacher('pg_iso_b1')).resolves.toEqual({ removedAttempts: 0 });
    // B is untouched
    await expect(store.getTeacher('pg_iso_b1')).resolves.toBeDefined();
    expect(await store.countOrgsWithRecords()).toBeGreaterThanOrEqual(2);
  });
});
