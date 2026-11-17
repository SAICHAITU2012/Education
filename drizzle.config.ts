import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: './src/server/pg/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
});
