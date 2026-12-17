import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { GraphqlService, assertNoUserErrors, isMutation } from '../src/graphql/graphql.service.js';
import { TokenService } from '../src/shopify/token.service.js';
import { MutationOutcomeUnknownError, ShopifyGraphqlError, ShopifyUserErrorsError } from '../src/shopify/errors.js';
import { throttledReply, type FakeShopify } from './helpers/fake-shopify.js';
import { Browser, SHOP, install, resetDatabase, sql, startApp, startFakeShopify, type TestApp } from './helpers/harness.js';

const MUTATION = 'mutation Create($t: String!) { productCreate(product: { title: $t }) { product { id } userErrors { field message } } }';

describe('GraphQL client', () => {
  let fake: FakeShopify;
  let t: TestApp;
  let graphql: GraphqlService;
  const waits: number[] = [];

  before(async () => {
    await resetDatabase();
    fake = await startFakeShopify();
    t = await startApp({ GRAPHQL_MAX_RETRIES: '3', GRAPHQL_TIMEOUT_MS: '1000' });
    await install(new Browser(t.url), fake);
    graphql = t.app.get(GraphqlService);
    graphql.sleep = (ms) => {
      waits.push(ms);
      return Promise.resolve();
    };
  });
  after(async () => {
    await t.close();
    await fake.stop();
  });
  beforeEach(() => {
    fake.resetGraphql();
    waits.length = 0;
  });

  it('retries a THROTTLED response after waiting for the cost to be restored', async () => {
    fake.onGraphql(() => throttledReply(50, 10, 20)); // needs 40 points at 20/s = 2s
    fake.onGraphql(() => throttledReply(50, 30, 20)); // 20 points = 1s
    const res = await graphql.request<{ shop: { name: string } }>(SHOP, '{ shop { name } }');
    assert.equal(res.data.shop.name, 'Fake Store');
    assert.equal(fake.graphqlCalls.length, 3);
    assert.deepEqual(waits, [2100, 1100]);
  });

  it('retries a throttled mutation (it was not executed)', async () => {
    fake.onGraphql(() => throttledReply());
    fake.onGraphql(() => ({ status: 200, body: { data: { productCreate: { product: { id: 'gid://shopify/Product/1' }, userErrors: [] } } } }));
    const res = await graphql.request<{ productCreate: { product: { id: string }; userErrors: [] } }>(SHOP, MUTATION, { variables: { t: 'x' } });
    assert.equal(res.data.productCreate.product.id, 'gid://shopify/Product/1');
    assert.equal(fake.graphqlCalls.length, 2);
  });

  it('retries HTTP 429 using Retry-After', async () => {
    fake.onGraphql(() => ({ status: 429, body: { errors: 'Throttled' }, headers: { 'retry-after': '3' } }));
    await graphql.request(SHOP, '{ shop { name } }');
    assert.deepEqual(waits, [3000]);
    assert.equal(fake.graphqlCalls.length, 2);
  });

  it('gives up after the retry limit', async () => {
    for (let i = 0; i < 10; i++) fake.onGraphql(() => throttledReply());
    await assert.rejects(graphql.request(SHOP, '{ shop { name } }'), /still throttled/);
    assert.equal(fake.graphqlCalls.length, 4); // 1 + 3 retries
  });

  it('does not repeat a mutation after a 5xx', async () => {
    fake.onGraphql(() => ({ status: 503, body: { errors: 'Service unavailable' } }));
    await assert.rejects(graphql.request(SHOP, MUTATION, { variables: { t: 'x' } }), MutationOutcomeUnknownError);
    assert.equal(fake.graphqlCalls.length, 1);
  });

  it('does not repeat a mutation after a timeout or dropped connection', async () => {
    fake.onGraphql(() => ({ status: 0, body: null, destroy: true }));
    await assert.rejects(graphql.request(SHOP, `# leading comment\n${MUTATION}`, { variables: { t: 'x' } }), MutationOutcomeUnknownError);
    assert.equal(fake.graphqlCalls.length, 1);
  });

  it('retries a query after a 5xx', async () => {
    fake.onGraphql(() => ({ status: 502, body: { errors: 'Bad gateway' } }));
    const res = await graphql.request<{ shop: { name: string } }>(SHOP, '{ shop { name } }');
    assert.equal(res.data.shop.name, 'Fake Store');
    assert.equal(fake.graphqlCalls.length, 2);
  });

  it('retries an idempotent mutation after a 5xx when the caller says so', async () => {
    fake.onGraphql(() => ({ status: 500, body: { errors: 'oops' } }));
    fake.onGraphql(() => ({ status: 200, body: { data: { productCreate: { product: null, userErrors: [] } } } }));
    await graphql.request(SHOP, MUTATION, { variables: { t: 'x' }, idempotent: true });
    assert.equal(fake.graphqlCalls.length, 2);
  });

  it('on 401 refreshes once and retries once', async () => {
    // Shopify revoked the access token (refresh token still valid).
    for (const [token, shop] of [...fake.accessTokens]) if (shop === SHOP) fake.accessTokens.delete(token);
    fake.refreshCalls = 0;
    const res = await graphql.request<{ shop: { name: string } }>(SHOP, '{ shop { name } }');
    assert.equal(res.data.shop.name, 'Fake Store');
    assert.equal(fake.refreshCalls, 1);
    assert.equal(fake.graphqlCalls.length, 2);
  });

  it('on a second 401 gives up instead of looping', async () => {
    fake.refreshCalls = 0;
    fake.onGraphql(() => ({ status: 401, body: { errors: 'Invalid' } }));
    fake.onGraphql(() => ({ status: 401, body: { errors: 'Invalid' } }));
    await assert.rejects(graphql.request(SHOP, '{ shop { name } }'), /401/);
    assert.equal(fake.refreshCalls, 1);
    assert.equal(fake.graphqlCalls.length, 2);
  });

  it("doesn't refresh on 401 if another caller already replaced the token", async () => {
    const tokens = t.app.get(TokenService);
    const { handle } = await tokens.graphqlClient(SHOP); // built with token T1
    await tokens.renew(SHOP); // someone else rotates to T2
    fake.refreshCalls = 0;
    const before = await sql('SELECT access_token_enc FROM shopify_shop_tokens');
    await tokens.refreshAfterRejection(handle); // T1 was rejected, but T2 is stored
    assert.equal(fake.refreshCalls, 0);
    assert.deepEqual(await sql('SELECT access_token_enc FROM shopify_shop_tokens'), before);
    // The stored token is the rejected one: now it does refresh.
    const current = await tokens.graphqlClient(SHOP);
    await tokens.refreshAfterRejection(current.handle);
    assert.equal(fake.refreshCalls, 1);
  });

  it('turns GraphQL errors into ShopifyGraphqlError', async () => {
    fake.onGraphql(() => ({ status: 200, body: { errors: [{ message: 'Field "nope" doesn\'t exist on type "Shop"' }] } }));
    await assert.rejects(graphql.request(SHOP, '{ shop { nope } }'), ShopifyGraphqlError);
  });

  it('assertNoUserErrors throws on userErrors', () => {
    assert.throws(
      () => assertNoUserErrors({ userErrors: [{ field: ['title'], message: "Title can't be blank" }] }, 'productCreate'),
      ShopifyUserErrorsError,
    );
    assert.throws(() => assertNoUserErrors(null, 'productCreate'), ShopifyUserErrorsError);
    const ok = { product: { id: '1' }, userErrors: [] };
    assert.equal(assertNoUserErrors(ok, 'productCreate'), ok);
  });

  it('detects mutations', () => {
    assert.equal(isMutation('mutation { a }'), true);
    assert.equal(isMutation('  # c\nmutation X($a: Int) { a }'), true);
    assert.equal(isMutation('fragment F on Shop { name }\nmutation M { a }'), true);
    assert.equal(isMutation('{ shop { name } }'), false);
    assert.equal(isMutation('query { products(query: "mutation") { id } }'), false);
  });
});
