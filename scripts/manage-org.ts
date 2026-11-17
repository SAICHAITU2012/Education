import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { loadEnvFile } from '../src/server/env.js';
import { createStorageFromEnv } from '../src/server/storage-factory.js';

/**
 * Org administration for the pilot (M2-C3). Orgs are OPS-CREATED — there is
 * deliberately no public API for org onboarding (docs/11 §9).
 *
 * Usage:
 *   npm run orgs -- list
 *   npm run orgs -- create <orgId> [name]
 *   npm run orgs -- assign <teacherId> <orgId>
 *   npm run orgs -- resolve <teacherId>
 *
 * Uses the configured driver (STORE_DRIVER=json|postgres).
 */
loadEnvFile();

const [, command, arg1, arg2] = process.argv.slice(2);

async function main(): Promise<void> {
  const { store, description } = await createStorageFromEnv();
  try {
    switch (command) {
      case 'list': {
        const orgCount = await store.countOrgsWithRecords();
        console.log(`[orgs] storage: ${description}`);
        console.log(`[orgs] orgs with records: ${orgCount}`);
        console.log('[orgs] (the JSON driver file and the orgs table hold the registry)');
        break;
      }
      case 'create': {
        if (!arg1) throw new Error('usage: manage-org create <orgId> [name]');
        await store.ensureOrg(arg1, arg2);
        console.log(`[orgs] ensured ${arg1}${arg2 ? ` (${arg2})` : ''}`);
        break;
      }
      case 'assign': {
        if (!arg1 || !arg2) throw new Error('usage: manage-org assign <teacherId> <orgId>');
        await store.ensureOrg(arg2);
        await store.assignTeacher(arg1, arg2);
        console.log(`[orgs] ${arg1} → ${arg2}`);
        break;
      }
      case 'resolve': {
        if (!arg1) throw new Error('usage: manage-org resolve <teacherId>');
        const org = await store.resolveOrg(arg1);
        console.log(`[orgs] ${arg1} → ${org ?? '(unassigned)'}`);
        break;
      }
      default:
        console.error('usage: npm run orgs -- list|create <orgId> [name]|assign <teacherId> <orgId>|resolve <teacherId>');
        process.exitCode = 1;
    }
  } finally {
    await store.close();
  }
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  await main();
}
