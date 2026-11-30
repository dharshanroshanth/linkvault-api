import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createPool, runMigrations } from '../src/db.js';

const DB_URL =
  process.env.DATABASE_URL ?? 'postgresql://linkvault:linkvault_dev@127.0.0.1:5432/linkvault';

const ADMIN_TOKEN = 'integration-admin-secret-token';

describe('LinkVault PostgreSQL integration', () => {
  const pool = createPool(DB_URL);
  const app = buildApp({ pool, logger: false, adminToken: ADMIN_TOKEN });

  beforeAll(async () => {
    await runMigrations(pool);
    // Re-running migrations must be a clean no-op.
    const secondRun = await runMigrations(pool);
    expect(secondRun).toEqual([]);
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE links RESTART IDENTITY CASCADE');
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('GET /health returns 200 ok when Postgres is reachable', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', db: 'up' });
  });

  it('creates link, redirects, counts 25 concurrent clicks atomically, and deletes cleanly', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/links',
      payload: { url: 'https://example.com/docs', alias: 'docs-1' },
    });
    expect(createRes.statusCode).toBe(201);
    expect(createRes.json().code).toBe('docs-1');

    // Fire 25 concurrent redirects — atomic SQL UPDATE must lose 0 clicks.
    const redirects = await Promise.all(
      Array.from({ length: 25 }, () =>
        app.inject({
          method: 'GET',
          url: '/docs-1',
          headers: { 'user-agent': 'vitest-load-probe' },
        }),
      ),
    );
    for (const r of redirects) {
      expect(r.statusCode).toBe(302);
      expect(r.headers.location).toBe('https://example.com/docs');
    }

    const statsRes = await app.inject({ method: 'GET', url: '/links/docs-1/stats' });
    expect(statsRes.statusCode).toBe(200);
    const stats = statsRes.json();
    expect(stats.clickCount).toBe(25);
    expect(stats.recentClicks).toHaveLength(10);

    const unauthDel = await app.inject({ method: 'DELETE', url: '/links/docs-1' });
    expect(unauthDel.statusCode).toBe(401);

    const delRes = await app.inject({
      method: 'DELETE',
      url: '/links/docs-1',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(delRes.statusCode).toBe(204);

    const afterDel = await app.inject({ method: 'GET', url: '/docs-1' });
    expect(afterDel.statusCode).toBe(404);
  });

  it('enforces Idempotency-Key under 20 concurrent requests and rejects mismatched payload with 409', async () => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        app.inject({
          method: 'POST',
          url: '/links',
          headers: { 'idempotency-key': 'idem-concurrent-1' },
          payload: { url: 'https://github.com/dharshanroshanth/ts-rag' },
        }),
      ),
    );
    const codes = new Set(responses.map((r) => r.json().code));
    expect(codes.size).toBe(1);
    expect(responses.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.statusCode === 200)).toHaveLength(19);

    const mismatch = await app.inject({
      method: 'POST',
      url: '/links',
      headers: { 'idempotency-key': 'idem-concurrent-1' },
      payload: { url: 'https://example.com/different' },
    });
    expect(mismatch.statusCode).toBe(409);
  });

  it('rejects duplicate custom alias with 409 and SSRF URL with 400', async () => {
    const first = await app.inject({
      method: 'POST',
      url: '/links',
      payload: { url: 'https://example.com/a', alias: 'taken1' },
    });
    expect(first.statusCode).toBe(201);

    const dup = await app.inject({
      method: 'POST',
      url: '/links',
      payload: { url: 'https://example.com/b', alias: 'taken1' },
    });
    expect(dup.statusCode).toBe(409);

    const ssrf = await app.inject({
      method: 'POST',
      url: '/links',
      payload: { url: 'http://127.0.0.1:5432/secret' },
    });
    expect(ssrf.statusCode).toBe(400);
  });
});
