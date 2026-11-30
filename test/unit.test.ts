import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import {
  CodeParamSchema,
  CreateLinkBodySchema,
  ValidationError,
  hashCreateRequest,
  parseIdempotencyKey,
  validateSafeTargetUrl,
} from '../src/validation.js';

describe('validation & SSRF guards', () => {
  it('accepts valid http/https URLs and normalizes them', () => {
    expect(validateSafeTargetUrl('https://github.com/dharshanroshanth/ts-rag')).toBe(
      'https://github.com/dharshanroshanth/ts-rag',
    );
    expect(validateSafeTargetUrl('http://example.com/path?a=1')).toBe('http://example.com/path?a=1');
  });

  it('rejects unsafe schemes and private/loopback hosts', () => {
    for (const bad of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,hi',
      'http://localhost:3000',
      'http://127.0.0.1:8080',
      'http://10.0.0.1/admin',
      'http://192.168.1.1',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]:5432',
      'not-a-url',
    ]) {
      expect(() => validateSafeTargetUrl(bad)).toThrow(ValidationError);
    }
  });

  it('validates aliases, reserved names, and idempotency keys', () => {
    expect(CreateLinkBodySchema.parse({ url: 'https://example.com', alias: 'my_link-1' }).alias).toBe(
      'my_link-1',
    );
    expect(() => CreateLinkBodySchema.parse({ url: 'https://example.com', alias: 'health' })).toThrow();
    expect(() => CreateLinkBodySchema.parse({ url: 'https://example.com', alias: 'ab' })).toThrow();
    expect(() => CodeParamSchema.parse('bad code!')).toThrow();
    expect(parseIdempotencyKey('key-123')).toBe('key-123');
    expect(() => parseIdempotencyKey('x'.repeat(129))).toThrow(ValidationError);
    expect(hashCreateRequest('https://a.com', 'x')).toBe(hashCreateRequest('https://a.com', 'x'));
    expect(hashCreateRequest('https://a.com', 'x')).not.toBe(hashCreateRequest('https://b.com', 'x'));
  });

  it('returns 503 on /health when DB query fails and includes security headers', async () => {
    const fakePool = {
      query: async () => {
        throw new Error('ECONNREFUSED');
      },
    } as never;
    const app = buildApp({ pool: fakePool, logger: false });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'degraded', db: 'down' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    await app.close();
  });

  it('requires ADMIN_API_TOKEN on DELETE /links/:code and rate-limits excessive writes', async () => {
    const fakePool = { query: async () => ({ rows: [] }) } as never;

    const disabledApp = buildApp({ pool: fakePool, logger: false, adminToken: '' });
    const disabledRes = await disabledApp.inject({ method: 'DELETE', url: '/links/abc123' });
    expect(disabledRes.statusCode).toBe(503);
    await disabledApp.close();

    const authedApp = buildApp({
      pool: fakePool,
      logger: false,
      adminToken: 'super-secret-admin-token',
      rateLimit: { windowMs: 60_000, maxWriteRequests: 2 },
    });

    const unauth = await authedApp.inject({ method: 'DELETE', url: '/links/abc123' });
    expect(unauth.statusCode).toBe(401);

    const wrong = await authedApp.inject({
      method: 'DELETE',
      url: '/links/abc123',
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(wrong.statusCode).toBe(401);

    const limited = await authedApp.inject({
      method: 'DELETE',
      url: '/links/abc123',
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
    await authedApp.close();
  });
});
