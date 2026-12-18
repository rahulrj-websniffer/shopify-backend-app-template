import { Injectable } from '@nestjs/common';
import { Logger } from '../common/logger.js';
import { GraphqlService } from '../graphql/graphql.service.js';

/*
 * ============================================================================
 *  APP HOOKS: THE ONE PLACE TO ADD YOUR APP'S LOGIC
 * ============================================================================
 *
 * The template calls these methods from background jobs. Everything else
 * (OAuth, tokens, webhook verification, retries, privacy plumbing) is done
 * for you.
 *
 * Rules:
 * 1. Be idempotent. A hook can run more than once for the same event: Shopify
 *    redelivers webhooks, and a job is retried if it throws or its worker
 *    crashes. Use upserts, "already done?" checks and Shopify idempotency keys.
 * 2. Throw to retry. A thrown error retries the job with exponential backoff
 *    (JOB_MAX_ATTEMPTS times), then marks it failed and logs an error.
 * 3. Use `this.graphql.request(shop, ...)` for the Admin API. It refreshes
 *    tokens and handles throttling. Never store or log tokens yourself.
 * 4. Don't log payloads: they can contain customer data.
 * 5. Inject your own services through the constructor, and add their
 *    providers to appHookProviders in src/app-hooks/providers.ts.
 *
 * To receive another webhook topic, add it to shopify.app.toml under
 * [[webhooks.subscriptions]] and handle it in onWebhook.
 */

export interface InstalledEvent {
  shop: string;
  /** False when an installed store re-ran OAuth (for example to grant new scopes). */
  isNewInstall: boolean;
  scopes: string[];
  installedAt: Date;
}

export interface UninstalledEvent {
  shop: string;
  triggeredAt: Date;
}

export interface WebhookEvent {
  shop: string;
  /** Normalised topic, e.g. "PRODUCTS_UPDATE" for products/update. */
  topic: string;
  payload: unknown;
  webhookId: string;
  eventId?: string;
  apiVersion?: string;
  triggeredAt: Date | null;
}

export interface CustomerDataRequestEvent {
  shop: string;
  payload: {
    shop_id: number;
    shop_domain: string;
    orders_requested?: number[];
    customer: { id: number; email?: string; phone?: string };
    data_request: { id: number };
  };
}

export interface CustomerRedactEvent {
  shop: string;
  payload: {
    shop_id: number;
    shop_domain: string;
    customer: { id: number; email?: string; phone?: string };
    orders_to_redact?: number[];
  };
}

export interface ShopRedactEvent {
  shop: string;
  payload: { shop_id: number; shop_domain: string };
}

@Injectable()
export class AppHooks {
  private readonly log = new Logger('app-hooks');

  constructor(protected readonly graphql: GraphqlService) {}

  /**
   * After every successful OAuth: first install, reinstall, or a scope update.
   * Typical uses: create webhooks subscriptions that depend on settings, seed
   * defaults, fetch shop details.
   */
  async onInstalled(event: InstalledEvent): Promise<void> {
    this.log.info('store connected', {
      shop: event.shop,
      isNewInstall: event.isNewInstall,
      scopes: event.scopes,
      installedAt: event.installedAt,
    });
    await Promise.resolve();
  }

  /**
   * After app/uninstalled, once the template has deleted the store's tokens.
   * The store's API can no longer be called. Stop scheduled work for it. Keep
   * its data until shop/redact (48 hours later) unless you have a reason not to.
   */
  async onUninstalled(event: UninstalledEvent): Promise<void> {
    this.log.info('store uninstalled', { shop: event.shop });
    await Promise.resolve();
  }

  /** Every webhook topic other than app/uninstalled and the three privacy topics. */
  async onWebhook(event: WebhookEvent): Promise<void> {
    this.log.info('webhook received with no handler', { shop: event.shop, topic: event.topic });
    await Promise.resolve();
  }

  /**
   * customers/data_request: a customer asked for their data.
   *
   * The template stores no customer data, so there is nothing to export.
   * FILL THIS IN as soon as your app stores anything about customers (names,
   * emails, addresses, order details): collect that customer's data and give
   * it to the merchant within 30 days.
   */
  async onCustomerDataRequest(_event: CustomerDataRequestEvent): Promise<void> {
    await Promise.resolve();
  }

  /**
   * customers/redact: delete a customer's data (sent 5 days after the
   * merchant's request, or later).
   *
   * The template stores no customer data, so there is nothing to delete.
   * FILL THIS IN as soon as your app stores anything about customers: delete
   * or anonymise that customer's data, and data on `orders_to_redact`, within
   * 30 days, unless the law requires you to keep it.
   */
  async onCustomerRedact(_event: CustomerRedactEvent): Promise<void> {
    await Promise.resolve();
  }

  /**
   * shop/redact: sent 48 hours after uninstall. Delete everything your app
   * keeps about this store. The template has already deleted its own data
   * (tokens and queued jobs) before calling this.
   */
  async onShopRedact(event: ShopRedactEvent): Promise<void> {
    this.log.info('store data redacted', { shop: event.shop });
    await Promise.resolve();
  }
}
