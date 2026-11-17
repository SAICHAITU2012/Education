import { index, integer, jsonb, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';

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

/**
 * Org registry (M2-C3, docs/11-tenancy-design.md). Exactly one org per
 * teacher — `teacher_id` is the primary key, so multi-org membership is
 * structurally impossible. Migration 0002 back-fills every existing teacher
 * into `org_legacy_pilot`.
 */
export const orgs = pgTable('orgs', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const teacherOrgs = pgTable('teacher_orgs', {
  teacherId: text('teacher_id').primaryKey(),
  orgId: text('org_id').notNull(),
  joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Auth state (M2-C2). Append-only OTP history: one row per request so the
 * per-phone cooldown/window caps are plain SQL counts; verification always
 * uses the newest row and consumes it on success. Codes live only as hashes.
 */
export const authOtps = pgTable(
  'auth_otps',
  {
    id: serial('id').primaryKey(),
    phone: text('phone').notNull(),
    codeHash: text('code_hash').notNull(),
    attempts: integer('attempts').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('auth_otps_phone_created_idx').on(t.phone, t.createdAt)],
);

/**
 * One phone → one pseudonymous teacher id. Deliberately FK-free: auth mints
 * the teacher id before the rehearsal profile exists (the client PUTs the
 * profile immediately after first verify).
 */
export const teacherPhones = pgTable('teacher_phones', {
  phone: text('phone').primaryKey(),
  teacherId: text('teacher_id').notNull(),
  linkedAt: timestamp('linked_at', { withTimezone: true }).notNull().defaultNow(),
});
