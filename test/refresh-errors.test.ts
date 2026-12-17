import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { ShopNotConnectedError, ShopifyRetryableError } from '../src/shopify/errors.js';
import { TokenService } from '../src/shopify/token.service.js';
import type { FakeShopify } from './helpers/fake-shopify.js';
import {
  Browser,
  SHOP,
  expireAccessToken,
  install,
  resetDatabase,
  signedQuery,
  sql,
  startApp,
  startFakeShopify,
  type TestApp,
} from './helpers/harness.js';

describe('refresh failures', () => {
  let fake: FakeShopify;
  let t: TestApp;
  let tokens: TokenService;
  let browser: Browser;

  before(async () => {
    fake = await startFakeShopify();
    t = await startApp();
    tokens = t.app.get(TokenService);
  });
  after(async () => {
    await t.close();
    await fake.stop();
  });
  beforeEach(async () => {
    await resetDatabase();
    fake.refreshFailure = null;
    browser = new Browser(t.url);
    await install(browser, fake);
    await expireAccessToken();
  });

  const storedRow = () => sql<{ access_token_enc: string; refresh_token_enc: string }>('SELECT access_token_enc, refresh_token_enc FROM shopify_shop_tokens');

  it('401: deletes the dead tokens, throws ShopNotConnectedError, and reopening reconnects', async () => {
    fake.refreshFailure = 401;
    await assert.rejects(tokens.graphqlClient(SHOP), ShopNotConnectedError);
    assert.equal((await storedRow()).length, 0);

    // The status page now says disconnected.
    const status = await (await browser.get('/status')).text();
    assert.match(status, /Not connected/);

    // Reopening the app from the admin starts OAuth and reconnects.
    fake.refreshFailure = null;
    const reopen = await install(browser, fake);
    assert.equal(reopen.callback.status, 303);
    assert.equal((await storedRow()).length, 1);
    const { client } = await tokens.graphqlClient(SHOP);
    assert.ok(client);
    assert.match(await (await browser.get('/status')).text(), /Connected/);
    // Reconnect after a 401 is a re-install from the template's point of view.
    const installs = await sql<{ meta: { isNewInstall: boolean } }>("SELECT meta FROM jobs WHERE kind = 'installed' ORDER BY id");
    assert.deepEqual(installs.map((r) => r.meta.isNewInstall), [true, true]);
  });

  for (const status of [429, 503] as const) {
    it(`${status}: keeps the tokens and throws a retryable error`, async () => {
      const before = await storedRow();
      fake.refreshFailure = status;
      const error = await tokens.graphqlClient(SHOP).then(
        () => null,
        (e: unknown) => e,
      );
      assert.ok(error instanceof ShopifyRetryableError, String(error));
      if (status === 429) assert.equal(error.retryAfterMs, 2000);
      assert.deepEqual(await storedRow(), before, 'tokens untouched');

      // Once Shopify recovers the same refresh token works.
      fake.refreshFailure = null;
      await tokens.graphqlClient(SHOP);
      assert.notDeepEqual(await storedRow(), before);
    });
  }

  it('network failure: keeps the tokens and throws a retryable error', async () => {
    const before = await storedRow();
    await fake.stop();
    try {
      await assert.rejects(tokens.graphqlClient(SHOP), ShopifyRetryableError);
      assert.deepEqual(await storedRow(), before);
    } finally {
      await fake.start();
    }
    await tokens.graphqlClient(SHOP);
  });

  it('an App URL visit after a 401 starts OAuth instead of showing /status', async () => {
    fake.refreshFailure = 401;
    await assert.rejects(tokens.renew(SHOP), ShopNotConnectedError);
    const res = await browser.get(`/?${signedQuery({ shop: SHOP })}`);
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location')!, /oauth\/authorize/);
  });
});
