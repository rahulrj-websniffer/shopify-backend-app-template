import { Injectable } from '@nestjs/common';
import { AppHooks } from '../../src/app-hooks/app-hooks.js';

export interface HookCall {
  hook: string;
  shop: string;
  data?: unknown;
}

/** AppHooks that records calls and can be told to fail. */
@Injectable()
export class RecordingHooks extends AppHooks {
  static calls: HookCall[] = [];
  static failWebhook: Error | null = null;
  static webhookDelayMs = 0;

  static reset(): void {
    RecordingHooks.calls = [];
    RecordingHooks.failWebhook = null;
    RecordingHooks.webhookDelayMs = 0;
  }

  override async onInstalled(e: Parameters<AppHooks['onInstalled']>[0]): Promise<void> {
    RecordingHooks.calls.push({ hook: 'onInstalled', shop: e.shop, data: e });
    await Promise.resolve();
  }
  override async onUninstalled(e: Parameters<AppHooks['onUninstalled']>[0]): Promise<void> {
    RecordingHooks.calls.push({ hook: 'onUninstalled', shop: e.shop });
    await Promise.resolve();
  }
  override async onWebhook(e: Parameters<AppHooks['onWebhook']>[0]): Promise<void> {
    RecordingHooks.calls.push({ hook: 'onWebhook', shop: e.shop, data: e });
    if (RecordingHooks.webhookDelayMs) await new Promise((r) => setTimeout(r, RecordingHooks.webhookDelayMs));
    if (RecordingHooks.failWebhook) throw RecordingHooks.failWebhook;
  }
  override async onCustomerDataRequest(e: Parameters<AppHooks['onCustomerDataRequest']>[0]): Promise<void> {
    RecordingHooks.calls.push({ hook: 'onCustomerDataRequest', shop: e.shop, data: e.payload });
    await Promise.resolve();
  }
  override async onCustomerRedact(e: Parameters<AppHooks['onCustomerRedact']>[0]): Promise<void> {
    RecordingHooks.calls.push({ hook: 'onCustomerRedact', shop: e.shop, data: e.payload });
    await Promise.resolve();
  }
  override async onShopRedact(e: Parameters<AppHooks['onShopRedact']>[0]): Promise<void> {
    RecordingHooks.calls.push({ hook: 'onShopRedact', shop: e.shop });
    await Promise.resolve();
  }
}
