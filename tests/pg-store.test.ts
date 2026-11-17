import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emptyTeacherState } from '../src/core/progression.js';
import type { AttemptRecord, TeacherState } from '../src/core/types.js';
import { PgStore } from '../src/server/pg/store.js';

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
