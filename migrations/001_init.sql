CREATE TABLE IF NOT EXISTS links (
  code VARCHAR(32) PRIMARY KEY,
  target_url TEXT NOT NULL,
  click_count BIGINT NOT NULL DEFAULT 0 CHECK (click_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS click_events (
  id BIGSERIAL PRIMARY KEY,
  code VARCHAR(32) NOT NULL REFERENCES links(code) ON DELETE CASCADE,
  user_agent TEXT,
  clicked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_click_events_code_time
  ON click_events (code, clicked_at DESC);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key VARCHAR(128) PRIMARY KEY,
  request_hash VARCHAR(64) NOT NULL,
  response_code VARCHAR(32) NOT NULL REFERENCES links(code) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
