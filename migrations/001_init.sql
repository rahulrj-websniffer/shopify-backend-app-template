-- Store connections. Tokens are AES-256-GCM encrypted by TokenCipher; the
-- database never sees them in clear text. IF NOT EXISTS: a database set up by
-- the original nestjs-shopify-auth-v2 schema.sql already has this table.
CREATE TABLE IF NOT EXISTS shopify_shop_tokens (
  shop                  text        PRIMARY KEY,
  access_token_enc      text        NOT NULL,
  access_token_expires  timestamptz NOT NULL,
  refresh_token_enc     text        NOT NULL,
  refresh_token_expires timestamptz NOT NULL,
  scope                 text        NOT NULL DEFAULT '',
  installed_at          timestamptz NOT NULL,
  updated_at            timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS shopify_shop_tokens_refresh_expires_idx
  ON shopify_shop_tokens (refresh_token_expires);

-- Background jobs: webhook deliveries, install follow-ups and maintenance.
CREATE TABLE jobs (
  id            bigserial   PRIMARY KEY,
  kind          text        NOT NULL,
  topic         text,
  shop          text,
  dedupe_key    text        NOT NULL UNIQUE,
  payload       jsonb,
  meta          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  triggered_at  timestamptz,
  status        text        NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'running', 'succeeded', 'failed')),
  attempts      integer     NOT NULL DEFAULT 0,
  max_attempts  integer     NOT NULL,
  run_at        timestamptz NOT NULL DEFAULT now(),
  locked_until  timestamptz,
  lock_token    uuid,
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);

CREATE INDEX jobs_pending_idx  ON jobs (run_at, id) WHERE status = 'pending';
CREATE INDEX jobs_running_idx  ON jobs (locked_until) WHERE status = 'running';
CREATE INDEX jobs_finished_idx ON jobs (finished_at) WHERE status IN ('succeeded', 'failed');
CREATE INDEX jobs_shop_idx     ON jobs (shop);
