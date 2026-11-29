import { createPool, runMigrations } from './db.js';

async function main(): Promise<void> {
  const pool = createPool();
  try {
    const applied = await runMigrations(pool);
    console.log(
      applied.length > 0
        ? `Applied migrations: ${applied.join(', ')}`
        : 'Migrations already up to date.',
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
