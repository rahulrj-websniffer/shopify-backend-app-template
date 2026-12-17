import { Controller, Get, Inject, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Logger, describeError, setLogContext } from '../common/logger.js';
import { esc, messagePage, page, safeHref } from '../common/html.js';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { GraphqlService } from '../graphql/graphql.service.js';
import { ShopNotConnectedError } from '../shopify/errors.js';
import { TokenService } from '../shopify/token.service.js';
import { SessionCookies } from '../auth/session-cookie.js';
import { adminAppUrl } from '../auth/shop-domain.js';

type Health =
  | { state: 'connected'; shopName: string | null; scope: string; missing: string[] }
  | { state: 'disconnected' }
  | { state: 'unknown' };

const log = new Logger('status');

/** The page merchants land on after install and whenever they open the app. */
@Controller()
export class StatusController {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly cookies: SessionCookies,
    private readonly tokens: TokenService,
    private readonly graphql: GraphqlService,
  ) {}

  @Get('status')
  async status(@Req() req: Request, @Res() res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    const shop = this.cookies.readSession(req);
    if (!shop) {
      res.status(401).type('html').send(messagePage(this.config.app.name, 'Open this app from your Shopify admin to see its status.'));
      return;
    }
    setLogContext({ shop });
    const health = await this.check(shop);
    res.status(200).type('html').send(this.render(shop, health));
  }

  private async check(shop: string): Promise<Health> {
    try {
      const connection = await this.tokens.connection(shop);
      if (!connection) return { state: 'disconnected' };
      const { data } = await this.graphql.request<{ shop?: { name?: string } }>(shop, 'query StatusCheck { shop { name } }', {
        maxRetries: 0,
        timeoutMs: 5000,
      });
      return {
        state: 'connected',
        shopName: data.shop?.name ?? null,
        scope: connection.scope,
        missing: this.tokens.missingScopes(connection.scope),
      };
    } catch (error) {
      if (error instanceof ShopNotConnectedError) return { state: 'disconnected' };
      log.warn('could not check connection', { error: describeError(error) });
      return { state: 'unknown' };
    }
  }

  private render(shop: string, health: Health): string {
    const { app, shopify } = this.config;
    const reconnect = `<a class="button" href="${safeHref(adminAppUrl(shop, shopify.apiKey))}">Reconnect from Shopify admin</a>`;
    let badge: string;
    let details: string;
    switch (health.state) {
      case 'connected': {
        badge = '<span class="badge ok">Connected</span>';
        const scopes = health.scope.split(',').filter(Boolean).map((s) => `<code>${esc(s)}</code>`).join(', ') || 'none';
        const missing = health.missing.length
          ? `<p><span class="badge warn">Permissions needed</span> This app also needs: ${health.missing.map((s) => `<code>${esc(s)}</code>`).join(', ')}.</p>${reconnect}`
          : '';
        details = `<dl>
  <dt>Store</dt><dd>${health.shopName ? `${esc(health.shopName)} (${esc(shop)})` : esc(shop)}</dd>
  <dt>Status</dt><dd>${badge}</dd>
  <dt>Permissions</dt><dd>${scopes}</dd>
</dl>${missing}`;
        break;
      }
      case 'disconnected':
        badge = '<span class="badge bad">Not connected</span>';
        details = `<dl>
  <dt>Store</dt><dd>${esc(shop)}</dd>
  <dt>Status</dt><dd>${badge}</dd>
</dl>
<p>This store is no longer connected to ${esc(app.name)}. Open the app from your Shopify admin to reconnect it.</p>${reconnect}`;
        break;
      case 'unknown':
        badge = '<span class="badge warn">Unable to check</span>';
        details = `<dl>
  <dt>Store</dt><dd>${esc(shop)}</dd>
  <dt>Status</dt><dd>${badge}</dd>
</dl>
<p>We couldn't check the connection right now. This is usually temporary; please try again in a few minutes.</p>
<a class="button" href="/status">Check again</a>`;
        break;
    }
    return page(
      `${app.name}: status`,
      `<h1>${esc(app.name)}</h1>
<p>${esc(app.description)}</p>
${details}
<footer><a href="${safeHref(app.supportUrl)}">Support</a> · <a href="${safeHref(app.privacyPolicyUrl)}">Privacy policy</a></footer>`,
    );
  }
}
