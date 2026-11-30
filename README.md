# linkvault-api

Production-style **URL Shortener & Click Analytics REST API** built with **TypeScript, Fastify, Zod, PostgreSQL 18, Docker Compose, and `k6`**.

## Architecture & Guarantees
- **SQL Migrations (`migrations/001_init.sql`):** Tracked in `schema_migrations` inside transactions.
- **SSRF & Input Validation (`src/validation.ts`):** Strict Zod schemas, `http/https`-only URLs, blocks loopback/private/link-local IPs (`127.0.0.1`, `localhost`, `10.x`, `169.254.x`, `::1`), and reserved aliases.
- **Concurrent Idempotency (`src/repo.ts`):** `Idempotency-Key` protected by `pg_advisory_xact_lock` + request SHA-256 hash (`200` replay on match, `409 Conflict` on payload mismatch).
- **Security Hardening:** Bearer/admin token guard (`ADMIN_API_TOKEN` + SHA-256 `timingSafeEqual`) on `DELETE /links/:code`, per-IP fixed-window write rate limiting (`RATE_LIMIT_WRITE_MAX`), 16 KB JSON body cap, and `nosniff`/`DENY` HTTP headers.
- **Atomic Click Analytics:** Single-statement PostgreSQL CTE updates `click_count` and logs `click_events` with zero lost increments under concurrency.
- **Health Probe:** `GET /health` runs a `2s`-bounded `SELECT 1` (`200` up / `503` degraded).

## Quick Start (Docker Compose)

```powershell
cp .env.example .env
docker compose up --build
```

## Local Development & Tests

```powershell
pnpm install
pnpm build
pnpm run test:unit   # Fast unit + SSRF + degraded /health tests
pnpm run test:int    # Real PostgreSQL concurrency & idempotency integration tests
k6 run test/load.k6.js  # Optional 20-VU load & latency SLA check (p95 < 200ms)
```
