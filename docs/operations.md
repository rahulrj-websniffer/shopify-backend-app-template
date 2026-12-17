# Operations

## Logs

Every line on stdout is one JSON object: `time`, `level`, `scope`, `msg`, and, where known, `requestId`, `shop` and `jobId`. The logger drops keys that can carry secrets or customer data (`token`, `secret`, `cookie`, `hmac`, `code`, `state`, `payload`, `body`, `query`, `email`, `customer`, …) and scrubs strings of token-shaped values, query strings and email addresses. Shopify library messages are reduced to their text (the library attaches OAuth state to some of them). The access log records method, path (no query string), status and duration.

## Alerts to set up

| Signal | Where | Why |
| --- | --- | --- |
| `level=error` and `msg="job failed permanently"` | logs | A webhook or hook ran out of retries. Includes `jobId`, `topic`, `shop`. |
| `msg="could not store webhook; asking Shopify to retry"` | logs | Database trouble at ingestion. Shopify retries 8 times over 4 hours, then (for API-created subscriptions) deletes the subscription. |
| `msg="refresh token rejected; store disconnected"` | logs (warn) | A store lost its connection. A spike means revoked credentials or a bug. |
| `msg="token refresh failed; tokens kept"` repeated for the same shop | logs (warn) | Shopify errors or rate limits on refresh. |
| Readiness failing (`/health/ready` 503) | load balancer | Database unreachable. |
| Oldest pending job | SQL below | Workers stopped or can't keep up. |
| `count(*) WHERE status='failed'` growing | SQL below | |
| `msg="unhandled error"` / `msg="idle database connection error"` | logs | Bugs; connection churn. |

```sql
-- Backlog: age of the oldest due job (alert if > 10 minutes)
SELECT now() - min(run_at) AS oldest_due FROM jobs WHERE status = 'pending' AND run_at <= now();
-- Jobs whose lease ran out (a worker died or hangs)
SELECT count(*) FROM jobs WHERE status = 'running' AND locked_until < now();
-- Failed in the last day, by topic
SELECT kind, topic, count(*) FROM jobs WHERE status = 'failed' AND finished_at > now() - interval '1 day' GROUP BY 1, 2;
-- Stores whose refresh token expires within 7 days (the daily renewal should have caught them)
SELECT shop, refresh_token_expires FROM shopify_shop_tokens WHERE refresh_token_expires < now() + interval '7 days';
```

## Failed jobs

A job is `failed` after `JOB_MAX_ATTEMPTS` attempts; `last_error` has the reason (scrubbed). Its payload is kept so the job can be replayed, and the row is deleted 30 days after it finished.

```sql
SELECT id, kind, topic, shop, attempts, last_error, finished_at FROM jobs WHERE status = 'failed' ORDER BY finished_at DESC LIMIT 50;
```

After fixing the cause, requeue it (hooks are idempotent, so a replay is safe):

```sql
UPDATE jobs SET status = 'pending', attempts = 0, run_at = now(), finished_at = NULL, last_error = NULL WHERE id = $1;
```

A failed `shop/redact` must be fixed and replayed: the privacy deadline is 30 days. The template's own data for the store is deleted before the hook runs, so only your hook's part is outstanding.

## Disconnected stores

A store is disconnected when its refresh was answered with 401 (app uninstalled, credentials revoked, or the refresh token expired after 90 days without use). The template deletes its tokens; `TokenService` then throws `ShopNotConnectedError` for it, and jobs that need the API for that store should treat that as final (the built-in token renewal does). The status page shows "Not connected" with a link back to the Shopify admin; the merchant reconnects by opening the app, which runs OAuth again and fires `onInstalled`.

Nothing for you to do unless many stores disconnect at once: then check whether `SHOPIFY_API_SECRET` changed, whether the daily maintenance job is running (`SELECT * FROM jobs WHERE kind = 'maintenance' ORDER BY id DESC LIMIT 3`), and the refresh warnings in the logs.

## Key rotation

Token values are stored as `v2.<keyId>.<iv>.<tag>.<ciphertext>`. Keys are only ever added, made primary, then removed once unused:

1. Generate a key: `openssl rand -base64 32`.
2. Add it with a new ID and make it primary, keeping the old one:
   `TOKEN_ENCRYPTION_KEYS=k2024:OLD...,k2025:NEW...` and `TOKEN_ENCRYPTION_PRIMARY_KEY_ID=k2025`. Deploy everywhere. New writes use `k2025`, old values still decrypt with `k2024`. No downtime.
3. Re-encrypt existing rows: `npm run tokens:reencrypt` (or `docker run --rm --env-file prod.env my-app node dist/scripts/reencrypt-tokens.js`). It takes each store's lock, so it is safe while the app runs. Refreshes also rewrite rows over time.
4. Check nothing uses the old key:
   `SELECT count(*) FROM shopify_shop_tokens WHERE access_token_enc NOT LIKE 'v2.k2025.%' OR refresh_token_enc NOT LIKE 'v2.k2025.%';` → 0.
5. Remove `k2024` from `TOKEN_ENCRYPTION_KEYS` and deploy.

If a key leaks, do the same immediately, and also consider every stored token exposed: rotate `SHOPIFY_API_SECRET` in the Partner Dashboard (which invalidates the tokens), so stores reconnect on their next visit.

`SESSION_SECRET` can be changed at any time; merchants with an open status page just need to reopen the app.

## Upgrading the Shopify API version

Shopify releases a version every quarter and supports each for at least 12 months.

1. Upgrade `@shopify/shopify-api` if the new version isn't in its `ApiVersion` enum (`npm i -E @shopify/shopify-api@latest`, then run the tests).
2. Read the release notes for breaking changes to the queries, mutations and webhook payloads you use.
3. Set `SHOPIFY_API_VERSION` and `[webhooks] api_version` in `shopify.app.toml` to the new version together; webhook payloads follow the TOML value.
4. Run the tests, try the app on a development store, deploy the code, then `shopify app deploy`.

`X-Shopify-API-Version` of each webhook is kept in job metadata while the job runs, which helps if payloads change shape mid-rollout.

## Scaling notes

- Each process opens up to `DATABASE_POOL_MAX + DATABASE_LOCK_POOL_MAX` connections (plus one per migration run). Size PostgreSQL's `max_connections` for all replicas.
- Advisory locks are transaction-scoped, so a PgBouncer in transaction mode works.
- More `WORKER_CONCURRENCY` or more worker replicas both work; `SKIP LOCKED` keeps them from colliding.
