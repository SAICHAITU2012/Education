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
 */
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

  /** Flush pending writes (JSON driver) / no-op (Postgres driver). */
  close(): Promise<void>;
}
