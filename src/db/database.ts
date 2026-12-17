import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import pg from 'pg';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { Logger, describeError } from '../common/logger.js';

const log = new Logger('database');

export function createPool(url: string, max: number, name: string): pg.Pool {
  const pool = new pg.Pool({
    connectionString: url,
    max,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    application_name: name,
  });
  // An idle client losing its connection emits 'error' on the pool. Without a
  // listener Node treats it as unhandled and exits; the pool discards the
  // client and opens a new one on demand.
  pool.on('error', (error) => log.error('idle database connection error', { pool: name, error: describeError(error) }));
  return pool;
}

/**
 * Two pools:
 * - `pool` runs every query.
 * - `lockPool` only holds advisory-lock transactions. Requests waiting for a
 *   store's lock wait here, so they can never use up the query pool that the
 *   lock holder needs to finish its work.
 */
@Injectable()
export class Database implements OnApplicationShutdown {
  readonly pool: pg.Pool;
  readonly lockPool: pg.Pool;
  private closed = false;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.pool = createPool(config.database.url, config.database.poolMax, 'app');
    this.lockPool = createPool(config.database.url, config.database.lockPoolMax, 'app-locks');
  }

  query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>> {
    return this.pool.query<R>(text, values);
  }

  async transaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async ping(timeoutMs = 2000): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query(`SET statement_timeout = ${Math.max(1, Math.floor(timeoutMs))}`);
      await client.query('SELECT 1');
      await client.query('RESET statement_timeout');
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.allSettled([this.pool.end(), this.lockPool.end()]);
  }

  async onApplicationShutdown(): Promise<void> {
    await this.close();
  }
}
