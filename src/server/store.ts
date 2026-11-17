import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AttemptRecord, TeacherState } from '../core/types.js';
import { log } from './logger.js';
import type { StorageAdapter } from './storage.js';

interface DbFile {
  version: 1;
  savedAt: string;
  teachers: Record<string, TeacherState>;
  records: Record<string, AttemptRecord>;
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
 */
export class Store implements StorageAdapter {
  private teachers = new Map<string, TeacherState>();
  private records = new Map<string, AttemptRecord>();
  private writeQueue: Promise<void> = Promise.resolve();
  private dirty = false;

  constructor(private readonly filePath?: string) {
    if (filePath && existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as DbFile;
        if (parsed.version === 1) {
          for (const [id, state] of Object.entries(parsed.teachers ?? {})) this.teachers.set(id, state);
          for (const [id, record] of Object.entries(parsed.records ?? {})) this.records.set(id, record);
        }
      } catch (err) {
        console.error(`[abhyas] could not read store ${filePath}:`, err);
      }
    }
  }

  async getTeacher(id: string): Promise<TeacherState | undefined> {
    return this.teachers.get(id);
  }

  async upsertTeacher(state: TeacherState): Promise<void> {
    this.teachers.set(state.profile.id, state);
    this.touch();
  }

  async deleteTeacher(id: string): Promise<{ removedAttempts: number }> {
    this.teachers.delete(id);
    let removedAttempts = 0;
    for (const [attemptId, record] of this.records) {
      if (record.attempt.teacherId === id) {
        this.records.delete(attemptId);
        removedAttempts++;
      }
    }
    this.touch();
    return { removedAttempts };
  }

  async hasRecord(id: string): Promise<boolean> {
    return this.records.has(id);
  }

  async getRecord(id: string): Promise<AttemptRecord | undefined> {
    return this.records.get(id);
  }

  async addRecord(record: AttemptRecord): Promise<void> {
    this.records.set(record.attempt.id, record);
    this.touch();
  }

  async listRecords(teacherId: string): Promise<AttemptRecord[]> {
    return [...this.records.values()]
      .filter((r) => r.attempt.teacherId === teacherId)
      .sort((a, b) => (a.attempt.clientCreatedAt < b.attempt.clientCreatedAt ? 1 : -1));
  }

  async allRecords(): Promise<AttemptRecord[]> {
    return [...this.records.values()];
  }

  async countTeachers(): Promise<number> {
    return this.teachers.size;
  }

  async countRecords(): Promise<number> {
    return this.records.size;
  }

  async recordAttempt<R>(
    record: AttemptRecord,
    computeNext: (before: TeacherState | undefined) => { next: TeacherState; result: R },
  ): Promise<R> {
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

  async close(): Promise<void> {
    await this.writeQueue;
  }

  private touch(): void {
    this.dirty = true;
    if (!this.filePath) return;
    this.writeQueue = this.writeQueue
      .then(() => this.persist())
      .catch((err) => log.error('store_write_failed', { file: this.filePath, error: String(err) }));
  }

  private async persist(): Promise<void> {
    if (!this.filePath || !this.dirty) return;
    this.dirty = false;
    const payload: DbFile = {
      version: 1,
      savedAt: new Date().toISOString(),
      teachers: Object.fromEntries(this.teachers),
      records: Object.fromEntries(this.records),
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    renameSync(tmp, this.filePath);
  }
}
