import { Controller, Inject, Post, Req, Res } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { WebhookValidationErrorReason } from '@shopify/shopify-api';
import type { Request, Response } from 'express';
import { Logger, describeError, setLogContext } from '../common/logger.js';
import { normalizeShop } from '../auth/shop-domain.js';
import { JobsRepository } from '../jobs/jobs.repository.js';
import { SHOPIFY_API, type ShopifyApi } from '../shopify/shopify-api.provider.js';

export const WEBHOOK_PATH = '/webhooks/shopify';
const log = new Logger('webhooks');

/**
 * Every Shopify webhook, including the privacy topics. Verifies the HMAC on
 * the raw body, stores the delivery as a job and answers 200 straight away;
 * the work happens in the worker. A failed insert answers 500 so Shopify
 * redelivers.
 */
@Controller()
export class WebhooksController {
  constructor(
    @Inject(SHOPIFY_API) private readonly api: ShopifyApi,
    private readonly jobs: JobsRepository,
  ) {}

  @Post('webhooks/shopify')
  async receive(@Req() req: RawBodyRequest<Request>, @Res() res: Response): Promise<void> {
    const rawBody = req.rawBody?.toString('utf8') ?? '';
    const result = await this.api.webhooks
      .validate({ rawBody, rawRequest: req, rawResponse: res })
      .catch(() => ({ valid: false as const, reason: WebhookValidationErrorReason.InvalidHmac }));

    if (!result.valid) {
      const unauthenticated =
        result.reason === WebhookValidationErrorReason.InvalidHmac ||
        result.reason === WebhookValidationErrorReason.MissingHmac;
      log.warn('rejected webhook', { reason: result.reason });
      res.sendStatus(unauthenticated ? 401 : 400);
      return;
    }

    const shop = normalizeShop(result.domain);
    if (!shop) {
      log.warn('rejected webhook with an invalid shop domain');
      res.sendStatus(400);
      return;
    }
    setLogContext({ shop });

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      log.warn('rejected webhook with a body that is not JSON', { topic: result.topic });
      res.sendStatus(400);
      return;
    }

    const triggeredAt = result.triggeredAt ? new Date(result.triggeredAt) : null;
    try {
      const inserted = await this.jobs.enqueue({
        kind: 'webhook',
        topic: result.topic,
        shop,
        dedupeKey: `webhook:${result.webhookId}`,
        payload,
        triggeredAt: triggeredAt && !Number.isNaN(triggeredAt.getTime()) ? triggeredAt : null,
        meta: {
          webhookId: result.webhookId,
          apiVersion: result.apiVersion,
          ...('eventId' in result && result.eventId ? { eventId: result.eventId } : {}),
        },
      });
      log.info(inserted ? 'webhook queued' : 'duplicate webhook ignored', { topic: result.topic });
    } catch (error) {
      log.error('could not store webhook; asking Shopify to retry', { topic: result.topic, error: describeError(error) });
      res.sendStatus(500);
      return;
    }
    res.sendStatus(200);
  }
}
