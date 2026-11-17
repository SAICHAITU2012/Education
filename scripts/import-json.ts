import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadEnvFile } from '../src/server/env.js';
import { createPgStore } from '../src/server/pg/store.js';
import { LEGACY_ORG_ID } from '../src/server/storage.js';
import type { AttemptRecord, TeacherState } from '../src/core/types.js';

/**
 * One-shot importer: JSON store file → PostgreSQL.
 *
 * Usage: npm run import:pg [-- path/to/abhyas.json]
 * Requires DATABASE_URL. Idempotent — safe to re-run (rows are upserted).
 * Imported (pre-tenancy) teachers are assigned the designated legacy org —
 * they are never exposed to accounts created after tenancy (M2-C3).
 */
loadEnvFile();

const file = resolve(process.argv[2] ?? process.env.DATA_FILE ?? 'data/abhyas.json');
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('[import] DATABASE_URL is required (e.g. postgres://abhyas:abhyas@localhost:5433/abhyas)');
  process.exit(1);
}

const raw = JSON.parse(readFileSync(file, 'utf8')) as {
  version: number;
  teachers?: Record<string, TeacherState>;
  records?: Record<string, AttemptRecord>;
};
if (raw.version !== 1) {
  console.error(`[import] unsupported store version ${raw.version} (expected 1)`);
  process.exit(1);
}

const store = await createPgStore(databaseUrl);
try {
  const teacherIds = Object.keys(raw.teachers ?? {});
  const recordIds = Object.keys(raw.records ?? {});
  let teacherSeq = 0;
  for (const id of teacherIds) {
    await store.upsertTeacher(raw.teachers![id]!);
    await store.assignTeacher(id, LEGACY_ORG_ID);
    teacherSeq++;
    if (teacherSeq % 100 === 0) console.log(`[import] teachers ${teacherSeq}/${teacherIds.length}`);
  }
  let recordSeq = 0;
  for (const id of recordIds) {
    await store.addRecord(raw.records![id]!);
    recordSeq++;
    if (recordSeq % 100 === 0) console.log(`[import] records ${recordSeq}/${recordIds.length}`);
  }
  const teacherCount = await store.countTeachers();
  const recordCount = await store.countRecords();
  console.log(
    `[import] done: ${teacherSeq} teachers + ${recordSeq} records upserted → ` +
      `database now holds ${teacherCount} teachers · ${recordCount} records`,
  );
} finally {
  await store.close();
}
