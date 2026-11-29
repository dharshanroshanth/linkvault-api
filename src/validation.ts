import crypto from 'node:crypto';
import net from 'node:net';
import { z } from 'zod';

export const RESERVED_CODES = new Set(['health', 'links', 'metrics', 'docs', 'favicon.ico']);
export const CODE_REGEX = /^[a-zA-Z0-9_-]{3,32}$/;

function isPrivateOrLoopbackIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const a = parts[0] ?? 0;
    const b = parts[1] ?? 0;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  if (net.isIPv6(ip)) {
    const low = ip.toLowerCase();
    return (
      low === '::1' ||
      low === '::' ||
      low.startsWith('fe80:') ||
      low.startsWith('fc') ||
      low.startsWith('fd') ||
      low.startsWith('::ffff:127.') ||
      low.startsWith('::ffff:10.') ||
      low.startsWith('::ffff:192.168.')
    );
  }
  return false;
}

export function validateSafeTargetUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ValidationError('Invalid URL format.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ValidationError('Only http:// and https:// URLs are allowed.');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    isPrivateOrLoopbackIp(host)
  ) {
    throw new ValidationError('Private, loopback, or local hostnames are not allowed.');
  }
  return parsed.toString();
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export const CreateLinkBodySchema = z.object({
  url: z.string().trim().min(1, 'url is required').max(2048, 'url exceeds 2048 chars'),
  alias: z
    .string()
    .trim()
    .regex(CODE_REGEX, 'alias must be 3-32 alphanumeric, _ or - characters')
    .refine((val) => !RESERVED_CODES.has(val.toLowerCase()), 'alias is reserved')
    .optional(),
});

export const CodeParamSchema = z
  .string()
  .trim()
  .regex(CODE_REGEX, 'Invalid short code format.');

export function parseIdempotencyKey(header: unknown): string | undefined {
  if (header === undefined || header === null || header === '') return undefined;
  if (typeof header !== 'string' || header.length > 128) {
    throw new ValidationError('Idempotency-Key must be a string up to 128 characters.');
  }
  return header.trim() || undefined;
}

export function hashCreateRequest(url: string, alias?: string): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ url, alias: alias ?? null }))
    .digest('hex');
}
