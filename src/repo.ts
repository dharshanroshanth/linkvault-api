import crypto from 'node:crypto';
import type { Pool } from 'pg';
import { hashCreateRequest } from './validation.js';

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

export interface LinkRecord {
  code: string;
  targetUrl: string;
  clickCount: number;
  createdAt: string;
}

export interface LinkStats extends LinkRecord {
  recentClicks: Array<{ userAgent: string | null; clickedAt: string }>;
}

const CODE_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function randomShortCode(length = 7): string {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += CODE_ALPHABET[(bytes[i] ?? 0) % CODE_ALPHABET.length];
  }
  return out;
}

function isPgUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505';
}

export class LinkRepository {
  constructor(private readonly pool: Pool) {}

  async createLink(input: {
    targetUrl: string;
    alias?: string;
    idempotencyKey?: string;
  }): Promise<{ link: LinkRecord; replayed: boolean }> {
    const client = await this.pool.connect();
    const requestHash = hashCreateRequest(input.targetUrl, input.alias);

    try {
      await client.query('BEGIN');

      if (input.idempotencyKey) {
        // Serialize concurrent retries sharing the same Idempotency-Key inside this txn.
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [input.idempotencyKey]);
        const existingKey = await client.query<{ request_hash: string; response_code: string }>(
          'SELECT request_hash, response_code FROM idempotency_keys WHERE key = $1',
          [input.idempotencyKey],
        );
        const found = existingKey.rows[0];
        if (found) {
          if (found.request_hash !== requestHash) {
            throw new ConflictError('Idempotency-Key reused with a different request payload.');
          }
          const linkRow = await client.query<{
            code: string;
            target_url: string;
            click_count: string;
            created_at: Date;
          }>('SELECT code, target_url, click_count, created_at FROM links WHERE code = $1', [
            found.response_code,
          ]);
          await client.query('COMMIT');
          const r = linkRow.rows[0]!;
          return {
            link: {
              code: r.code,
              targetUrl: r.target_url,
              clickCount: Number(r.click_count),
              createdAt: r.created_at.toISOString(),
            },
            replayed: true,
          };
        }
      }

      let created: LinkRecord | null = null;
      const maxAttempts = input.alias ? 1 : 5;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const candidate = input.alias ?? randomShortCode();
        await client.query('SAVEPOINT insert_link');
        try {
          const res = await client.query<{
            code: string;
            target_url: string;
            click_count: string;
            created_at: Date;
          }>(
            `INSERT INTO links (code, target_url) VALUES ($1, $2)
             RETURNING code, target_url, click_count, created_at`,
            [candidate, input.targetUrl],
          );
          await client.query('RELEASE SAVEPOINT insert_link');
          const row = res.rows[0]!;
          created = {
            code: row.code,
            targetUrl: row.target_url,
            clickCount: Number(row.click_count),
            createdAt: row.created_at.toISOString(),
          };
          break;
        } catch (err) {
          await client.query('ROLLBACK TO SAVEPOINT insert_link');
          if (isPgUniqueViolation(err)) {
            if (input.alias) {
              throw new ConflictError(`Alias '${input.alias}' is already in use.`);
            }
            continue;
          }
          throw err;
        }
      }

      if (!created) {
        throw new Error('Failed to generate a unique short code after retries.');
      }

      if (input.idempotencyKey) {
        await client.query(
          `INSERT INTO idempotency_keys (key, request_hash, response_code)
           VALUES ($1, $2, $3)`,
          [input.idempotencyKey, requestHash, created.code],
        );
      }

      await client.query('COMMIT');
      return { link: created, replayed: false };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async recordClick(code: string, userAgent?: string): Promise<string | null> {
    const ua = userAgent ? userAgent.slice(0, 256) : null;
    const res = await this.pool.query<{ target_url: string }>(
      `WITH upd AS (
         UPDATE links
         SET click_count = click_count + 1
         WHERE code = $1
         RETURNING code, target_url
       ),
       ins AS (
         INSERT INTO click_events (code, user_agent)
         SELECT code, $2 FROM upd
       )
       SELECT target_url FROM upd`,
      [code, ua],
    );
    return res.rows[0]?.target_url ?? null;
  }

  async getStats(code: string): Promise<LinkStats | null> {
    const linkRes = await this.pool.query<{
      code: string;
      target_url: string;
      click_count: string;
      created_at: Date;
    }>('SELECT code, target_url, click_count, created_at FROM links WHERE code = $1', [code]);
    const row = linkRes.rows[0];
    if (!row) return null;

    const clicksRes = await this.pool.query<{ user_agent: string | null; clicked_at: Date }>(
      `SELECT user_agent, clicked_at
       FROM click_events
       WHERE code = $1
       ORDER BY clicked_at DESC, id DESC
       LIMIT 10`,
      [code],
    );

    return {
      code: row.code,
      targetUrl: row.target_url,
      clickCount: Number(row.click_count),
      createdAt: row.created_at.toISOString(),
      recentClicks: clicksRes.rows.map((c) => ({
        userAgent: c.user_agent,
        clickedAt: c.clicked_at.toISOString(),
      })),
    };
  }

  async deleteLink(code: string): Promise<boolean> {
    const res = await this.pool.query('DELETE FROM links WHERE code = $1', [code]);
    return (res.rowCount ?? 0) > 0;
  }
}
