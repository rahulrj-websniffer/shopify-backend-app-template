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

## Deploying

1. Build the image: `docker build -t my-app .` (multi-stage, runs as the non-root `node` user, has a `HEALTHCHECK`).
2. Provision PostgreSQL 14+.
3. Before each release, run migrations once: `docker run --rm -e DATABASE_URL=... my-app node dist/db/migrate.js`.
4. Run the web process(es) with `RUN_WORKER=false` behind HTTPS, and one or more workers with `RUN_WEB=false`, or a single process with both. Point load-balancer health checks at `/health/ready`. Allow at least `SHUTDOWN_TIMEOUT_MS` for SIGTERM.
5. Set `APP_URL`, `application_url` and `[auth] redirect_urls` in `shopify.app.toml` to the production URL, then `shopify app deploy`.
6. Set up the alerts in [docs/operations.md](docs/operations.md) and work through [docs/app-store-checklist.md](docs/app-store-checklist.md).

If your platform puts the app under a path prefix, add it to the callback path, the redirects and `shopify.app.toml`; the template assumes it is served at the root of its origin.

## Upgrading from `nestjs-shopify-auth-v2`

The table `shopify_shop_tokens` keeps its name and columns, and `001_init.sql` creates it only if it doesn't exist, so `npm run migrate` works on the old database and just adds the `jobs` table. Existing `v1.` token values keep working: add the old key to `TOKEN_ENCRYPTION_KEYS` under an ID, set `TOKEN_ENCRYPTION_LEGACY_KEY_ID` to that ID and `TOKEN_ENCRYPTION_PRIMARY_KEY_ID` to a new key, then run `npm run tokens:reencrypt`. The old `/shopify/*` routes are replaced by `/`, `/auth/callback` and `/webhooks/shopify`: update `shopify.app.toml` and run `shopify app deploy`.
