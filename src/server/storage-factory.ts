import { resolve } from 'node:path';
import { createPgStore } from './pg/store.js';
import { Store } from './store.js';
import type { StorageAdapter } from './storage.js';

/**
 * Build the storage driver from the environment (server entry + ops tooling).
 * Lives outside storage.ts to keep that module free of driver imports
 * (both drivers import the contract from it).
 */
export async function createStorageFromEnv(): Promise<{ store: StorageAdapter; description: string }> {
  const driver = (process.env.STORE_DRIVER ?? 'json').trim().toLowerCase();
  if (driver === 'postgres' || driver === 'postgresql' || driver === 'pg') {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error('STORE_DRIVER=postgres requires DATABASE_URL (e.g. postgres://user:pass@host:5432/db)');
    }
    const store = await createPgStore(databaseUrl);
    return { store, description: `postgres · ${process.env.DATABASE_URL?.replace(/\/\/[^@]*@/, '//***@')}` };
  }
  return {
    store: new Store(resolve(process.env.DATA_FILE ?? 'data/abhyas.json')),
    description: process.env.DATA_FILE ?? 'data/abhyas.json',
  };
}
