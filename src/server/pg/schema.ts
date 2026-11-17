import { index, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Abhyas schema v1 (M2 chunk 1): teachers + attempt records.
 *
 * Engine state (`TeacherState`, `AttemptRecord`) is stored as jsonb blobs:
 * their shape evolves with the rubric/content engine, which M2 deliberately
 * does not touch. Queryable columns (ids, teacher, ordering timestamps) are
 * indexed separately. Org/tenancy, consent, audit and usage-ledger tables
 * arrive in later M2 chunks.
 */
export const teachers = pgTable('teachers', {
  // Pseudonymous device id — never a name, email or employee id.
  id: text('id').primaryKey(),
  state: jsonb('state').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const attemptRecords = pgTable(
  'attempt_records',
  {
    // Client-generated attempt id (`a_…`) → offline sync stays idempotent.
    id: text('id').primaryKey(),
    teacherId: text('teacher_id')
      .notNull()
      .references(() => teachers.id, { onDelete: 'cascade' }),
    scenarioId: text('scenario_id').notNull(),
    scenarioVersion: text('scenario_version').notNull(),
    clientCreatedAt: timestamp('client_created_at', { withTimezone: true }).notNull(),
    syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
    record: jsonb('record').notNull(),
  },
  (t) => [index('attempt_records_teacher_created_idx').on(t.teacherId, t.clientCreatedAt)],
);
