import type { AttemptRecord, TeacherState } from '../core/types.js';

/**
 * Persistence seam for the Abhyas server.
 *
 * Implementations:
 * - `Store` (store.ts) — the V0 JSON-file store, default driver (`STORE_DRIVER=json`).
 * - `PgStore` (pg/store.ts) — PostgreSQL, `STORE_DRIVER=postgres`.
 *
 * All methods are async so both drivers satisfy the same contract; the JSON
 * driver resolves immediately (its maps are in-memory and writes are queued).
 *
 * Tenancy (M2-C3): every driver also carries the org registry (see
 * docs/11-tenancy-design.md). `forTenant(orgId)` returns a FAIL-CLOSED
 * tenant-scoped view — the only shape request handlers may use for
 * tenant-owned data. Unknown orgs behave as empty; non-member teachers are
 * not-found (no existence leak); scoped writes refuse non-members.
 */
export const LEGACY_ORG_ID = 'org_legacy_pilot';

export interface StorageAdapter {
  getTeacher(id: string): Promise<TeacherState | undefined>;
  upsertTeacher(state: TeacherState): Promise<void>;
  deleteTeacher(id: string): Promise<{ removedAttempts: number }>;

  hasRecord(id: string): Promise<boolean>;
  getRecord(id: string): Promise<AttemptRecord | undefined>;
  addRecord(record: AttemptRecord): Promise<void>;
  /** Newest first, by attempt `clientCreatedAt`. */
  listRecords(teacherId: string): Promise<AttemptRecord[]>;
  allRecords(): Promise<AttemptRecord[]>;

  countTeachers(): Promise<number>;
  countRecords(): Promise<number>;

  /**
   * Insert a scored attempt record AND advance the teacher's state as one
   * atomic unit. `computeNext` receives the teacher's current state (possibly
   * undefined) and returns the next state plus whatever the caller needs
   * (the orchestrator computes `applyAttempt`/`applyLevelUp` inside this
   * callback). Throwing from the callback aborts the whole unit — for the
   * Postgres driver this rolls back the record insert as well, so a missing
   * teacher can no longer leave an orphaned record behind.
   */
  recordAttempt<R>(
    record: AttemptRecord,
    computeNext: (before: TeacherState | undefined) => { next: TeacherState; result: R },
  ): Promise<R>;

  /* ------------------------------------------------------------------ */
  /* Org registry (M2-C3) — server-side only, never client-derived      */
  /* ------------------------------------------------------------------ */

  /** Create the org if missing (idempotent). */
  ensureOrg(orgId: string, name?: string): Promise<void>;
  /** The teacher's org, or undefined when unassigned. */
  resolveOrg(teacherId: string): Promise<string | undefined>;
  /** Bind a teacher to an org (overwrites — ops re-assignment path). */
  assignTeacher(teacherId: string, orgId: string): Promise<void>;
  /** How many distinct orgs currently own ≥ 1 attempt record. */
  countOrgsWithRecords(): Promise<number>;

  /** FAIL-CLOSED view restricted to one organisation (see docs/11 §4). */
  forTenant(orgId: string): StorageAdapter;

  /** Flush pending writes (JSON driver) / no-op (Postgres driver). */
  close(): Promise<void>;
}

/** Raised by scoped views when an operation would cross the tenant boundary. */
export class TenantViolationError extends Error {
  constructor(message: string = 'operation crosses the tenant boundary') {
    super(message);
    this.name = 'TenantViolationError';
  }
}

/** Default org for brand-new accounts (server-side policy; ops-tunable). */
export const DEFAULT_ORG_ID = process.env.DEFAULT_ORG_ID ?? 'org_pilot';
