import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { TokenService } from '../src/shopify/token.service.js';
import { GraphqlService } from '../src/graphql/graphql.service.js';
import type { FakeShopify } from './helpers/fake-shopify.js';
import { Browser, SHOP, expireAccessToken, install, resetDatabase, startApp, startFakeShopify, type TestApp } from './helpers/harness.js';

describe('token refresh concurrency', () => {
  let fake: FakeShopify;
  let a: TestApp;
  let b: TestApp;

  before(async () => {
    await resetDatabase();
    fake = await startFakeShopify();
    // Two independent app instances, each with its own query and lock pools.
    // Small pools make lock waiters compete hard for connections.
    a = await startApp({ DATABASE_POOL_MAX: '4', DATABASE_LOCK_POOL_MAX: '2' });
    b = await startApp({ DATABASE_POOL_MAX: '4', DATABASE_LOCK_POOL_MAX: '2' });
    await install(new Browser(a.url), fake);
  });
  after(async () => {
    await a.close();
    await b.close();
    await fake.stop();
  });

  it('40 simultaneous requests across two instances cause exactly one refresh', async () => {
    await expireAccessToken();
    fake.refreshDelayMs = 300; // widen the race window
    fake.refreshCalls = 0;
    fake.resetGraphql();
    const services = [a.app.get(GraphqlService), b.app.get(GraphqlService)];

    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) => services[i % 2]!.request<{ shop: { name: string } }>(SHOP, '{ shop { name } }')),
    );

    assert.equal(fake.refreshCalls, 1);
    assert.ok(results.every((r) => r.data.shop.name === 'Fake Store'));
    // Every call used the one new token, which the fake still accepts.
    const tokens = new Set(fake.graphqlCalls.map((c) => c.token));
    assert.equal(tokens.size, 1);
    fake.refreshDelayMs = 0;
  });

  it('a lock waiter cannot starve the query pool', async () => {
    // With only 2 lock connections and 4 query connections per instance, 40
    // waiters must still finish: lock waiters never hold query connections.
    await expireAccessToken();
    fake.refreshCalls = 0;
    const tokens = [a.app.get(TokenService), b.app.get(TokenService)];
    await Promise.all(Array.from({ length: 40 }, (_, i) => tokens[i % 2]!.graphqlClient(SHOP)));
    assert.equal(fake.refreshCalls, 1);
  });
});
