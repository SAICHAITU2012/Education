import { resolve } from 'node:path';
import { getContentPack } from '../content/index.js';
import { createLlmClient, readLlmEnv } from '../llm/index.js';
import { createApp } from './app.js';
import { createAuthContext } from './auth/index.js';
import { loadEnvFile } from './env.js';
import { log } from './logger.js';
import { createPgStore } from './pg/store.js';
import { Store } from './store.js';
import type { StorageAdapter } from './storage.js';

loadEnvFile();

const port = Number.parseInt(process.env.PORT ?? '8787', 10);
const dataFile = resolve(process.env.DATA_FILE ?? 'data/abhyas.json');
const content = await getContentPack();
const llm = createLlmClient(readLlmEnv());
const auth = await createAuthContext();

/** Storage seam: `STORE_DRIVER=postgres` needs DATABASE_URL; default is the JSON file store. */
async function createStore(): Promise<{ store: StorageAdapter; description: string }> {
  const driver = (process.env.STORE_DRIVER ?? 'json').trim().toLowerCase();
  if (driver === 'postgres' || driver === 'postgresql' || driver === 'pg') {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error('STORE_DRIVER=postgres requires DATABASE_URL (e.g. postgres://user:pass@host:5432/db)');
    }
    const store = await createPgStore(databaseUrl);
    return { store, description: `postgres · ${process.env.DATABASE_URL?.replace(/\/\/[^@]*@/, '//***@')}` };
  }
  return { store: new Store(dataFile), description: dataFile };
}

const { store, description: storageDescription } = await createStore();
const app = createApp({ store, content, llm, auth });

const server = app.listen(port, () => {
  console.log('');
  console.log('  अभ्यास · Abhyas server');
  console.log(`  http://localhost:${port}`);
  console.log(`  engine: ${llm.engine} (${llm.mode})${llm.fallback ? ' · mock fallback on' : ''}`);
  console.log(`  auth: ${auth.mode}${auth.mode === 'otp' ? ` · tokens ${Math.round(auth.tokenTtlSeconds / 3600)}h` : ''}`);
  console.log(`  rubric: ${content.rubric.id} v${content.rubric.version} · ${content.rubric.hash?.slice(0, 12)}`);
  console.log(`  content: ${content.scenarios.length} scenarios · ${content.packVersion}`);
  console.log(`  data: ${storageDescription}`);
  console.log('');
  log.info('server_listening', {
    port,
    engine: llm.engine,
    mode: llm.mode,
    fallback: llm.fallback,
    authMode: auth.mode,
    rubricVersion: content.rubric.version,
    scenarios: content.scenarios.length,
  });
});

async function shutdown(signal: string): Promise<void> {
  log.info('server_shutdown', { signal });
  server.close();
  await store.close();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
