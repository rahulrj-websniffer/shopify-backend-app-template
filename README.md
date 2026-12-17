# Shopify NestJS backend template

A backend-only NestJS template for **public, non-embedded Shopify apps**. It:

- connects a merchant's store through OAuth (authorization code grant) with **expiring offline tokens**;
- stores the token pair encrypted (AES-256-GCM, rotatable keys) and refreshes it safely across any number of instances;
- receives every webhook, verifies it, stores it in PostgreSQL and processes it in a background worker with retries;
- handles `app/uninstalled` and the three mandatory privacy webhooks;
- gives your code an authenticated Admin GraphQL client by shop domain;
- serves a small server-rendered status page that merchants land on after install.

You add your logic in **one file**: [`src/app-hooks/app-hooks.ts`](src/app-hooks/app-hooks.ts).

Stack: Node 22+, TypeScript (strict, ESM), NestJS 12 + Express, `@shopify/shopify-api` 15, PostgreSQL via `pg` (plain SQL, no ORM), zod, helmet, express-rate-limit. No Redis: PostgreSQL provides the locks and the job queue.

---

## Quick start

### Local, with Docker

```bash
cp .env.example .env
npm ci && npm run secrets        # paste the three printed lines into .env
# fill in SHOPIFY_API_KEY / SHOPIFY_API_SECRET / APP_URL in .env
docker compose up --build        # PostgreSQL, migrations, then the app on :3000
curl localhost:3000/health/ready
```

### Against a development store, with the Shopify CLI

1. Create an app in the Partner Dashboard (or Dev Dashboard), then run `shopify app config link` in this folder; it writes the app's `client_id` into `shopify.app.toml`.
2. Start PostgreSQL with `docker compose up -d db` (published on `127.0.0.1:5432`; set `DB_PORT` to use another port) and set `DATABASE_URL=postgres://app:app@localhost:5432/app` in `.env`. Any other PostgreSQL works too.
3. Fill in the other settings in `.env` (`npm run secrets` for the keys). Leave `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET` and `APP_URL` to the CLI.
4. `shopify app dev`. The CLI starts a tunnel, updates the app URLs, and runs `npm run dev` (build, migrate, start) with `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SCOPES`, `HOST`/`APP_URL` and `PORT` set.
5. Open the install link the CLI prints, approve, and you land on `/status`.
6. `shopify app webhook trigger --topic app/uninstalled --address <tunnel>/webhooks/shopify` sends test webhooks (signed with your secret).

---

## How it works

| Route | Purpose |
| --- | --- |
| `GET /` | App URL. Checks the shop domain and Shopify's HMAC. Connected with all scopes → `/status`; otherwise starts OAuth. No Shopify parameters → "Open this app from your Shopify admin". |
| `GET /auth/callback` | Completes OAuth under the store's lock, saves the expiring token pair, queues an `installed` job, redirects to `/status`. Errors become a page with a retry link. |
| `GET /status` | Server-rendered status page. Requires the signed, HttpOnly, 30-minute cookie set by the two routes above. |
| `POST /webhooks/shopify` | All webhooks. Verifies HMAC on the raw body (401 if invalid), stores a job (deduplicated by `X-Shopify-Webhook-Id`), answers 200. 500 if the job can't be stored, so Shopify retries. |
| `GET /health/live`, `GET /health/ready` | Liveness; readiness checks the database and fails during shutdown. |

**Tokens.** [`TokenService`](src/shopify/token.service.ts) is the only code that touches tokens. Each refresh takes a per-store PostgreSQL advisory lock on a separate small pool (so lock waiters can't use up the query pool), re-reads the row, refreshes only if fewer than 5 minutes remain, and saves both new tokens before releasing the lock. A refresh answered with 401 deletes the dead tokens and throws `ShopNotConnectedError`, so reopening the app runs OAuth again; 429, 5xx and network errors keep the tokens and throw `ShopifyRetryableError`.

**Jobs.** The `jobs` table is the queue. Workers claim with `FOR UPDATE SKIP LOCKED` and a lease (`JOB_LEASE_SECONDS`) that is extended while the job runs; a crashed worker's job is claimed again when its lease expires. Failures retry with exponential backoff up to `JOB_MAX_ATTEMPTS`, then the job is marked `failed` and an error is logged. Payloads are erased as soon as a job succeeds; finished and failed rows are deleted after 30 days. Once a day exactly one maintenance job runs: it queues token renewals for stores whose refresh token has fewer than 30 days left and deletes old rows.

**Processes.** `RUN_WEB` and `RUN_WORKER` (both default `true`) let you run web and worker as separate deployments from the same image. A worker-only process still serves `/health/*`.

---

## Where to add your logic

Everything app-specific goes in [`src/app-hooks/app-hooks.ts`](src/app-hooks/app-hooks.ts):

| Hook | When it runs |
| --- | --- |
| `onInstalled` | After every successful OAuth (new install, reinstall, scope update). `isNewInstall` tells them apart. |
| `onUninstalled` | After `app/uninstalled`, once the tokens are deleted. Not called for a stale uninstall that predates a reinstall. |
| `onWebhook` | Every other subscribed topic. |
| `onCustomerDataRequest` | `customers/data_request`. Empty: fill in once you store customer data. |
| `onCustomerRedact` | `customers/redact`. Empty: fill in once you store customer data. |
| `onShopRedact` | `shop/redact`, after the template has already deleted its own data for the store. |

Rules: hooks **must be idempotent** (webhooks are redelivered and jobs are retried), **throw to retry**, never log payloads, and use `this.graphql` for API calls. To inject your own services, add them to [`src/app-hooks/providers.ts`](src/app-hooks/providers.ts).

### A query

```ts
const { data } = await this.graphql.request<{ shop: { name: string; plan: { displayName: string } } }>(
  shop,
  `query ShopInfo { shop { name plan { displayName } } }`,
);
```

### A mutation

```ts
import { assertNoUserErrors } from '../graphql/graphql.service.js';

const CREATE = `#graphql
  mutation CreateProduct($product: ProductCreateInput!) {
    productCreate(product: $product) {
      product { id }
      userErrors { field message }
    }
  }`;

const { data } = await this.graphql.request<{ productCreate: { product: { id: string } | null; userErrors: { field: string[]; message: string }[] } }>(
  shop, CREATE, { variables: { product: { title: 'Gift card' } } },
);
const { product } = assertNoUserErrors(data.productCreate, 'productCreate');
```

Mutations are **not** retried after a timeout or 5xx (they may have run); you get `MutationOutcomeUnknownError`. Pass `{ idempotent: true }` only for a mutation that is safe to repeat. Throttling (`THROTTLED`, 429) is always retried with the wait Shopify asks for.

### A new webhook topic

1. Subscribe in `shopify.app.toml` and the scope it needs:

   ```toml
   [[webhooks.subscriptions]]
   topics = ["products/update"]
   uri = "/webhooks/shopify"
   ```

2. Handle it in `onWebhook` (topics arrive normalised, e.g. `PRODUCTS_UPDATE`):

   ```ts
   override async onWebhook(event: WebhookEvent) {
     if (event.topic === 'PRODUCTS_UPDATE') {
       const product = event.payload as { id: number; title: string };
       await this.products.upsertFromShopify(event.shop, product); // idempotent
     }
   }
   ```

3. `shopify app deploy` to push the subscription.

---

## Settings

All settings are validated at startup ([`src/config/env.ts`](src/config/env.ts)); the process stops with a list of every problem. Values are never printed.

| Variable | Default | |
| --- | --- | --- |
| `APP_ENV` | from `NODE_ENV` | `development`, `staging` or `production`: see [Environments](#environments). |
| `LOG_LEVEL` | `debug` in development, else `info` | `debug`, `info`, `warn` or `error`. |
| `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET` | required | Client credentials. |
| `SHOPIFY_SCOPES` (or `SCOPES`) | required | Comma separated, matches `shopify.app.toml`. |
| `SHOPIFY_API_VERSION` | `2026-10` | Admin API version. |
| `APP_URL` (or `HOST`) | required | Public https origin, e.g. `https://app.example.com`. |
| `APP_NAME`, `APP_DESCRIPTION`, `SUPPORT_URL`, `PRIVACY_POLICY_URL` | required | Shown on the status page. |
| `DATABASE_URL` | required | `postgres://...` |
| `DATABASE_POOL_MAX` / `DATABASE_LOCK_POOL_MAX` | `10` / `5` | Query pool / advisory-lock pool per process. |
| `TOKEN_ENCRYPTION_KEYS` | required | `id:base64key[,id:base64key]` (32-byte keys). |
| `TOKEN_ENCRYPTION_PRIMARY_KEY_ID` | required | Key used for new writes. |
| `TOKEN_ENCRYPTION_LEGACY_KEY_ID` | — | Reads `v1` values from the original auth module. |
| `SESSION_SECRET` | required | ≥ 32 chars; signs the status cookie. |
| `TRUST_PROXY` | `false` | Express `trust proxy` (`true`, hop count, or subnets). Set it behind a load balancer so rate limits see client IPs. |
| `RUN_WEB` / `RUN_WORKER` | `true` / `true` | Which roles this process runs. |
| `WORKER_CONCURRENCY`, `WORKER_POLL_MS` | `4`, `1000` | |
| `JOB_MAX_ATTEMPTS`, `JOB_LEASE_SECONDS`, `JOB_RETRY_BASE_MS` | `8`, `300`, `5000` | Backoff is base × 2^(attempt−1), capped at 6 h. |
| `GRAPHQL_MAX_RETRIES`, `GRAPHQL_TIMEOUT_MS` | `4`, `30000` | |
| `INSTALL_RATE_LIMIT_PER_MINUTE` | `60` | Per IP on `/`, `/auth/callback`, `/status`. |
| `SHUTDOWN_TIMEOUT_MS` | `25000` | Hard exit if graceful shutdown takes longer. |
| `PORT`, `LOG_LEVEL`, `NODE_ENV` | `3000`, `info`, `production` | |

---

## Commands

```bash
npm run build          # compile to dist/
npm start              # run dist/main.js
npm run migrate        # apply migrations (safe from several instances at once; never run at startup)
npm run dev            # build + migrate + start with .env (what `shopify app dev` runs)
npm run lint           # ESLint (type-aware)
npm run typecheck
npm test               # needs PostgreSQL: TEST_DATABASE_URL, default postgres://postgres:postgres@127.0.0.1:55432/template_test
npm run secrets        # print fresh encryption key + session secret
npm run tokens:reencrypt   # after a key rotation
```

Test database for local runs:

```bash
docker run -d --name tpl-test-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=template_test -p 127.0.0.1:55432:5432 postgres:17-alpine
```

The tests use a real PostgreSQL and a fake Shopify server (`test/helpers/fake-shopify.ts`) that rotates tokens like the real one.

---

## Environments

The same code and the same image run everywhere; only the settings differ. Each environment is a separate app in the Partner Dashboard with its own database and secrets, so a mistake in one can never touch the stores, tokens or webhooks of another.

| | Development | Staging | Production |
|---|---|---|---|
| Runs | `shopify app dev` on your machine | your host | your host |
| Shopify app config | `shopify.app.toml` | `shopify.app.staging.toml` | `shopify.app.production.toml` |
| Installed on | your dev store | dev stores used for QA | merchants' stores |
| `APP_ENV` / `NODE_ENV` | `development` / `development` (set by `npm run dev`) | `staging` / `production` | `production` / `production` |
| `APP_URL` | the CLI tunnel (set by the CLI) | e.g. `https://staging.example.com` | e.g. `https://app.example.com` |
| `SHOPIFY_API_KEY` / `SECRET` | set by the CLI | the staging app's | the production app's |
| Settings come from | `.env` | the host's secret store | the host's secret store |
| `DATABASE_URL` | Compose `db` or local PostgreSQL | its own database | its own database, with backups |
| `TOKEN_ENCRYPTION_KEYS`, `SESSION_SECRET` | `npm run secrets` | `npm run secrets` (new) | `npm run secrets` (new, backed up) |
| `LOG_LEVEL` default | `debug` | `info` | `info` |
| `APP_NAME` (status page) | anything | e.g. `SyncApp (staging)` | `SyncApp` |

What `APP_ENV` changes:

- Every log line carries `"env"`, so one log sink can hold all three.
- The default `LOG_LEVEL`.
- Staging and production refuse to start unless `NODE_ENV=production`; production also refuses a development tunnel (`*.trycloudflare.com`, ngrok) as `APP_URL`; both warn if `TRUST_PROXY=false`.

Everything else is the same code path, so what passes in staging behaves the same in production. Release by promoting the same image (or commit) from staging to production, running `npm run migrate` against each database first.

`npm test` checks every `shopify.app*.toml`: webhook subscriptions, the `/auth/callback` redirect, `embedded = false`, the same scopes in each, and no two sharing a `client_id`.

## Deploying

Staging and production are deployed the same way; follow these steps once for each, with that environment's own values. Docker Compose is for local work only.

### 1. The Shopify app

1. Partner Dashboard > Apps > Create app > **Create app manually**, named e.g. "SyncApp Staging".
2. In `shopify.app.staging.toml` (or `shopify.app.production.toml`), paste its client ID into `client_id` and replace the example domain in `application_url` and `redirect_urls` with the environment's `APP_URL`.
3. Do this before running any `shopify` command with `--config staging`: while `client_id` is empty the CLI starts `shopify app config link`, which rewrites the file from the dashboard and drops the webhook subscriptions.

### 2. The database

Use a managed PostgreSQL (RDS, Cloud SQL, Neon, Supabase, your host's own) with backups enabled. Connect over TLS by adding `sslmode=verify-full` to `DATABASE_URL`; if the provider's certificate is signed by its own CA (RDS, Cloud SQL), download the CA bundle and add `&sslrootcert=/path/to/ca.pem`. Size `DATABASE_POOL_MAX + DATABASE_LOCK_POOL_MAX` per instance, times the number of instances, below the server's connection limit.

### 3. Settings

Set every variable in `.env.example` in the host's secret store; the app refuses to start and lists what is missing or invalid.

- `APP_ENV=staging` or `production`, `NODE_ENV=production`, `APP_URL` = the environment's origin, `SHOPIFY_API_KEY` and `SHOPIFY_API_SECRET` from that environment's app, `SHOPIFY_SCOPES` = the scopes in its `shopify.app.<env>.toml`.
- Fresh secrets from `npm run secrets` for each environment: never reuse them across environments. **Back up `TOKEN_ENCRYPTION_KEYS` outside the host**: without them the stored tokens cannot be decrypted and every store must reinstall.
- `TRUST_PROXY=1` behind one load balancer or platform router (almost every host); the app logs a warning at startup if it is `false` in production.
- `APP_NAME`, `SUPPORT_URL` and `PRIVACY_POLICY_URL` are shown to merchants.

### 4. Run it

With a container platform, build the `Dockerfile` (multi-stage, non-root `node` user, `HEALTHCHECK`). Without containers: `npm ci && npm run build && npm prune --omit=dev`, then `npm start`.

- Run `npm run migrate` (in the image: `node dist/db/migrate.js`) once before each release starts, as the platform's release or pre-deploy command. It is safe if two run at once.
- Point health checks at `/health/ready` and allow at least `SHUTDOWN_TIMEOUT_MS` between SIGTERM and SIGKILL.
- Keep at least one worker running at all times. Platforms that scale to zero or sleep idle apps leave webhooks unprocessed: turn that off.
- One process with `RUN_WEB=true` and `RUN_WORKER=true` is enough to start. To scale, run web instances with `RUN_WORKER=false` and worker instances with `RUN_WEB=false`; the jobs table and advisory locks make any number of each safe. The install rate limit is counted per instance.

### 5. Release to Shopify

```bash
shopify app deploy --config staging      # or --config production
```

This pushes the URLs, scopes and webhook subscriptions. Install the app on a development store from that app's distribution link and check `/status` and an uninstall. `shopify app webhook trigger` can send test deliveries of the compliance topics to `<APP_URL>/webhooks/shopify`. Then set up the alerts in [docs/operations.md](docs/operations.md) and work through [docs/app-store-checklist.md](docs/app-store-checklist.md).

If your platform serves the app under a path prefix, add it to the callback path, the redirects and the app config; the template assumes it is served at the root of its origin.

## Upgrading from `nestjs-shopify-auth-v2`

The table `shopify_shop_tokens` keeps its name and columns, and `001_init.sql` creates it only if it doesn't exist, so `npm run migrate` works on the old database and just adds the `jobs` table. Existing `v1.` token values keep working: add the old key to `TOKEN_ENCRYPTION_KEYS` under an ID, set `TOKEN_ENCRYPTION_LEGACY_KEY_ID` to that ID and `TOKEN_ENCRYPTION_PRIMARY_KEY_ID` to a new key, then run `npm run tokens:reencrypt`. The old `/shopify/*` routes are replaced by `/`, `/auth/callback` and `/webhooks/shopify`: update `shopify.app.toml` and run `shopify app deploy`.
