import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';

export function createPool(
  connectionString = process.env.DATABASE_URL ??
    'postgresql://linkvault:linkvault_dev@127.0.0.1:5432/linkvault',
  queryTimeoutMs = Number(process.env.DB_QUERY_TIMEOUT_MS ?? 5000),
): Pool {
  return new Pool({
    connectionString,
    max: 10,
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 30_000,
    query_timeout: queryTimeoutMs,
  });
}

export async function checkDbHealth(pool: Pool, timeoutMs = 2000): Promise<boolean> {
  try {
    await Promise.race([
      pool.query('SELECT 1'),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('DB health timeout')), timeoutMs),
      ),
    ]);
    return true;
  } catch {
    return false;
  }
}

export async function runMigrations(
  pool: Pool,
  migrationsDir = path.resolve(import.meta.dirname, '..', 'migrations'),
): Promise<string[]> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  const applied: string[] = [];
  for (const file of files) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query('SELECT 1 FROM schema_migrations WHERE id = $1', [file]);
      if ((existing.rowCount ?? 0) === 0) {
        const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (id) VALUES ($1)', [file]);
        applied.push(file);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
  return applied;
}
