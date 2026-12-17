import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { JobsRepository } from '../src/jobs/jobs.repository.js';
import { WorkerService } from '../src/jobs/worker.service.js';
import type { FakeShopify } from './helpers/fake-shopify.js';
import {
  Browser,
  SHOP,
  install,
  logLines,
  postWebhook,
  resetDatabase,
  sql,
  startApp,
  startFakeShopify,
  waitFor,
  webhookHeaders,
  type TestApp,
} from './helpers/harness.js';
import { RecordingHooks } from './helpers/recording-hooks.js';

interface JobRow {
  id: string;
  status: string;
  attempts: number;
  payload: unknown;
  last_error: string | null;
  topic: string;
}

describe('webhooks and jobs', () => {
  let fake: FakeShopify;
  let t: TestApp;
  let worker: WorkerService;

  before(async () => {
    fake = await startFakeShopify();
    t = await startApp({ JOB_MAX_ATTEMPTS: '3' }, { hooks: RecordingHooks });
    worker = t.app.get(WorkerService);
  });
  after(async () => {
    await worker.stop();
    await t.close();
    await fake.stop();
  });
  beforeEach(async () => {
    await worker.stop();
    await resetDatabase();
    RecordingHooks.reset();
  });

  const jobs = () => sql<JobRow>("SELECT id, status, attempts, payload, last_error, topic FROM jobs WHERE kind = 'webhook' ORDER BY id");

  it('rejects an invalid signature with 401 and stores nothing', async () => {
    const res = await postWebhook(t.url, { id: 1 }, { topic: 'products/update', secret: 'wrong-secret' });
    assert.equal(res.status, 401);
    const body = JSON.stringify({ id: 1 });
    const headers = webhookHeaders(body, { topic: 'products/update' });
    delete (headers as Record<string, string | undefined>)['x-shopify-hmac-sha256'];
    const missing = await fetch(`${t.url}/webhooks/shopify`, { method: 'POST', headers, body });
    assert.equal(missing.status, 401);
    // Signed body, but the body was changed in transit.
    const tampered = await fetch(`${t.url}/webhooks/shopify`, {
      method: 'POST',
      headers: webhookHeaders(body, { topic: 'products/update' }),
      body: JSON.stringify({ id: 2 }),
    });
    assert.equal(tampered.status, 401);
    assert.equal((await jobs()).length, 0);
  });

  it('stores a valid webhook and answers 200, taking topic/shop/id from the validated result', async () => {
    const res = await postWebhook(t.url, { id: 7 }, { topic: 'products/update', webhookId: 'wh-1', eventId: 'ev-1' });
    assert.equal(res.status, 200);
    const [row] = await sql<{ topic: string; shop: string; dedupe_key: string; meta: Record<string, string> }>('SELECT topic, shop, dedupe_key, meta FROM jobs');
    assert.equal(row!.topic, 'PRODUCTS_UPDATE');
    assert.equal(row!.shop, SHOP);
    assert.equal(row!.dedupe_key, 'webhook:wh-1');
    assert.equal(row!.meta.eventId, 'ev-1');
  });

  it('drops duplicate deliveries', async () => {
    for (let i = 0; i < 3; i++) {
      const res = await postWebhook(t.url, { id: 7 }, { topic: 'products/update', webhookId: 'wh-dup' });
      assert.equal(res.status, 200);
    }
    assert.equal((await jobs()).length, 1);
    worker.start();
    await waitFor(async () => (await jobs())[0]?.status === 'succeeded');
    assert.equal(RecordingHooks.calls.filter((c) => c.hook === 'onWebhook').length, 1);
  });

  it('answers 500 when the webhook cannot be saved, so Shopify retries', async () => {
    await sql('ALTER TABLE jobs RENAME TO jobs_unavailable');
    try {
      const res = await postWebhook(t.url, { id: 1 }, { topic: 'products/update' });
      assert.equal(res.status, 500);
    } finally {
      await sql('ALTER TABLE jobs_unavailable RENAME TO jobs');
    }
  });

  it('erases the payload once the job succeeds', async () => {
    await postWebhook(t.url, { id: 9, email: 'customer@example.com' }, { topic: 'orders/create' });
    worker.start();
    await waitFor(async () => (await jobs())[0]?.status === 'succeeded');
    const [row] = await sql<{ payload: unknown; meta: unknown }>('SELECT payload, meta FROM jobs');
    assert.equal(row!.payload, null);
    assert.deepEqual(row!.meta, {});
    const call = RecordingHooks.calls.find((c) => c.hook === 'onWebhook')!;
    assert.deepEqual((call.data as { payload: unknown }).payload, { id: 9, email: 'customer@example.com' });
  });

  it('retries a failing handler with backoff, then marks it failed and logs an error', async () => {
    RecordingHooks.failWebhook = new Error('downstream exploded');
    await postWebhook(t.url, { id: 1 }, { topic: 'products/update' });
    const logStart = logLines.length;
    worker.start();
    const row = await waitFor(async () => {
      const [r] = await jobs();
      return r?.status === 'failed' ? r : null;
    });
    assert.equal(row.attempts, 3);
    assert.match(row.last_error!, /downstream exploded/);
    assert.notEqual(row.payload, null, 'failed jobs keep their payload for inspection until cleanup');
    assert.equal(RecordingHooks.calls.filter((c) => c.hook === 'onWebhook').length, 3);
    const errors = logLines.slice(logStart).map((l) => JSON.parse(l) as { level: string; msg: string; jobId?: string });
    assert.ok(errors.some((l) => l.level === 'error' && l.msg === 'job failed permanently' && l.jobId === row.id));
    assert.equal(errors.filter((l) => l.msg === 'job failed; will retry').length, 2);
  });

  it("picks up a crashed worker's job after its lease runs out, and fences off the old worker", async () => {
    await postWebhook(t.url, { id: 1 }, { topic: 'products/update' });
    const repo = t.app.get(JobsRepository);
    const [crashed] = await repo.claim(1); // worker A claims, then dies
    assert.ok(crashed);
    assert.equal((await repo.claim(1)).length, 0, 'a leased job is not claimable');
    await sql("UPDATE jobs SET locked_until = now() - interval '1 second'"); // lease runs out

    worker.start();
    await waitFor(async () => (await jobs())[0]?.status === 'succeeded');
    const [row] = await jobs();
    assert.equal(row!.attempts, 2);

    // Worker A wakes up and tries to record a result: ignored.
    await repo.fail(crashed, 'late', 0);
    assert.equal((await jobs())[0]!.status, 'succeeded');
  });

  it('runs each job once with several workers competing', async () => {
    const other = await startApp({}, { hooks: RecordingHooks });
    try {
      for (let i = 0; i < 30; i++) await postWebhook(t.url, { i }, { topic: 'products/update' });
      worker.start();
      other.app.get(WorkerService).start();
      await waitFor(async () => (await jobs()).every((j) => j.status === 'succeeded'), 15_000);
      assert.equal(RecordingHooks.calls.filter((c) => c.hook === 'onWebhook').length, 30);
    } finally {
      await other.app.get(WorkerService).stop();
      await other.close();
    }
  });

  it('deletes tokens on app/uninstalled and calls onUninstalled', async () => {
    await install(new Browser(t.url), fake);
    await postWebhook(t.url, { id: 1 }, { topic: 'app/uninstalled', triggeredAt: new Date(Date.now() + 1000) });
    worker.start();
    await waitFor(async () => (await jobs())[0]?.status === 'succeeded');
    assert.equal((await sql('SELECT 1 FROM shopify_shop_tokens')).length, 0);
    assert.ok(RecordingHooks.calls.some((c) => c.hook === 'onUninstalled'));
  });

  it('ignores an old uninstall that arrives after a reinstall', async () => {
    const uninstalledAt = new Date(Date.now() - 60_000);
    await install(new Browser(t.url), fake); // the reinstall
    await postWebhook(t.url, { id: 1 }, { topic: 'app/uninstalled', triggeredAt: uninstalledAt });
    worker.start();
    await waitFor(async () => (await jobs())[0]?.status === 'succeeded');
    assert.equal((await sql('SELECT 1 FROM shopify_shop_tokens')).length, 1, 'tokens kept');
    assert.ok(!RecordingHooks.calls.some((c) => c.hook === 'onUninstalled'));
  });

  it('routes the privacy topics to their hooks', async () => {
    const customer = { id: 5, email: 'c@example.com' };
    await postWebhook(t.url, { shop_id: 1, shop_domain: SHOP, customer, orders_requested: [1], data_request: { id: 9 } }, { topic: 'customers/data_request' });
    await postWebhook(t.url, { shop_id: 1, shop_domain: SHOP, customer, orders_to_redact: [1] }, { topic: 'customers/redact' });
    worker.start();
    await waitFor(async () => (await jobs()).every((j) => j.status === 'succeeded'));
    assert.deepEqual(RecordingHooks.calls.map((c) => c.hook).sort(), ['onCustomerDataRequest', 'onCustomerRedact']);
  });

  it('a hook that ran twice for one delivery (crash after success) is the documented idempotency case', async () => {
    // Worker finishes the hook but dies before recording success: the job runs again.
    await postWebhook(t.url, { id: 1 }, { topic: 'products/update' });
    const repo = t.app.get(JobsRepository);
    await repo.claim(1);
    RecordingHooks.calls.push({ hook: 'onWebhook', shop: SHOP }); // "ran" in the dead worker
    await sql("UPDATE jobs SET locked_until = now() - interval '1 second'");
    worker.start();
    await waitFor(async () => (await jobs())[0]?.status === 'succeeded');
    assert.equal(RecordingHooks.calls.filter((c) => c.hook === 'onWebhook').length, 2);
  });
});
