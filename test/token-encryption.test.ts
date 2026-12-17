import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { TokenCipher } from '../src/shopify/token-cipher.js';
import { TokenService } from '../src/shopify/token.service.js';
import type { FakeShopify } from './helpers/fake-shopify.js';
import { Browser, KEY_A, KEY_B, SHOP, install, resetDatabase, sql, startApp, startFakeShopify, type TestApp } from './helpers/harness.js';

const OTHER = 'other-store.myshopify.com';

describe('token encryption', () => {
  let fake: FakeShopify;
  let t: TestApp;

  before(async () => {
    await resetDatabase();
    fake = await startFakeShopify();
    t = await startApp();
    await install(new Browser(t.url), fake, SHOP);
    await install(new Browser(t.url), fake, OTHER);
  });
  after(async () => {
    await t.close();
    await fake.stop();
  });

  it('stores tokens unreadable in the database', async () => {
    const rows = await sql<Record<string, unknown>>('SELECT * FROM shopify_shop_tokens');
    const dump = JSON.stringify(rows);
    for (const secret of fake.issuedSecrets) assert.ok(!dump.includes(secret), 'token value found in database');
    assert.doesNotMatch(dump, /shpat_|shprt_/);
    for (const row of rows) assert.match(String(row.access_token_enc), /^v2\.a\./);
  });

  it("can't be moved to another store's row or the other column", async () => {
    const tokens = t.app.get(TokenService);
    await sql(`UPDATE shopify_shop_tokens SET access_token_enc = (SELECT access_token_enc FROM shopify_shop_tokens WHERE shop = $1) WHERE shop = $2`, [OTHER, SHOP]);
    await assert.rejects(tokens.graphqlClient(SHOP), /unable to authenticate data|Unsupported state/i);

    await sql(`UPDATE shopify_shop_tokens SET access_token_enc = refresh_token_enc WHERE shop = $1`, [OTHER]);
    await assert.rejects(tokens.graphqlClient(OTHER), /unable to authenticate data|Unsupported state/i);
  });

  it('cipher rejects tampering and unknown key IDs', () => {
    const cipher = new TokenCipher(new Map([['a', Buffer.from(KEY_A, 'base64')]]), 'a');
    const value = cipher.encrypt('secret', 's.myshopify.com:access');
    assert.equal(cipher.decrypt(value, 's.myshopify.com:access'), 'secret');
    const parts = value.split('.');
    parts[4] = Buffer.from('x' + Buffer.from(parts[4]!, 'base64url').toString('latin1').slice(1), 'latin1').toString('base64url');
    assert.throws(() => cipher.decrypt(parts.join('.'), 's.myshopify.com:access'));
    assert.throws(() => cipher.decrypt(value.replace('v2.a.', 'v2.zz.'), 's.myshopify.com:access'), /not in TOKEN_ENCRYPTION_KEYS/);
  });

  it('still decrypts after a key rotation, and re-encryption moves every row to the new key', async () => {
    await resetDatabase();
    const before = await startApp();
    await install(new Browser(before.url), fake, SHOP);
    await before.close();

    // Rotate: add key b as primary, keep a for reading.
    const rotated = await startApp({ TOKEN_ENCRYPTION_KEYS: `a:${KEY_A},b:${KEY_B}`, TOKEN_ENCRYPTION_PRIMARY_KEY_ID: 'b' });
    try {
      const tokens = rotated.app.get(TokenService);
      await tokens.graphqlClient(SHOP); // old value decrypts with key a
      assert.equal(await tokens.reencryptAll(), 1);
      const [row] = await sql<{ access_token_enc: string; refresh_token_enc: string }>('SELECT * FROM shopify_shop_tokens');
      assert.match(row!.access_token_enc, /^v2\.b\./);
      assert.match(row!.refresh_token_enc, /^v2\.b\./);
      assert.equal(await tokens.reencryptAll(), 0);
    } finally {
      await rotated.close();
    }

    // Key a can now be removed.
    const onlyB = await startApp({ TOKEN_ENCRYPTION_KEYS: `b:${KEY_B}`, TOKEN_ENCRYPTION_PRIMARY_KEY_ID: 'b' });
    try {
      const { client } = await onlyB.app.get(TokenService).graphqlClient(SHOP);
      const res = await client.request('{ shop { name } }');
      assert.equal((res.data as { shop: { name: string } }).shop.name, 'Fake Store');
    } finally {
      await onlyB.close();
    }
  });

  it('reads v1 values written by the original auth module via the legacy key', () => {
    const key = randomBytes(32);
    // Exactly the original module's format.
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(Buffer.from('s.myshopify.com:access'));
    const data = Buffer.concat([c.update('legacy-token', 'utf8'), c.final()]);
    const v1 = ['v1', iv, c.getAuthTag(), data].map((p) => (Buffer.isBuffer(p) ? p.toString('base64url') : p)).join('.');

    const cipher = new TokenCipher(new Map([['old', key], ['new', randomBytes(32)]]), 'new', 'old');
    assert.equal(cipher.decrypt(v1, 's.myshopify.com:access'), 'legacy-token');
    assert.ok(cipher.needsReencryption(v1));
    assert.throws(() => cipher.decrypt(v1, 'other.myshopify.com:access'));
  });
});
