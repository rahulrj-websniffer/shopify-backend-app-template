import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { FakeShopify } from './helpers/fake-shopify.js';
import {
  Browser,
  SCOPES,
  SHOP,
  install,
  resetDatabase,
  signedQuery,
  sql,
  startApp,
  startFakeShopify,
  type TestApp,
} from './helpers/harness.js';

describe('install and authentication', () => {
  let fake: FakeShopify;
  let t: TestApp;

  before(async () => {
    fake = await startFakeShopify();
    t = await startApp();
  });
  after(async () => {
    await t.close();
    await fake.stop();
  });
  beforeEach(async () => {
    await resetDatabase();
  });

  it('shows an "open from admin" page with no Shopify parameters', async () => {
    const res = await new Browser(t.url).get('/');
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Open this app from your Shopify admin/);
  });

  it('installs a store: OAuth with expiring tokens, saves them, queues "installed", lands on /status', async () => {
    const browser = new Browser(t.url);
    const { authorize, callback } = await install(browser, fake);

    const location = new URL(authorize.headers.get('location')!);
    assert.equal(location.host, SHOP);
    assert.equal(location.pathname, '/admin/oauth/authorize');
    assert.equal(location.searchParams.get('client_id'), 'test-api-key');
    assert.equal(location.searchParams.get('redirect_uri'), 'http://app.test/auth/callback');
    // The library sends the compressed set (write_products implies read_products).
    assert.equal(location.searchParams.get('scope'), 'write_products');

    assert.equal(callback.status, 303);
    assert.equal(callback.headers.get('location'), '/status');
    assert.equal(fake.lastExpiringFlag, '1', 'callback must request expiring tokens');
    assert.ok(browser.cookies.has('app_session'));

    const rows = await sql('SELECT shop, scope FROM shopify_shop_tokens');
    assert.deepEqual(rows, [{ shop: SHOP, scope: SCOPES }]);
    const jobs = await sql<{ kind: string; shop: string; meta: { isNewInstall: boolean } }>('SELECT kind, shop, meta FROM jobs');
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]!.kind, 'installed');
    assert.equal(jobs[0]!.meta.isNewInstall, true);

    const status = await browser.get('/status');
    assert.equal(status.status, 200);
    assert.match(await status.text(), /Connected/);

    // Opening the app again goes straight to /status without OAuth.
    const reopen = await browser.get(`/?${signedQuery({ shop: SHOP })}`);
    assert.equal(reopen.status, 303);
    assert.equal(reopen.headers.get('location'), '/status');
  });

  it('rejects a bad HMAC on the App URL', async () => {
    const query = signedQuery({ shop: SHOP }).replace(/hmac=[0-9a-f]+/, `hmac=${'0'.repeat(64)}`);
    const res = await new Browser(t.url).get(`/?${query}`);
    assert.equal(res.status, 401);
    assert.doesNotMatch(await res.text(), /at \w+ \(/, 'no stack trace');
  });

  it('rejects an App URL signed with another secret', async () => {
    const res = await new Browser(t.url).get(`/?${signedQuery({ shop: SHOP }, 'other-secret')}`);
    assert.equal(res.status, 401);
  });

  it('rejects a bad shop domain', async () => {
    for (const shop of ['evil.com', 'test-store.myshopify.com.evil.com', 'admin.shopify.com/store/x', '-bad.myshopify.com']) {
      const res = await new Browser(t.url).get(`/?${signedQuery({ shop })}`);
      assert.equal(res.status, 400, shop);
    }
  });

  it('rejects a callback with the wrong state', async () => {
    const browser = new Browser(t.url);
    await browser.get(`/?${signedQuery({ shop: SHOP })}`);
    const code = fake.issueCode(SHOP, SCOPES);
    const res = await browser.get(`/auth/callback?${signedQuery({ code, shop: SHOP, state: 'not-the-state' })}`);
    assert.equal(res.status, 400);
    const body = await res.text();
    assert.match(body, /Try again/);
    assert.match(body, /admin\/apps\/test-api-key/);
    assert.equal((await sql('SELECT 1 FROM shopify_shop_tokens')).length, 0);
  });

  it('rejects a callback with a bad HMAC', async () => {
    const browser = new Browser(t.url);
    const start = await browser.get(`/?${signedQuery({ shop: SHOP })}`);
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const code = fake.issueCode(SHOP, SCOPES);
    const res = await browser.get(`/auth/callback?${signedQuery({ code, shop: SHOP, state }, 'wrong-secret')}`);
    assert.equal(res.status, 400);
    assert.equal((await sql('SELECT 1 FROM shopify_shop_tokens')).length, 0);
  });

  it('shows a retry page when the state cookie is missing', async () => {
    const res = await new Browser(t.url).get(`/auth/callback?${signedQuery({ code: 'x', shop: SHOP, state: 'y' })}`);
    assert.equal(res.status, 400);
    assert.match(await res.text(), /expired/);
  });

  it('shows an error page when Shopify refuses the code', async () => {
    const browser = new Browser(t.url);
    const start = await browser.get(`/?${signedQuery({ shop: SHOP })}`);
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const res = await browser.get(`/auth/callback?${signedQuery({ code: 'unknown-code', shop: SHOP, state })}`);
    assert.equal(res.status, 502);
    assert.match(await res.text(), /Try again/);
  });

  it('re-runs OAuth once when required scopes are missing, without looping', async () => {
    const browser = new Browser(t.url);
    await install(browser, fake, SHOP, 'read_products'); // merchant granted less than required

    const first = await browser.get(`/?${signedQuery({ shop: SHOP })}`);
    assert.equal(first.status, 302, 'missing scopes start OAuth again');
    assert.match(first.headers.get('location')!, /\/admin\/oauth\/authorize/);

    // Shopify again grants only read_products; reopening must not loop.
    const state = new URL(first.headers.get('location')!).searchParams.get('state')!;
    const code = fake.issueCode(SHOP, 'read_products');
    const cb = await browser.get(`/auth/callback?${signedQuery({ code, shop: SHOP, state })}`);
    assert.equal(cb.status, 303);
    const second = await browser.get(`/?${signedQuery({ shop: SHOP })}`);
    assert.equal(second.status, 303);
    assert.equal(second.headers.get('location'), '/status');
    const status = await (await browser.get('/status')).text();
    assert.match(status, /Permissions needed/);
    assert.match(status, /write_products/);

  });
});
