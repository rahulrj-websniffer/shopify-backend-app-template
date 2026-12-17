import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { JobsRepository } from '../src/jobs/jobs.repository.js';
import { SchedulerService } from '../src/jobs/scheduler.service.js';
import { WorkerService } from '../src/jobs/worker.service.js';
import type { FakeShopify } from './helpers/fake-shopify.js';
import { Browser, SHOP, install, postWebhook, resetDatabase, sql, startApp, startFakeShopify, waitFor, type TestApp } from './helpers/harness.js';
import { RecordingHooks } from './helpers/recording-hooks.js';

const OTHER = 'other-store.myshopify.com';

describe('shop/redact and retention', () => {
  let fake: FakeShopify;
  let t: TestApp;
  let worker: WorkerService;

  before(async () => {
    await resetDatabase();
    RecordingHooks.reset();
    fake = await startFakeShopify();
    t = await startApp({}, { hooks: RecordingHooks });
    worker = t.app.get(WorkerService);
  });
  after(async () => {
    await worker.stop();
    await t.close();
    await fake.stop();
  });

  it("removes all of the store's data and erases payloads", async () => {
    await install(new Browser(t.url), fake, SHOP);
    await install(new Browser(t.url), fake, OTHER);
    await postWebhook(t.url, { id: 1, note: 'customer data' }, { topic: 'orders/create', shop: SHOP });
    await postWebhook(t.url, { id: 2 }, { topic: 'orders/create', shop: OTHER });
    worker.start();
    await waitFor(async () => (await sql("SELECT 1 FROM jobs WHERE status <> 'succeeded'")).length === 0);
    await worker.stop();

    // A failed job still holding a payload for the store.
    await sql(`INSERT INTO jobs (kind, topic, shop, dedupe_key, payload, status, max_attempts, finished_at)
               VALUES ('webhook', 'ORDERS_CREATE', $1, 'webhook:old-failed', '{"x":1}', 'failed', 3, now())`, [SHOP]);

    await postWebhook(t.url, { shop_id: 1, shop_domain: SHOP }, { topic: 'shop/redact', shop: SHOP });
    worker.start();
    await waitFor(async () => (await sql("SELECT 1 FROM jobs WHERE topic = 'SHOP_REDACT' AND status = 'succeeded'")).length === 1);

    assert.deepEqual(await sql('SELECT shop FROM shopify_shop_tokens ORDER BY shop'), [{ shop: OTHER }]);
    assert.equal((await sql('SELECT 1 FROM jobs WHERE shop = $1', [SHOP])).length, 0, 'no job row names the store');
    const dump = JSON.stringify(await sql('SELECT * FROM jobs'));
    assert.ok(!dump.includes(SHOP), 'store domain appears nowhere in jobs');
    assert.ok(RecordingHooks.calls.some((c) => c.hook === 'onShopRedact' && c.shop === SHOP));
    // The other store is untouched.
    assert.equal((await sql('SELECT 1 FROM jobs WHERE shop = $1', [OTHER])).length, 2);
    // Every succeeded job has no payload.
    assert.equal((await sql("SELECT 1 FROM jobs WHERE status = 'succeeded' AND payload IS NOT NULL")).length, 0);
  });

  it('queues exactly one maintenance job per day across instances', async () => {
    const other = await startApp();
    try {
      const results = await Promise.all([
        t.app.get(SchedulerService).tick(new Date('2030-01-01T10:00:00Z')),
        other.app.get(SchedulerService).tick(new Date('2030-01-01T10:00:00Z')),
        t.app.get(SchedulerService).tick(new Date('2030-01-01T23:00:00Z')),
      ]);
      assert.deepEqual(results.filter(Boolean).length, 1);
    } finally {
      await other.close();
    }
  });

  it('daily maintenance renews refresh tokens with under 30 days left and deletes rows older than 30 days', async () => {
    // The previous test's maintenance job may still be queued; if it ran after
    // the update below it would queue a second renewal.
    await waitFor(async () => (await sql("SELECT 1 FROM jobs WHERE status IN ('pending', 'running')")).length === 0);
    await worker.stop();
    await sql("UPDATE shopify_shop_tokens SET refresh_token_expires = now() + interval '10 days' WHERE shop = $1", [OTHER]);
    await sql(`INSERT INTO jobs (kind, dedupe_key, status, max_attempts, finished_at) VALUES
               ('webhook', 'webhook:ancient', 'succeeded', 3, now() - interval '31 days'),
               ('webhook', 'webhook:ancient-failed', 'failed', 3, now() - interval '31 days'),
               ('webhook', 'webhook:recent', 'succeeded', 3, now() - interval '29 days')`);
    fake.refreshCalls = 0;
    await t.app.get(JobsRepository).enqueue({ kind: 'maintenance', dedupeKey: 'maintenance:2030-01-02' });
    worker.start();
    await waitFor(async () => (await sql("SELECT 1 FROM jobs WHERE kind = 'renew-token' AND status = 'succeeded'")).length === 1);
    assert.equal(fake.refreshCalls, 1);
    const [row] = await sql<{ days: number }>("SELECT extract(day FROM refresh_token_expires - now())::int AS days FROM shopify_shop_tokens WHERE shop = $1", [OTHER]);
    assert.ok(row!.days >= 89, 'refresh token renewed to 90 days');
    const keys = (await sql<{ dedupe_key: string }>("SELECT dedupe_key FROM jobs WHERE dedupe_key LIKE 'webhook:%ancient%' OR dedupe_key = 'webhook:recent'")).map((r) => r.dedupe_key);
    assert.deepEqual(keys, ['webhook:recent']);
  });
});
