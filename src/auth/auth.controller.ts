import { Controller, Get, Inject, Req, Res } from '@nestjs/common';
import {
  BotActivityDetected,
  CookieNotFound,
  HttpResponseError,
  InvalidHmacError,
  InvalidOAuthError,
} from '@shopify/shopify-api';
import type { Request, Response } from 'express';
import { Logger, describeError, setLogContext } from '../common/logger.js';
import { messagePage } from '../common/html.js';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { JobsRepository } from '../jobs/jobs.repository.js';
import { SHOPIFY_API, type ShopifyApi } from '../shopify/shopify-api.provider.js';
import { TokenService } from '../shopify/token.service.js';
import { SCOPE_RETRY_COOKIE, SessionCookies } from './session-cookie.js';
import { adminAppUrl, normalizeShop } from './shop-domain.js';

export const CALLBACK_PATH = '/auth/callback';
const log = new Logger('auth');

@Controller()
export class AuthController {
  constructor(
    @Inject(SHOPIFY_API) private readonly api: ShopifyApi,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly tokens: TokenService,
    private readonly cookies: SessionCookies,
    private readonly jobs: JobsRepository,
  ) {}

  /**
   * App URL. Shopify opens it (signed with an HMAC) on install and every time
   * the merchant opens the app.
   */
  @Get()
  async open(@Req() req: Request, @Res() res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    const query = new URL(req.originalUrl, 'http://localhost').searchParams;
    if (!query.has('shop') && !query.has('hmac')) {
      res.status(200).type('html').send(
        messagePage(this.config.app.name, 'Open this app from your Shopify admin.'),
      );
      return;
    }
    const shop = normalizeShop(query.get('shop'));
    if (!shop) {
      res.status(400).type('html').send(messagePage('Invalid store', 'The store address in this link is not valid. Open the app from your Shopify admin.'));
      return;
    }
    setLogContext({ shop });
    log.info('App URL opened from Shopify admin');
    const validHmac = await this.api.utils.validateHmac(query).catch(() => false);
    if (!validHmac) {
      log.warn('rejected App URL request with an invalid or expired signature');
      res.status(401).type('html').send(
        messagePage('Link expired', 'This link is invalid or has expired. Open the app again from your Shopify admin.', {
          href: adminAppUrl(shop, this.config.shopify.apiKey),
          label: 'Open in Shopify admin',
        }),
      );
      return;
    }

    const connection = await this.tokens.connection(shop);
    if (connection) {
      if (this.tokens.hasRequiredScopes(connection.scope)) {
        this.cookies.clear(res, SCOPE_RETRY_COOKIE);
        return this.toStatus(res, shop);
      }
      if (this.cookies.hasScopeRetry(req, shop)) {
        // We sent this browser through OAuth for these scopes minutes ago and
        // they still weren't granted. Show the status page instead of looping.
        log.warn('required scopes still missing after re-authorization', {
          missing: this.tokens.missingScopes(connection.scope),
        });
        return this.toStatus(res, shop);
      }
      log.info('store is missing required scopes; starting OAuth', { missing: this.tokens.missingScopes(connection.scope) });
      this.cookies.setScopeRetry(res, shop);
    } else {
      log.info('store not connected; starting OAuth');
    }
    log.info('redirecting to Shopify to authorize the app', { callbackPath: CALLBACK_PATH, scopes: this.config.shopify.scopes });
    await this.api.auth.begin({ shop, callbackPath: CALLBACK_PATH, isOnline: false, rawRequest: req, rawResponse: res });
  }

  /** OAuth redirect target. Exchanges the code, saves the tokens and queues the "installed" job. */
  @Get('auth/callback')
  async callback(@Req() req: Request, @Res() res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    const shop = normalizeShop(new URL(req.originalUrl, 'http://localhost').searchParams.get('shop'));
    if (!shop) {
      res.status(400).type('html').send(messagePage('Invalid store', 'The store address in this link is not valid. Open the app from your Shopify admin.'));
      return;
    }
    setLogContext({ shop });
    log.info('OAuth callback received from Shopify');
    const retry = { href: adminAppUrl(shop, this.config.shopify.apiKey), label: 'Try again' };
    try {
      const result = await this.tokens.completeOAuth(shop, req, res);
      const queued = await this.jobs.enqueue({
        kind: 'installed',
        shop,
        dedupeKey: `installed:${shop}:${result.installedAt.getTime()}`,
        meta: { isNewInstall: result.isNewInstall, scope: result.scope, installedAt: result.installedAt.toISOString() },
      });
      log.info(queued ? 'installed job queued' : 'installed job already queued', { isNewInstall: result.isNewInstall });
      if (!result.hasRequiredScopes) {
        log.warn('OAuth completed without all required scopes', { missing: this.tokens.missingScopes(result.scope) });
      }
      log.info('OAuth completed', {
        isNewInstall: result.isNewInstall,
        grantedScopes: result.scope,
        installedAt: result.installedAt,
        hasRequiredScopes: result.hasRequiredScopes,
      });
    } catch (error) {
      const { status, title, message } = describeOAuthError(error);
      if (status >= 500) log.error('OAuth failed', { error: describeError(error) });
      else log.warn('OAuth rejected', { reason: title, error: describeError(error) });
      res.status(status).type('html').send(messagePage(title, message, status === 410 ? undefined : retry));
      return;
    }
    this.toStatus(res, shop);
  }

  private toStatus(res: Response, shop: string): void {
    this.cookies.setSession(res, shop);
    res.redirect(303, '/status');
  }
}

function describeOAuthError(error: unknown): { status: number; title: string; message: string } {
  if (error instanceof CookieNotFound) {
    return { status: 400, title: 'Sign-in expired', message: 'The connection request expired or was started in another browser. Please try again.' };
  }
  if (error instanceof InvalidOAuthError || error instanceof InvalidHmacError) {
    return { status: 400, title: 'Request not verified', message: 'We could not verify this request from Shopify. Please try again.' };
  }
  if (error instanceof BotActivityDetected) {
    return { status: 410, title: 'Not available', message: 'This page is only for people connecting a Shopify store.' };
  }
  if (error instanceof HttpResponseError) {
    return { status: 502, title: 'Shopify did not accept the request', message: 'Shopify could not complete the connection. Please try again in a moment.' };
  }
  return { status: 500, title: 'Something went wrong', message: 'We could not connect your store. Please try again in a moment.' };
}
