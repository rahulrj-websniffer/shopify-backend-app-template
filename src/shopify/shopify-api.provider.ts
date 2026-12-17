import '@shopify/shopify-api/adapters/node';
import { LogSeverity, shopifyApi, type Shopify } from '@shopify/shopify-api';
import type { Provider } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { Logger } from '../common/logger.js';

export const SHOPIFY_API = Symbol('SHOPIFY_API');
export type ShopifyApi = Shopify;

const libraryLog = new Logger('shopify-api');

export function createShopifyApi(config: AppConfig): ShopifyApi {
  return shopifyApi({
    apiKey: config.shopify.apiKey,
    apiSecretKey: config.shopify.apiSecret,
    scopes: config.shopify.scopes,
    hostName: config.shopify.appUrl.host,
    hostScheme: config.shopify.appUrl.protocol === 'http:' ? 'http' : 'https',
    apiVersion: config.shopify.apiVersion,
    isEmbeddedApp: false,
    logger: {
      level: LogSeverity.Warning,
      httpRequests: false,
      timestamps: false,
      // The library appends a context block (" | {...}") that can include OAuth
      // state values; keep only the message itself.
      log: (severity, message) => {
        const text = message.split(' | {')[0] ?? '';
        if (severity <= LogSeverity.Error) libraryLog.error(text);
        else libraryLog.warn(text);
      },
    },
  });
}

export const shopifyApiProvider: Provider = {
  provide: SHOPIFY_API,
  inject: [APP_CONFIG],
  useFactory: createShopifyApi,
};
