import { buildApp } from './app.js';
import { createPool, runMigrations } from './db.js';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';

const pool = createPool();
const app = buildApp({ pool });

async function shutdown(signal: string): Promise<void> {
  app.log.info(`Received ${signal}, shutting down...`);
  await app.close();
  await pool.end();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

async function start(): Promise<void> {
  await runMigrations(pool);
  await app.listen({ port, host });
}

start().catch(async (err) => {
  app.log.error(err);
  await pool.end();
  process.exit(1);
});
