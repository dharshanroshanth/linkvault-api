import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { ZodError } from 'zod';
import { checkDbHealth } from './db.js';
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
}

export function buildApp({ pool, logger = true }: AppOptions): FastifyInstance {
  const app = Fastify({ logger });
  const repo = new LinkRepository(pool);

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
