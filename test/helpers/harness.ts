import { createHmac, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import pg from 'pg';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Type } from '@nestjs/common';
import { createApp } from '../../src/app.factory.js';
import type { AppHooks } from '../../src/app-hooks/app-hooks.js';
import { configureLogging } from '../../src/common/logger.js';
import { loadConfig, type AppConfig } from '../../src/config/env.js';
import { migrate } from '../../src/db/migrate.js';
import { FakeShopify } from './fake-shopify.js';

export const DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55432/template_test';
export const API_KEY = 'test-api-key';
export const API_SECRET = 'test-api-secret-0123456789';
export const SCOPES = 'read_products,write_products';
export const KEY_A = randomBytes(32).toString('base64');
export const KEY_B = randomBytes(32).toString('base64');
export const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

/** Every log line written during the test run. */
export const logLines: string[] = [];
configureLogging({
  sink: (line) => {
    logLines.push(line);
    if (process.env.LOG_TESTS) process.stdout.write(`${line}\n`);
  },
});

export function testEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    LOG_LEVEL: 'debug',
    SHOPIFY_API_KEY: API_KEY,
    SHOPIFY_API_SECRET: API_SECRET,
    SHOPIFY_SCOPES: SCOPES,
    APP_URL: 'http://app.test',
    APP_NAME: 'Test App',
    APP_DESCRIPTION: 'Keeps test stores in sync.',
    SUPPORT_URL: 'https://example.com/support',
    PRIVACY_POLICY_URL: 'https://example.com/privacy',
    DATABASE_URL,
    TOKEN_ENCRYPTION_KEYS: `a:${KEY_A}`,
    TOKEN_ENCRYPTION_PRIMARY_KEY_ID: 'a',
    SESSION_SECRET: 'test-session-secret-that-is-long-enough-1234',
    RUN_WORKER: 'false',
    WORKER_POLL_MS: '50',
    JOB_RETRY_BASE_MS: '20',
    JOB_LEASE_SECONDS: '5',
    INSTALL_RATE_LIMIT_PER_MINUTE: '10000',
    ...overrides,
  };
}

export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig(testEnv(overrides));
}

export async function resetDatabase(): Promise<void> {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  } finally {
    await client.end();
  }
  await migrate(DATABASE_URL);
}

export async function sql<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<R[]> {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    return (await client.query<R>(text, values)).rows;
  } finally {
    await client.end();
  }
}

export interface TestApp {
  app: NestExpressApplication;
  url: string;
  config: AppConfig;
  close(): Promise<void>;
}

export async function startApp(
  overrides: Record<string, string> = {},
  options: { hooks?: Type<AppHooks>; listen?: boolean } = {},
): Promise<TestApp> {
  const config = testConfig(overrides);
  const app = await createApp(config, options.hooks ? { hooks: options.hooks } : {});
  let url = '';
  if (options.listen !== false) {
    await app.listen(0, '127.0.0.1');
    url = `http://127.0.0.1:${((app.getHttpServer() satisfies Server).address() as AddressInfo).port}`;
  } else {
    await app.init();
  }
  return { app, url, config, close: () => app.close() };
}

export async function startFakeShopify(): Promise<FakeShopify> {
  const fake = new FakeShopify(API_KEY, API_SECRET);
  await fake.start();
  return fake;
}

/** Builds a query string signed the way Shopify signs App URL and callback requests. */
export function signedQuery(params: Record<string, string>, secret = API_SECRET): string {
  const withTs = { timestamp: String(Math.floor(Date.now() / 1000)), ...params };
  const sorted = new URLSearchParams(Object.entries(withTs).sort(([a], [b]) => a.localeCompare(b)));
  const message = sorted.toString().replace(/\+/g, '%20');
  const hmac = createHmac('sha256', secret).update(message).digest('hex');
  sorted.append('hmac', hmac);
  return sorted.toString();
}

/** A browser: keeps cookies, doesn't follow redirects. */
export class Browser {
  readonly cookies = new Map<string, string>();

  constructor(private readonly base: string) {}

  async get(path: string, headers: Record<string, string> = {}): Promise<Response> {
    const res = await fetch(new URL(path, this.base), {
      redirect: 'manual',
      headers: { 'user-agent': BROWSER_UA, cookie: this.cookieHeader(), ...headers },
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(';');
      const eq = pair!.indexOf('=');
      const name = pair!.slice(0, eq).trim();
      const value = pair!.slice(eq + 1).trim();
      const expired = attrs.some((a) => /expires=thu, 01 jan 1970/i.test(a.trim()) || /max-age=0\b/i.test(a.trim()));
      if (expired || value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return res;
  }

  private cookieHeader(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

export const SHOP = 'test-store.myshopify.com';

/** Runs the full install: App URL -> Shopify authorize -> callback -> /status. */
export async function install(
  browser: Browser,
  fake: FakeShopify,
  shop = SHOP,
  scope = SCOPES,
): Promise<{ authorize: Response; callback: Response; state: string; code: string; callbackQuery: string }> {
  const authorize = await browser.get(`/?${signedQuery({ shop })}`);
  if (authorize.status !== 302) throw new Error(`expected OAuth redirect, got ${authorize.status}`);
  const location = new URL(authorize.headers.get('location')!);
  const state = location.searchParams.get('state')!;
  const code = fake.issueCode(shop, scope);
  const callbackQuery = signedQuery({ code, shop, state, host: Buffer.from(`admin.shopify.com/store/${shop.split('.')[0]}`).toString('base64url') });
  const callback = await browser.get(`/auth/callback?${callbackQuery}`);
  return { authorize, callback, state, code, callbackQuery };
}

export function webhookHeaders(
  body: string,
  opts: { topic: string; shop?: string; webhookId?: string; triggeredAt?: Date; secret?: string; eventId?: string },
): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-shopify-topic': opts.topic,
    'x-shopify-hmac-sha256': createHmac('sha256', opts.secret ?? API_SECRET).update(body).digest('base64'),
    'x-shopify-shop-domain': opts.shop ?? SHOP,
    'x-shopify-api-version': '2026-10',
    'x-shopify-webhook-id': opts.webhookId ?? `wh-${randomBytes(6).toString('hex')}`,
    'x-shopify-event-id': opts.eventId ?? `ev-${randomBytes(6).toString('hex')}`,
    'x-shopify-triggered-at': (opts.triggeredAt ?? new Date()).toISOString(),
  };
}

export async function postWebhook(
  base: string,
  payload: unknown,
  opts: Parameters<typeof webhookHeaders>[1],
): Promise<Response> {
  const body = JSON.stringify(payload);
  return fetch(`${base}/webhooks/shopify`, { method: 'POST', headers: webhookHeaders(body, opts), body });
}

export async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs = 10_000, what = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Marks the stored access token as about to expire, forcing a refresh on next use. */
export async function expireAccessToken(shop = SHOP): Promise<void> {
  await sql("UPDATE shopify_shop_tokens SET access_token_expires = now() - interval '1 minute' WHERE shop = $1", [shop]);
}
