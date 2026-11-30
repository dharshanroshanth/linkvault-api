import crypto from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { ZodError } from 'zod';
import { checkDbHealth } from './db.js';
import { FixedWindowRateLimiter } from './rate-limit.js';
import { ConflictError, LinkRepository } from './repo.js';
import {
  CodeParamSchema,
  CreateLinkBodySchema,
  ValidationError,
  parseIdempotencyKey,
  validateSafeTargetUrl,
} from './validation.js';

export interface AppOptions {
  pool: Pool;
  logger?: boolean;
  adminToken?: string;
  rateLimit?: {
    windowMs: number;
    maxWriteRequests: number;
  };
}

function timingSafeTokenMatch(provided: string, expected: string): boolean {
  const providedHash = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const expectedHash = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(providedHash, expectedHash);
}

function extractAdminToken(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  const headerToken = req.headers['x-admin-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  return null;
}

export function buildApp({ pool, logger = true, adminToken, rateLimit }: AppOptions): FastifyInstance {
  const app = Fastify({ logger, bodyLimit: 16 * 1024 });
  const repo = new LinkRepository(pool);
  const configuredAdminToken = adminToken ?? process.env.ADMIN_API_TOKEN ?? '';
  const defaultMaxWrites = Number(process.env.RATE_LIMIT_WRITE_MAX ?? 60);
  const writeLimiter = new FixedWindowRateLimiter(
    rateLimit?.windowMs ?? 60_000,
    rateLimit?.maxWriteRequests ?? (Number.isFinite(defaultMaxWrites) ? defaultMaxWrites : 60),
  );

  function enforceWriteRateLimit(req: FastifyRequest, reply: FastifyReply): boolean {
    const decision = writeLimiter.check(`${req.ip}:${req.method}`);
    reply.header('X-RateLimit-Remaining', String(decision.remaining));
    if (!decision.allowed) {
      reply.header('Retry-After', String(decision.retryAfterSeconds));
      void reply.status(429).send({
        error: 'rate_limited',
        message: 'Too many write requests. Please retry shortly.',
      });
      return false;
    }
    return true;
  }

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    if (reply.statusCode !== 302 && !reply.hasHeader('Cache-Control')) {
      reply.header('Cache-Control', 'no-store');
    }
    return payload;
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({
        error: 'validation_error',
        message: err.issues.map((i) => i.message).join('; '),
      });
    }
    if (err instanceof ValidationError) {
      return reply.status(400).send({ error: 'validation_error', message: err.message });
    }
    if (err instanceof ConflictError) {
      return reply.status(409).send({ error: 'conflict', message: err.message });
    }
    app.log.error(err);
    return reply.status(500).send({ error: 'internal_error', message: 'Unexpected server error.' });
  });

  app.get('/health', async (_req, reply) => {
    const dbUp = await checkDbHealth(pool);
    if (!dbUp) {
      return reply.status(503).send({ status: 'degraded', db: 'down' });
    }
    return reply.status(200).send({ status: 'ok', db: 'up' });
  });

  app.post('/links', async (req, reply) => {
    if (!enforceWriteRateLimit(req, reply)) return;
    const body = CreateLinkBodySchema.parse(req.body);
    const targetUrl = validateSafeTargetUrl(body.url);
    const idempotencyKey = parseIdempotencyKey(req.headers['idempotency-key']);

    const { link, replayed } = await repo.createLink({
      targetUrl,
      alias: body.alias,
      idempotencyKey,
    });

    return reply.status(replayed ? 200 : 201).send({
      code: link.code,
      shortPath: `/${link.code}`,
      targetUrl: link.targetUrl,
      createdAt: link.createdAt,
      replayed,
    });
  });

  app.get<{ Params: { code: string } }>('/links/:code/stats', async (req, reply) => {
    const code = CodeParamSchema.parse(req.params.code);
    const stats = await repo.getStats(code);
    if (!stats) {
      return reply.status(404).send({ error: 'not_found', message: 'Short link not found.' });
    }
    return reply.status(200).send(stats);
  });

  app.delete<{ Params: { code: string } }>('/links/:code', async (req, reply) => {
    if (!enforceWriteRateLimit(req, reply)) return;
    if (!configuredAdminToken) {
      return reply.status(503).send({
        error: 'admin_disabled',
        message: 'ADMIN_API_TOKEN must be configured to delete links.',
      });
    }
    const providedToken = extractAdminToken(req);
    if (!providedToken || !timingSafeTokenMatch(providedToken, configuredAdminToken)) {
      return reply.status(401).send({
        error: 'unauthorized',
        message: 'Valid admin bearer token is required.',
      });
    }

    const code = CodeParamSchema.parse(req.params.code);
    const deleted = await repo.deleteLink(code);
    if (!deleted) {
      return reply.status(404).send({ error: 'not_found', message: 'Short link not found.' });
    }
    return reply.status(204).send();
  });

  app.get<{ Params: { code: string } }>('/:code', async (req, reply) => {
    const code = CodeParamSchema.parse(req.params.code);
    const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined;
    const targetUrl = await repo.recordClick(code, ua);
    if (!targetUrl) {
      return reply.status(404).send({ error: 'not_found', message: 'Short link not found.' });
    }
    return reply.redirect(targetUrl, 302);
  });

  return app;
}
