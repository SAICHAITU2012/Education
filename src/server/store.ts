import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AttemptRecord, TeacherState } from '../core/types.js';
import { log } from './logger.js';
import { LEGACY_ORG_ID, StorageAdapter, TenantViolationError } from './storage.js';

interface DbFile {
  version: 1;
  savedAt: string;
  teachers: Record<string, TeacherState>;
  records: Record<string, AttemptRecord>;
  /** Org registry (M2-C3). Optional for backward compatibility with V1 files. */
  orgs?: Record<string, string>;
  teacherOrgs?: Record<string, string>;
}

/**
 * The V0 durable store: two in-memory maps persisted to a single JSON file.
 *
 * - Records are keyed by client-generated attempt id → sync is idempotent.
 * - Writes are serialised and atomic (temp file + rename) so a crash cannot
 *   leave a half-written database.
 * - No names, emails or employee ids are ever stored — only a pseudonymous id
 *   generated on the device.
 * - `recordAttempt` is atomic because the maps are mutated synchronously
 *   inside one event-loop turn (no await between read and write).
 * - Tenancy (M2-C3, docs/11 §4): the file also carries the org registry;
 *   teachers found without an org at load are back-filled into
 *   `org_legacy_pilot`, so the store can never hold an org-less teacher.
 *   `forTenant(orgId)` returns a fail-closed view implemented as another
 *   instance of this class sharing the SAME maps (same-class private access)
 *   with `scopeOrgId` set — every method then applies membership, and all
 *   writes are routed through the root instance's write queue.
 */
export class Store implements StorageAdapter {
  private teachers = new Map<string, TeacherState>();
  private records = new Map<string, AttemptRecord>();
  private orgs = new Map<string, string>();
  private teacherOrgs = new Map<string, string>();
  private writeQueue: Promise<void> = Promise.resolve();
  private dirty = false;
  private readonly filePath: string | undefined;
  private readonly root: Store | undefined;
  private readonly scopeOrgId: string | undefined;

  constructor(filePath?: string, shared?: { root: Store; orgId: string }) {
    this.filePath = filePath;
    if (shared) {
      // Tenant view: share all state with the root; only the scope differs.
      this.root = shared.root;
      this.scopeOrgId = shared.orgId;
      this.teachers = shared.root.teachers;
      this.records = shared.root.records;
      this.orgs = shared.root.orgs;
      this.teacherOrgs = shared.root.teacherOrgs;
      return;
    }
    if (filePath && existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as DbFile;
        if (parsed.version === 1) {
          for (const [id, state] of Object.entries(parsed.teachers ?? {})) this.teachers.set(id, state);
          for (const [id, record] of Object.entries(parsed.records ?? {})) this.records.set(id, record);
          for (const [id, name] of Object.entries(parsed.orgs ?? {})) this.orgs.set(id, name);
          for (const [id, org] of Object.entries(parsed.teacherOrgs ?? {})) this.teacherOrgs.set(id, org);
        }
      } catch (err) {
        console.error(`[abhyas] could not read store ${filePath}:`, err);
      }
    }
    // Legacy back-fill: every pre-tenancy teacher joins the designated legacy
    // org — never a default for new accounts, never shared across tenants.
    for (const id of this.teachers.keys()) {
      if (!this.teacherOrgs.has(id)) this.teacherOrgs.set(id, LEGACY_ORG_ID);
    }
    if (!this.orgs.has(LEGACY_ORG_ID)) this.orgs.set(LEGACY_ORG_ID, 'Legacy pilot (pre-tenancy data)');
  }

  private get scope(): string | undefined {
    return this.scopeOrgId;
  }

  private member(teacherId: string): boolean {
    return this.teacherOrgs.get(teacherId) === this.scope;
  }

  async getTeacher(id: string): Promise<TeacherState | undefined> {
    if (this.scope && !this.member(id)) return undefined; // not-found, no leak
    return this.teachers.get(id);
  }

  async upsertTeacher(state: TeacherState): Promise<void> {
    if (this.scope && !this.member(state.profile.id)) {
      // A scoped view can never create out-of-org teachers; sign-ups get
      // their org at mint time, ops re-assignment goes through the registry.
      throw new TenantViolationError('upsertTeacher for a non-member teacher');
    }
    this.teachers.set(state.profile.id, state);
    this.touch();
  }

  async deleteTeacher(id: string): Promise<{ removedAttempts: number }> {
    if (this.scope && !this.member(id)) return { removedAttempts: 0 }; // not-found semantics
    this.teachers.delete(id);
    let removedAttempts = 0;
    for (const [attemptId, record] of this.records) {
      if (record.attempt.teacherId === id) {
        this.records.delete(attemptId);
        removedAttempts++;
      }
    }
    this.teacherOrgs.delete(id);
    this.touch();
    return { removedAttempts };
  }

  async hasRecord(id: string): Promise<boolean> {
    const record = this.records.get(id);
    if (this.scope && (!record || !this.member(record.attempt.teacherId))) return false;
    return record !== undefined;
  }

  async getRecord(id: string): Promise<AttemptRecord | undefined> {
    const record = this.records.get(id);
    if (this.scope && (!record || !this.member(record.attempt.teacherId))) return undefined;
    return record;
  }

  async addRecord(record: AttemptRecord): Promise<void> {
    if (this.scope && !this.member(record.attempt.teacherId)) {
      throw new TenantViolationError('addRecord for a non-member teacher');
    }
    this.records.set(record.attempt.id, record);
    this.touch();
  }

  async listRecords(teacherId: string): Promise<AttemptRecord[]> {
    if (this.scope && !this.member(teacherId)) return [];
    return [...this.records.values()]
      .filter((r) => r.attempt.teacherId === teacherId)
      .sort((a, b) => (a.attempt.clientCreatedAt < b.attempt.clientCreatedAt ? 1 : -1));
  }

  async allRecords(): Promise<AttemptRecord[]> {
    const all = [...this.records.values()];
    if (!this.scope) return all;
    return all.filter((r) => this.member(r.attempt.teacherId));
  }

  async countTeachers(): Promise<number> {
    if (!this.scope) return this.teachers.size;
    let n = 0;
    for (const id of this.teacherOrgs.keys()) {
      if (this.teacherOrgs.get(id) === this.scope && this.teachers.has(id)) n++;
    }
    return n;
  }

  async countRecords(): Promise<number> {
    if (!this.scope) return this.records.size;
    let n = 0;
    for (const record of this.records.values()) {
      if (this.member(record.attempt.teacherId)) n++;
    }
    return n;
  }

  async recordAttempt<R>(
    record: AttemptRecord,
    computeNext: (before: TeacherState | undefined) => { next: TeacherState; result: R },
  ): Promise<R> {
    if (this.scope && !this.member(record.attempt.teacherId)) {
      throw new TenantViolationError('recordAttempt for a non-member teacher');
    }
    // Synchronous read-modify-write: atomic within the event loop, so a
    // concurrent scoring cannot interleave between insert and state update.
    // A throwing callback (e.g. unknown teacher) rolls the insert back.
    const existed = this.records.has(record.attempt.id);
    const previous = existed ? this.records.get(record.attempt.id) : undefined;
    this.records.set(record.attempt.id, record);
    try {
      const before = this.teachers.get(record.attempt.teacherId);
      const { next, result } = computeNext(before);
      this.teachers.set(record.attempt.teacherId, next);
      return result;
    } catch (err) {
      if (existed && previous) this.records.set(record.attempt.id, previous);
      else this.records.delete(record.attempt.id);
      throw err;
    } finally {
      this.touch();
    }
  }

  /* ------------------------------------------------------------------ */
  /* Org registry (M2-C3)                                               */
  /* ------------------------------------------------------------------ */

  async ensureOrg(orgId: string, name?: string): Promise<void> {
    if (!this.orgs.has(orgId)) this.orgs.set(orgId, name ?? orgId);
    this.touch();
  }

  async resolveOrg(teacherId: string): Promise<string | undefined> {
    return this.teacherOrgs.get(teacherId);
  }

  async assignTeacher(teacherId: string, orgId: string): Promise<void> {
    await this.ensureOrg(orgId);
    this.teacherOrgs.set(teacherId, orgId);
    this.touch();
  }

  async countOrgsWithRecords(): Promise<number> {
    const orgs = new Set<string>();
    for (const record of this.records.values()) {
      const org = this.teacherOrgs.get(record.attempt.teacherId);
      if (org) orgs.add(org);
    }
    return orgs.size;
  }

  forTenant(orgId: string): StorageAdapter {
    if (this.scope) throw new TenantViolationError('forTenant on an already-scoped view');
    return new Store(undefined, { root: this, orgId });
  }

  async close(): Promise<void> {
    await (this.root ?? this).writeQueue;
  }

  /**
   * All mutations funnel here. On a tenant view, `this.root` is set and the
   * root's dirty flag + write queue are used (same-class private access).
   */
  private touch(): void {
    const owner = this.root ?? this;
    owner.dirty = true;
    if (!owner.filePath) return;
    owner.writeQueue = owner.writeQueue
      .then(() => owner.persist())
      .catch((err) => log.error('store_write_failed', { file: owner.filePath, error: String(err) }));
  }

  private async persist(): Promise<void> {
    if (!this.filePath || !this.dirty) return;
    this.dirty = false;
    const payload: DbFile = {
      version: 1,
      savedAt: new Date().toISOString(),
      teachers: Object.fromEntries(this.teachers),
      records: Object.fromEntries(this.records),
      orgs: Object.fromEntries(this.orgs),
      teacherOrgs: Object.fromEntries(this.teacherOrgs),
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    renameSync(tmp, this.filePath);
  }
}
