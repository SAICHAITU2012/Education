import { resolve } from 'node:path';
import { getContentPack } from '../content/index.js';
import { createLlmClient, readLlmEnv } from '../llm/index.js';
import { createApp } from './app.js';
import { createAuthContext } from './auth/index.js';
import { loadEnvFile } from './env.js';
import { log } from './logger.js';
import { createStorageFromEnv } from './storage-factory.js';

loadEnvFile();

const port = Number.parseInt(process.env.PORT ?? '8787', 10);
const content = await getContentPack();
const llm = createLlmClient(readLlmEnv());
const auth = await createAuthContext();
const { store, description: storageDescription } = await createStorageFromEnv();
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
