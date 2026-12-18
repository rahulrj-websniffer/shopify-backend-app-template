import { Inject, Injectable } from '@nestjs/common';
import { Logger } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { Database } from '../db/database.js';
import { ShopConnection, ShopToken, ShopTokenStore } from './shop-token.store.js';
import { TokenCipher } from './token-cipher.js';

/** First key of pg_advisory_xact_lock(int, int): reserved for shop token locks. */
const LOCK_NAMESPACE = 7301;
const TABLE = 'shopify_shop_tokens';

const log = new Logger('token-store');

interface Row {
  shop: string;
  access_token_enc: string;
  access_token_expires: Date;
  refresh_token_enc: string;
  refresh_token_expires: Date;
  scope: string;
  installed_at: Date;
}

@Injectable()
export class PostgresShopTokenStore extends ShopTokenStore {
  private readonly cipher: TokenCipher;
  private readonly primaryKeyId: string;

  constructor(
    private readonly db: Database,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    super();
    const { keys, primaryKeyId, legacyKeyId } = config.tokenKeys;
    this.cipher = new TokenCipher(keys, primaryKeyId, legacyKeyId);
    this.primaryKeyId = primaryKeyId;
  }

  async find(shop: string): Promise<ShopToken | null> {
    const { rows } = await this.db.query<Row>('SELECT * FROM shopify_shop_tokens WHERE shop = $1', [shop]);
    const row = rows[0];
    if (!row) return null;
    return {
      shop: row.shop,
      accessToken: this.cipher.decrypt(row.access_token_enc, `${row.shop}:access`),
      accessTokenExpires: row.access_token_expires,
      refreshToken: this.cipher.decrypt(row.refresh_token_enc, `${row.shop}:refresh`),
      refreshTokenExpires: row.refresh_token_expires,
      scope: row.scope,
      installedAt: row.installed_at,
    };
  }

  async findConnection(shop: string): Promise<ShopConnection | null> {
    const { rows } = await this.db.query<Row>(
      `SELECT shop, scope, access_token_expires, refresh_token_expires, installed_at
         FROM shopify_shop_tokens WHERE shop = $1`,
      [shop],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      shop: row.shop,
      scope: row.scope,
      accessTokenExpires: row.access_token_expires,
      refreshTokenExpires: row.refresh_token_expires,
      installedAt: row.installed_at,
    };
  }

  async save(t: ShopToken): Promise<void> {
    const { rows } = await this.db.query<{ created: boolean }>(
      `INSERT INTO shopify_shop_tokens
         (shop, access_token_enc, access_token_expires, refresh_token_enc,
          refresh_token_expires, scope, installed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (shop) DO UPDATE SET
         access_token_enc = EXCLUDED.access_token_enc,
         access_token_expires = EXCLUDED.access_token_expires,
         refresh_token_enc = EXCLUDED.refresh_token_enc,
         refresh_token_expires = EXCLUDED.refresh_token_expires,
         scope = EXCLUDED.scope,
         installed_at = EXCLUDED.installed_at,
         updated_at = now()
       RETURNING (xmax = 0) AS created`,
      [
        t.shop,
        this.cipher.encrypt(t.accessToken, `${t.shop}:access`),
        t.accessTokenExpires,
        this.cipher.encrypt(t.refreshToken, `${t.shop}:refresh`),
        t.refreshTokenExpires,
        t.scope,
        t.installedAt,
      ],
    );
    // Token values are stored encrypted and never logged; these fields are safe.
    log.info(rows[0]?.created ? 'store row inserted' : 'store row updated', {
      table: TABLE,
      shop: t.shop,
      grantedScopes: t.scope,
      accessExpiresAt: t.accessTokenExpires,
      refreshExpiresAt: t.refreshTokenExpires,
      installedAt: t.installedAt,
      encryptionKeyId: this.primaryKeyId,
    });
  }

  async delete(shop: string): Promise<boolean> {
    const result = await this.db.query('DELETE FROM shopify_shop_tokens WHERE shop = $1', [shop]);
    const deleted = (result.rowCount ?? 0) > 0;
    log.info(deleted ? 'store row deleted' : 'no store row to delete', { table: TABLE, shop });
    return deleted;
  }

  async findRefreshExpiringBefore(date: Date): Promise<string[]> {
    const { rows } = await this.db.query<{ shop: string }>(
      `SELECT shop FROM shopify_shop_tokens
        WHERE refresh_token_expires < $1 AND refresh_token_expires > now()
        ORDER BY refresh_token_expires`,
      [date],
    );
    return rows.map((row) => row.shop);
  }

  async findNeedingReencryption(): Promise<string[]> {
    const { rows } = await this.db.query<{ shop: string; access_token_enc: string; refresh_token_enc: string }>(
      'SELECT shop, access_token_enc, refresh_token_enc FROM shopify_shop_tokens',
    );
    return rows
      .filter((r) => this.cipher.needsReencryption(r.access_token_enc) || this.cipher.needsReencryption(r.refresh_token_enc))
      .map((r) => r.shop);
  }

  /**
   * Transaction-level advisory lock held on a connection from the separate
   * lock pool (also safe behind PgBouncer in transaction mode). `fn` does its
   * reads and writes through the query pool while the lock is held.
   */
  async withShopLock<T>(shop: string, fn: () => Promise<T>): Promise<T> {
    const client = await this.db.lockPool.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '30s'");
      await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCK_NAMESPACE, shop]);
      return await fn();
    } finally {
      // Ending the transaction releases the lock.
      await client.query('ROLLBACK').catch((error: Error) => (broken = error));
      client.release(broken);
    }
  }
}
