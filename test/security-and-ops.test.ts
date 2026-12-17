import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ConfigError, loadConfig } from '../src/config/env.js';
import { Database } from '../src/db/database.js';
import { migrate } from '../src/db/migrate.js';
import { DATABASE_URL, postWebhook, resetDatabase, signedQuery, sql, startApp, testEnv, type TestApp } from './helpers/harness.js';

describe('configuration', () => {
  it('accepts a valid environment and the variables shopify app dev provides', () => {
    const env = testEnv();
    delete env.SHOPIFY_SCOPES;
    delete env.APP_URL;
    const config = loadConfig({ ...env, SCOPES: 'read_orders', HOST: 'https://abc.trycloudflare.com', BACKEND_PORT: '4567' });
    assert.deepEqual(config.shopify.scopes, ['read_orders']);
    assert.equal(config.shopify.appUrl.host, 'abc.trycloudflare.com');
    assert.equal(config.port, 4567);
  });

  it('stops with a clear message listing every problem, without echoing values', () => {
    const env = testEnv({ TOKEN_ENCRYPTION_KEYS: 'a:dG9vLXNob3J0', SESSION_SECRET: 'short', NODE_ENV: 'production', APP_URL: 'http://app.example.com/path' });
    delete env.SHOPIFY_API_SECRET;
    try {
      loadConfig(env);
      assert.fail('expected ConfigError');
    } catch (error) {
      assert.ok(error instanceof ConfigError);
      const text = error.message;
      assert.match(text, /SHOPIFY_API_SECRET/);
      assert.match(text, /TOKEN_ENCRYPTION_KEYS: key "a" must be 32 bytes/);
      assert.match(text, /SESSION_SECRET/);
      assert.match(text, /APP_URL: must use https/);
      assert.match(text, /APP_URL: must be an origin/);
      assert.ok(!text.includes('dG9vLXNob3J0'));
    }
  });

  it('derives APP_ENV and the log level from NODE_ENV unless they are set', () => {
    assert.equal(loadConfig(testEnv({ LOG_LEVEL: '' })).appEnv, 'development');
    assert.equal(loadConfig(testEnv({ LOG_LEVEL: '' })).logLevel, 'debug');
    const prod = loadConfig(testEnv({ NODE_ENV: 'production', APP_URL: 'https://app.example.com', LOG_LEVEL: '' }));
    assert.equal(prod.appEnv, 'production');
    assert.equal(prod.logLevel, 'info');
    const staging = loadConfig(testEnv({ NODE_ENV: 'production', APP_ENV: 'staging', APP_URL: 'https://staging.example.com' }));
    assert.equal(staging.appEnv, 'staging');
  });

  it('refuses staging or production settings that belong to development', () => {
    assert.throws(() => loadConfig(testEnv({ APP_ENV: 'staging', NODE_ENV: 'development', APP_URL: 'https://s.example.com' })), /NODE_ENV: must be production when APP_ENV is staging/);
    assert.throws(() => loadConfig(testEnv({ APP_ENV: 'qa' })), /APP_ENV: must be development, staging or production/);
    assert.throws(
      () => loadConfig(testEnv({ NODE_ENV: 'production', APP_URL: 'https://abc-def.trycloudflare.com' })),
      /APP_URL: is a development tunnel/,
    );
    // A tunnel is fine in development and staging.
    assert.equal(loadConfig(testEnv({ NODE_ENV: 'development', APP_URL: 'https://abc-def.trycloudflare.com' })).appEnv, 'development');
  });

  it('rejects a primary key ID that is not in the keyring', () => {
    assert.throws(() => loadConfig(testEnv({ TOKEN_ENCRYPTION_PRIMARY_KEY_ID: 'zz' })), /TOKEN_ENCRYPTION_PRIMARY_KEY_ID/);
  });
});

describe('migrations', () => {
  it('are safe to run from several instances at once', async () => {
    const client = await import('pg');
    const c = new client.default.Client({ connectionString: DATABASE_URL });
    await c.connect();
    await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await c.end();
    const results = await Promise.all([migrate(DATABASE_URL), migrate(DATABASE_URL), migrate(DATABASE_URL)]);
    assert.deepEqual(results.map((r) => r.length).sort(), [0, 0, 1]);
    assert.equal((await sql('SELECT * FROM schema_migrations')).length, 1);
  });
});

describe('security and operations', () => {
  let t: TestApp;

  before(async () => {
    await resetDatabase();
    t = await startApp({ INSTALL_RATE_LIMIT_PER_MINUTE: '5' });
  });
  after(async () => {
    await t.close();
  });

  it('rate-limits install routes but not webhooks or health checks', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await fetch(`${t.url}/?${signedQuery({ shop: 'x.myshopify.com' })}`, { redirect: 'manual' })).status);
    assert.ok(statuses.slice(0, 5).every((s) => s !== 429));
    assert.equal(statuses[6], 429);
    for (let i = 0; i < 10; i++) {
      assert.equal((await fetch(`${t.url}/health/live`)).status, 200);
      assert.notEqual((await postWebhook(t.url, { i }, { topic: 'products/update' })).status, 429);
    }
  });

  it('reports liveness and readiness', async () => {
    const live = await fetch(`${t.url}/health/live`);
    assert.equal(live.status, 200);
    const ready = await fetch(`${t.url}/health/ready`);
    assert.equal(ready.status, 200);
    assert.ok(ready.headers.get('x-request-id'));
  });

  it('readiness fails when the database is unreachable', async () => {
    const broken = await startApp({ DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:1/none' });
    try {
      const res = await fetch(`${broken.url}/health/ready`);
      assert.equal(res.status, 503);
      // An unknown route is a plain page, not a stack trace.
      const missing = await fetch(`${broken.url}/nope`);
      assert.equal(missing.status, 404);
      assert.doesNotMatch(await missing.text(), /at \w+ \(|Error:/);
    } finally {
      await broken.close();
    }
  });

  it('survives an idle database connection being killed', async () => {
    const db = t.app.get(Database);
    await db.query('SELECT 1');
    await sql("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'app' AND pid <> pg_backend_pid()");
    await new Promise((r) => setTimeout(r, 200));
    // Process still alive; the next query gets a fresh connection.
    assert.equal((await db.query<{ ok: number }>('SELECT 1 AS ok')).rows[0]!.ok, 1);
  });

  it('assigns or keeps a request ID', async () => {
    const res = await fetch(`${t.url}/health/live`, { headers: { 'x-request-id': 'abc-123' } });
    assert.equal(res.headers.get('x-request-id'), 'abc-123');
    const bad = await fetch(`${t.url}/health/live`, { headers: { 'x-request-id': '<script>' } });
    assert.notEqual(bad.headers.get('x-request-id'), '<script>');
  });

  it('web-only and worker-only processes expose the right routes', async () => {
    const workerOnly = await startApp({ RUN_WEB: 'false', RUN_WORKER: 'false' }).catch((e: unknown) => e);
    assert.ok(workerOnly instanceof ConfigError, 'both off is rejected');
    const w = await startApp({ RUN_WEB: 'false', RUN_WORKER: 'true' });
    try {
      assert.equal((await fetch(`${w.url}/health/live`)).status, 200);
      assert.equal((await fetch(`${w.url}/`)).status, 404);
      assert.equal((await postWebhook(w.url, {}, { topic: 'products/update' })).status, 404);
    } finally {
      await w.close();
    }
  });
});
