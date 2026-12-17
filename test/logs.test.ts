import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { GraphqlService } from '../src/graphql/graphql.service.js';
import { TokenService } from '../src/shopify/token.service.js';
import { WorkerService } from '../src/jobs/worker.service.js';
import type { FakeShopify } from './helpers/fake-shopify.js';
import {
  API_SECRET,
  Browser,
  KEY_A,
  SHOP,
  install,
  logLines,
  postWebhook,
  resetDatabase,
  sql,
  startApp,
  startFakeShopify,
  waitFor,
  type TestApp,
} from './helpers/harness.js';

describe('logs', () => {
  let fake: FakeShopify;
  let t: TestApp;

  before(async () => {
    await resetDatabase();
    fake = await startFakeShopify();
    t = await startApp({ LOG_LEVEL: 'debug' });
  });
  after(async () => {
    await t.app.get(WorkerService).stop();
    await t.close();
    await fake.stop();
  });

  it('contain no tokens, codes, HMAC values, state, cookies or webhook bodies after a full install', async () => {
    const start = logLines.length;
    const browser = new Browser(t.url);
    const { state, code, callbackQuery } = await install(browser, fake);
    // Use the store: refresh, GraphQL, status page, webhooks, a failed OAuth.
    await t.app.get(TokenService).renew(SHOP);
    await t.app.get(GraphqlService).request(SHOP, '{ shop { name } }');
    await browser.get('/status');
    await browser.get(`/auth/callback?${callbackQuery}`); // replay: rejected
    await postWebhook(t.url, { customer: { email: 'jane@example.com' }, secret_note: 'payload-marker-123' }, { topic: 'customers/redact' });
    await postWebhook(t.url, { id: 1 }, { topic: 'orders/create', secret: 'bad' });
    t.app.get(WorkerService).start();
    await waitFor(async () => (await sql("SELECT 1 FROM jobs WHERE status = 'pending'")).length === 0);

    const output = logLines.slice(start).join('\n');
    assert.ok(output.length > 0);
    const hmacs = [...callbackQuery.matchAll(/hmac=([0-9a-f]+)/g)].map((m) => m[1]!);
    const forbidden: [string, string][] = [
      ...fake.issuedSecrets.map((s): [string, string] => ['issued token or code', s]),
      ['OAuth state', state],
      ['OAuth code', code],
      ...hmacs.map((h): [string, string] => ['HMAC', h]),
      ['session cookie', browser.cookies.get('app_session')!],
      ['API secret', API_SECRET],
      ['encryption key', KEY_A],
      ['customer email', 'jane@example.com'],
      ['webhook body', 'payload-marker-123'],
    ];
    for (const [what, value] of forbidden) {
      assert.ok(!output.includes(value), `${what} found in logs`);
    }
    assert.doesNotMatch(output, /shpat_|shprt_/);
    assert.doesNotMatch(output, /[?&](hmac|code|state|shop|timestamp)=/, 'no query strings');

    // Every line is JSON with the expected context fields.
    const entries = logLines.slice(start).map((l) => JSON.parse(l) as Record<string, unknown>);
    const request = entries.find((e) => e.msg === 'request' && e.path === '/auth/callback');
    assert.ok(request?.requestId, 'request ID on access log');
    assert.ok(entries.some((e) => e.msg === 'OAuth completed' && e.shop === SHOP && e.requestId));
    assert.ok(entries.some((e) => e.msg === 'job succeeded' && e.jobId && e.shop === SHOP));
  });
});
