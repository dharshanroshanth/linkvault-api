# RFC-002: LinkVault — Reliable URL Shortener & Click Analytics API

## Goal
Build a small, rock-solid **Stage 2** backend service in TypeScript + PostgreSQL + Docker demonstrating real production habits: SQL migrations, strict input validation, SSRF-safe URL checks, idempotent writes, DB health probes, real PostgreSQL integration tests, `k6` smoke load test, and GitHub Actions CI.

## API Contract
- `GET /health` → Runs `SELECT 1` with bounded timeout (`2s`). Returns `200 { status: "ok", db: "up" }` or `503 { status: "degraded", db: "down" }`.
- `POST /links` → Body `{ url: string, alias?: string }`, optional `Idempotency-Key` header.
  - Validates `http:` / `https:` URL (max 2048 chars), blocks unsafe schemes (`javascript:`, `file:`, `data:`) and private/loopback/link-local hosts (`127.0.0.1`, `localhost`, `10.x`, `192.168.x`, `169.254.x`).
  - Optional `alias`: `^[a-zA-Z0-9_-]{3,32}$` (reserved words `health`, `links`, `metrics` rejected with `400`).
  - Idempotency: Replaying the same `Idempotency-Key` + identical body returns the existing `200` record without creating a duplicate. Reusing a key with a *different* body returns `409 Conflict`.
  - Returns `201 { code, shortPath, targetUrl, createdAt }`.
- `GET /:code` → Atomically increments `clicks` + logs click event (`referrer`, `user_agent` truncated) and returns `302 Location: <targetUrl>` (or `404` if missing/deleted).
- `GET /links/:code/stats` → Returns `{ code, targetUrl, clickCount, createdAt, recentClicks }` (`404` if missing).
- `DELETE /links/:code` → Soft- or hard-deletes link (`204 No Content` or `404`).

## Database Schema (PostgreSQL)
- `schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ)`
- `links (code VARCHAR(32) PRIMARY KEY, target_url TEXT NOT NULL, click_count BIGINT NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`
- `click_events (id BIGSERIAL PRIMARY KEY, code VARCHAR(32) NOT NULL REFERENCES links(code) ON DELETE CASCADE, user_agent TEXT, clicked_at TIMESTAMPTZ NOT NULL DEFAULT now())`
- `idempotency_keys (key VARCHAR(128) PRIMARY KEY, request_hash TEXT NOT NULL, response_code VARCHAR(32) NOT NULL REFERENCES links(code) ON DELETE CASCADE, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`

## Failure Modes & Edge Cases
1. **Database unreachable:** `/health` returns `503`; server startup retries DB readiness cleanly before listening or exits non-zero cleanly if misconfigured.
2. **Duplicate alias / random code collision:** Unique constraint `23505` returns `409 Conflict` for user-chosen aliases and retries random code generation up to 5 times.
3. **Concurrent clicks on `GET /:code`:** Single atomic SQL `UPDATE links SET click_count = click_count + 1 WHERE code = $1 RETURNING target_url` — zero lost increments under concurrency.
4. **Concurrent identical `POST /links` with same `Idempotency-Key`:** Transactional `INSERT ... ON CONFLICT (key) DO NOTHING` + hash comparison prevents race-condition duplicates.
