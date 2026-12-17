import { Injectable } from '@nestjs/common';
import { AppHooks, type CustomerDataRequestEvent, type CustomerRedactEvent } from '../app-hooks/app-hooks.js';
import { Logger } from '../common/logger.js';
import { ShopNotConnectedError } from '../shopify/errors.js';
import { TokenService } from '../shopify/token.service.js';
import { Job, JobsRepository } from './jobs.repository.js';

export const TOPICS = {
  APP_UNINSTALLED: 'APP_UNINSTALLED',
  CUSTOMERS_DATA_REQUEST: 'CUSTOMERS_DATA_REQUEST',
  CUSTOMERS_REDACT: 'CUSTOMERS_REDACT',
  SHOP_REDACT: 'SHOP_REDACT',
} as const;

/** Refresh tokens with fewer than this many days left are renewed daily. */
export const RENEW_WITHIN_DAYS = 30;

const log = new Logger('jobs');

export interface HandlerOutcome {
  /** Remove the shop domain from the finished job row too (shop/redact). */
  forgetShop?: boolean;
}

/** Runs one claimed job. Throwing schedules a retry. */
@Injectable()
export class JobHandlers {
  constructor(
    private readonly hooks: AppHooks,
    private readonly tokens: TokenService,
    private readonly jobs: JobsRepository,
  ) {}

  async run(job: Job): Promise<HandlerOutcome> {
    switch (job.kind) {
      case 'webhook':
        return this.webhook(job);
      case 'installed': {
        const meta = job.meta as { isNewInstall?: boolean; scope?: string; installedAt?: string };
        await this.hooks.onInstalled({
          shop: requireShop(job),
          isNewInstall: meta.isNewInstall === true,
          scopes: (meta.scope ?? '').split(',').filter(Boolean),
          installedAt: new Date(meta.installedAt ?? job.createdAt),
        });
        return {};
      }
      case 'maintenance':
        await this.maintenance(job);
        return {};
      case 'renew-token':
        try {
          await this.tokens.renew(requireShop(job));
        } catch (error) {
          if (error instanceof ShopNotConnectedError) {
            log.warn('store disconnected while renewing its token', { shop: job.shop });
            return {};
          }
          throw error;
        }
        return {};
      default:
        throw new Error(`Unknown job kind ${String(job.kind)}`);
    }
  }

  private async webhook(job: Job): Promise<HandlerOutcome> {
    const shop = requireShop(job);
    const meta = job.meta as { webhookId?: string; eventId?: string; apiVersion?: string };
    switch (job.topic) {
      case TOPICS.APP_UNINSTALLED: {
        // Without a triggered-at header, fall back to when we received it.
        const triggeredAt = job.triggeredAt ?? job.createdAt;
        const deleted = await this.tokens.disconnect(shop, triggeredAt);
        if (deleted) await this.hooks.onUninstalled({ shop, triggeredAt });
        return {};
      }
      case TOPICS.CUSTOMERS_DATA_REQUEST:
        await this.hooks.onCustomerDataRequest({ shop, payload: job.payload as CustomerDataRequestEvent['payload'] });
        return {};
      case TOPICS.CUSTOMERS_REDACT:
        await this.hooks.onCustomerRedact({ shop, payload: job.payload as CustomerRedactEvent['payload'] });
        return {};
      case TOPICS.SHOP_REDACT: {
        // The template's own data goes first, so it's deleted even if the hook keeps failing.
        await this.tokens.deleteShop(shop);
        const jobsDeleted = await this.jobs.deleteForShop(shop, job.id);
        const payload = (job.payload ?? {}) as { shop_id?: number; shop_domain?: string };
        await this.hooks.onShopRedact({
          shop,
          payload: { shop_id: payload.shop_id ?? 0, shop_domain: payload.shop_domain ?? shop },
        });
        log.info('shop data deleted', { shop, jobsDeleted });
        return { forgetShop: true };
      }
      default:
        await this.hooks.onWebhook({
          shop,
          topic: job.topic ?? 'UNKNOWN',
          payload: job.payload,
          webhookId: meta.webhookId ?? job.dedupeKey,
          eventId: meta.eventId,
          apiVersion: meta.apiVersion,
          triggeredAt: job.triggeredAt,
        });
        return {};
    }
  }

  /** Daily: queue token renewals for quiet stores and delete old job rows. */
  private async maintenance(job: Job): Promise<void> {
    const day = job.dedupeKey.split(':')[1] ?? new Date().toISOString().slice(0, 10);
    const shops = await this.tokens.shopsNeedingRenewal(RENEW_WITHIN_DAYS);
    let queued = 0;
    for (const shop of shops) {
      if (await this.jobs.enqueue({ kind: 'renew-token', shop, dedupeKey: `renew-token:${shop}:${day}` })) queued++;
    }
    const deleted = await this.jobs.deleteFinishedOlderThan();
    log.info('daily maintenance done', { renewalsQueued: queued, oldJobsDeleted: deleted });
  }
}

function requireShop(job: Job): string {
  if (!job.shop) throw new Error(`Job ${job.id} has no shop`);
  return job.shop;
}
