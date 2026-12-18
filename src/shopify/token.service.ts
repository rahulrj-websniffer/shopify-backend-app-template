import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { AuthScopes, HttpResponseError, Session } from '@shopify/shopify-api';
import type { GraphqlClient } from '@shopify/shopify-api';
import type { Request, Response } from 'express';
import { Logger, describeError } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { ShopNotConnectedError, ShopifyRetryableError, httpStatusOf } from './errors.js';
import { ShopConnection, ShopToken, ShopTokenStore } from './shop-token.store.js';
import { SHOPIFY_API, type ShopifyApi } from './shopify-api.provider.js';

const FIVE_MINUTES = 5 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;

/** Identifies which access token a client was built with, without exposing it. */
export interface TokenHandle {
  readonly shop: string;
  readonly fingerprint: string;
}

export interface OAuthResult {
  shop: string;
  isNewInstall: boolean;
  installedAt: Date;
  scope: string;
  hasRequiredScopes: boolean;
}

const log = new Logger('tokens');

/**
 * The only code that reads, stores, refreshes or deletes access tokens.
 *
 * Invariants:
 * - Every operation that obtains or replaces a token pair runs inside the
 *   store's per-shop lock, re-reads the row, and saves before releasing.
 * - Token values never leave this class except inside a GraphQL client.
 */
@Injectable()
export class TokenService {
  private readonly requiredScopes: AuthScopes;

  constructor(
    private readonly store: ShopTokenStore,
    @Inject(SHOPIFY_API) private readonly api: ShopifyApi,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    this.requiredScopes = new AuthScopes(config.shopify.scopes);
  }

  /** Completes the authorization code grant and saves the expiring token pair. */
  completeOAuth(shop: string, req: Request, res: Response): Promise<OAuthResult> {
    return this.locked(shop, async () => {
      const previous = await this.store.findConnection(shop);
      log.info('exchanging authorization code for an offline token', { shop, existingConnection: Boolean(previous) });
      const { session } = await this.api.auth.callback({
        rawRequest: req,
        rawResponse: res,
        expiring: true, // the library defaults to false; public apps must use expiring tokens
      });
      if (session.shop !== shop) throw new Error('OAuth callback returned a different shop');
      const token = this.toToken(session, new Date());
      log.info('Shopify issued an expiring offline token', {
        shop,
        isNewInstall: !previous,
        ...this.describeToken(token),
      });
      await this.store.save(token);
      return {
        shop,
        isNewInstall: !previous,
        installedAt: token.installedAt,
        scope: token.scope,
        hasRequiredScopes: this.hasRequiredScopes(token.scope),
      };
    });
  }

  /** Connection details without token values, or null if the store isn't connected. */
  async connection(shop: string): Promise<ShopConnection | null> {
    const conn = await this.store.findConnection(shop);
    if (!conn || conn.refreshTokenExpires.getTime() <= Date.now()) return null;
    return conn;
  }

  hasRequiredScopes(granted: string): boolean {
    return new AuthScopes(granted).has(this.requiredScopes);
  }

  missingScopes(granted: string): string[] {
    const have = new AuthScopes(granted);
    return this.requiredScopes.toArray(true).filter((s) => !have.has(s));
  }

  /**
   * A GraphQL client carrying a token valid for at least 5 more minutes.
   * Build a new one for each unit of work; don't cache it.
   */
  async graphqlClient(shop: string): Promise<{ client: GraphqlClient; handle: TokenHandle }> {
    const accessToken = await this.validAccessToken(shop);
    return { client: this.buildClient(shop, accessToken), handle: this.handle(shop, accessToken) };
  }

  /**
   * Called after Shopify rejected a token with 401. Refreshes only if the
   * stored token is still the rejected one; otherwise someone already did.
   */
  async refreshAfterRejection(rejected: TokenHandle): Promise<void> {
    await this.refresh(rejected.shop, { rejected });
  }

  /** Forces a refresh so a quiet store's refresh token doesn't run out. */
  async renew(shop: string): Promise<void> {
    await this.refresh(shop, { force: true });
  }

  async shopsNeedingRenewal(withinDays: number): Promise<string[]> {
    return this.store.findRefreshExpiringBefore(new Date(Date.now() + withinDays * DAY));
  }

  /**
   * Handles app/uninstalled: deletes the tokens unless the store was
   * (re)installed after the event was triggered. Returns true if deleted.
   */
  disconnect(shop: string, triggeredAt: Date): Promise<boolean> {
    return this.locked(shop, async () => {
      const conn = await this.store.findConnection(shop);
      if (!conn) return false;
      if (conn.installedAt.getTime() > triggeredAt.getTime()) {
        log.info('ignoring uninstall triggered before the latest install', { shop });
        return false;
      }
      return this.store.delete(shop);
    });
  }

  /** Deletes the store's tokens unconditionally (shop/redact). */
  deleteShop(shop: string): Promise<boolean> {
    return this.locked(shop, () => this.store.delete(shop));
  }

  /** Rewrites every row not encrypted with the primary key. Returns how many. */
  async reencryptAll(): Promise<number> {
    let count = 0;
    for (const shop of await this.store.findNeedingReencryption()) {
      await this.locked(shop, async () => {
        const token = await this.store.find(shop);
        if (token) {
          await this.store.save(token);
          count++;
        }
      });
    }
    return count;
  }

  private async validAccessToken(shop: string): Promise<string> {
    const token = await this.store.find(shop);
    if (!token) throw new ShopNotConnectedError(shop);
    if (this.isFresh(token)) return token.accessToken;
    return this.refresh(shop, {});
  }

  private refresh(shop: string, mode: { force?: boolean; rejected?: TokenHandle }): Promise<string> {
    return this.locked(shop, async () => {
      // Read again: another request or instance may have refreshed while we waited.
      const current = await this.store.find(shop);
      if (!current) throw new ShopNotConnectedError(shop);
      if (mode.rejected) {
        if (this.handle(shop, current.accessToken).fingerprint !== mode.rejected.fingerprint) {
          return current.accessToken;
        }
      } else if (!mode.force && this.isFresh(current)) {
        return current.accessToken;
      }
      const reason = mode.rejected ? 'rejected by Shopify' : mode.force ? 'scheduled renewal' : 'access token expiring';
      log.info('refreshing access token', { shop, reason, accessExpiresAt: current.accessTokenExpires, refreshExpiresAt: current.refreshTokenExpires });
      if (current.refreshTokenExpires.getTime() <= Date.now()) {
        await this.store.delete(shop);
        throw new ShopNotConnectedError(shop, 'disconnected (refresh token expired)');
      }

      let session: Session;
      try {
        ({ session } = await this.api.auth.refreshToken({ shop, refreshToken: current.refreshToken }));
      } catch (error) {
        if (error instanceof HttpResponseError && httpStatusOf(error) === 401) {
          // Expired, revoked or uninstalled. Remove the dead tokens so that
          // reopening the app starts OAuth again.
          await this.store.delete(shop);
          log.warn('refresh token rejected; store disconnected', { shop });
          throw new ShopNotConnectedError(shop, 'disconnected (refresh token rejected)');
        }
        const status = error instanceof HttpResponseError ? httpStatusOf(error) : undefined;
        const retryAfter = retryAfterMs(error);
        log.warn('token refresh failed; tokens kept', { shop, status, error: describeError(error) });
        throw new ShopifyRetryableError(
          `Token refresh for ${shop} failed${status ? ` with HTTP ${status}` : ''}; try again later`,
          retryAfter,
          { cause: error },
        );
      }
      const next = this.toToken(session, current.installedAt);
      await this.store.save(next); // save before anyone uses it
      log.info('access token refreshed', { shop, ...this.describeToken(next) });
      return next.accessToken;
    });
  }

  private async locked<T>(shop: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await this.store.withShopLock(shop, fn);
    } catch (error) {
      if ((error as { code?: string }).code === '55P03') {
        throw new ShopifyRetryableError(`Timed out waiting for the token lock of ${shop}`, undefined, { cause: error });
      }
      throw error;
    }
  }

  private buildClient(shop: string, accessToken: string): GraphqlClient {
    const session = new Session({
      id: this.api.session.getOfflineId(shop),
      shop,
      state: '',
      isOnline: false,
      accessToken,
    });
    return new this.api.clients.Graphql({ session });
  }

  private handle(shop: string, accessToken: string): TokenHandle {
    return { shop, fingerprint: createHash('sha256').update(accessToken).digest('hex').slice(0, 32) };
  }

  /** Log-safe summary of a token pair: expiry times, scope and a fingerprint, never the values. */
  private describeToken(token: ShopToken): Record<string, unknown> {
    return {
      grantedScopes: token.scope,
      accessExpiresAt: token.accessTokenExpires,
      refreshExpiresAt: token.refreshTokenExpires,
      accessFingerprint: this.handle(token.shop, token.accessToken).fingerprint.slice(0, 12),
    };
  }

  private isFresh(token: ShopToken): boolean {
    return token.accessTokenExpires.getTime() - Date.now() > FIVE_MINUTES;
  }

  private toToken(session: Session, installedAt: Date): ShopToken {
    const { accessToken, expires, refreshToken, refreshTokenExpires } = session;
    if (!accessToken || !expires || !refreshToken || !refreshTokenExpires) {
      throw new Error('Shopify did not return an expiring offline token');
    }
    return {
      shop: session.shop,
      accessToken,
      accessTokenExpires: expires,
      refreshToken,
      refreshTokenExpires,
      scope: session.scope ?? '',
      installedAt,
    };
  }
}

function retryAfterMs(error: unknown): number | undefined {
  const retryAfter = (error as { response?: { retryAfter?: number } }).response?.retryAfter;
  return typeof retryAfter === 'number' && Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined;
}
