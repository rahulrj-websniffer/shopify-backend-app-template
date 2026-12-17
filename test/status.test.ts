import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { FakeShopify } from './helpers/fake-shopify.js';
import { Browser, SHOP, install, resetDatabase, sql, startApp, startFakeShopify, type TestApp } from './helpers/harness.js';

const SESSION_SECRET = 'test-session-secret-that-is-long-enough-1234';

function forge(payload: object, secret = SESSION_SECRET): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

describe('status page', () => {
  let fake: FakeShopify;
  let t: TestApp;
  let browser: Browser;

  before(async () => {
    fake = await startFakeShopify();
    t = await startApp({
      APP_NAME: '<script>alert("name")</script>',
      APP_DESCRIPTION: 'Syncs "things" & <b>stuff</b>',
      SUPPORT_URL: 'https://example.com/support?a=1&b="2"',
    });
  });
  after(async () => {
    await t.close();
    await fake.stop();
  });
  beforeEach(async () => {
    await resetDatabase();
    fake.resetGraphql();
    browser = new Browser(t.url);
    await install(browser, fake);
  });

  const status = (cookie: string) => fetch(`${t.url}/status`, { headers: { cookie: `app_session=${cookie}` } });

  it("can't be opened without a valid cookie", async () => {
    assert.equal((await fetch(`${t.url}/status`)).status, 401);
    const good = browser.cookies.get('app_session')!;
    assert.equal((await status(good)).status, 200);
    assert.equal((await status(good.slice(0, -2) + 'xx')).status, 401, 'tampered signature');
    assert.equal((await status(forge({ s: SHOP, p: 'session', e: Math.floor(Date.now() / 1000) + 600 }, 'wrong-secret-wrong-secret-wrong-secret'))).status, 401);
    assert.equal((await status(forge({ s: SHOP, p: 'session', e: Math.floor(Date.now() / 1000) - 1 }))).status, 401, 'expired');
    assert.equal((await status(forge({ s: SHOP, p: 'scope-retry', e: Math.floor(Date.now() / 1000) + 600 }))).status, 401, 'wrong purpose');
    assert.equal((await status(forge({ s: 'evil.com', p: 'session', e: Math.floor(Date.now() / 1000) + 600 }))).status, 401, 'bad shop');
    const body = await (await fetch(`${t.url}/status`)).text();
    assert.doesNotMatch(body, new RegExp(SHOP));
  });

  it('sets a short-lived HttpOnly SameSite cookie only after a verified request', async () => {
    const res = await new Browser(t.url).get('/');
    assert.equal(res.headers.getSetCookie().length, 0, 'no cookie for an unsigned visit');
    const fresh = new Browser(t.url);
    const { callback } = await install(fresh, fake, 'fresh-store.myshopify.com');
    const cookie = callback.headers.getSetCookie().find((c) => c.startsWith('app_session='))!;
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Lax/i);
    const maxAge = Number(/Max-Age=(\d+)/i.exec(cookie)![1]);
    assert.ok(maxAge > 0 && maxAge <= 3600, `Max-Age ${maxAge}`);
  });

  it('escapes all output', async () => {
    fake.onGraphql(() => ({ status: 200, body: { data: { shop: { name: '<img src=x onerror=alert(1)>' } } } }));
    const html = await (await browser.get('/status')).text();
    assert.ok(!html.includes('<script>alert'), 'app name escaped');
    assert.ok(!html.includes('<img src=x'), 'shop name escaped');
    assert.ok(!html.includes('<b>stuff</b>'));
    assert.match(html, /&lt;script&gt;alert\(&quot;name&quot;\)&lt;\/script&gt;/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(html, /href="https:\/\/example\.com\/support\?a=1&amp;b=%222%22"/);
  });

  it('shows the connected state with store, scopes, support and privacy links', async () => {
    const html = await (await browser.get('/status')).text();
    assert.match(html, /Connected/);
    assert.match(html, /Fake Store \(test-store\.myshopify\.com\)/);
    assert.match(html, /write_products/);
    assert.match(html, /Syncs &quot;things&quot; &amp; &lt;b&gt;stuff&lt;\/b&gt;/);
    assert.match(html, /Privacy policy/);
    assert.match(html, /Support/);
  });

  it('shows the disconnected state with a reconnect link', async () => {
    await sql('DELETE FROM shopify_shop_tokens');
    const html = await (await browser.get('/status')).text();
    assert.match(html, /Not connected/);
    assert.match(html, /admin\/apps\/test-api-key/);
  });

  it('shows "unable to check" when Shopify is unavailable', async () => {
    fake.onGraphql(() => ({ status: 503, body: { errors: 'down' } }));
    const res = await browser.get('/status');
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Unable to check/);
  });

  it('sends a strict content security policy and no-store', async () => {
    const res = await browser.get('/status');
    const csp = res.headers.get('content-security-policy')!;
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-powered-by'), null);
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  });
});
