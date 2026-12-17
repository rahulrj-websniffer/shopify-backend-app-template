import { DynamicModule, Module, Provider, Type } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AppHooks } from './app-hooks/app-hooks.js';
import { appHookProviders } from './app-hooks/providers.js';
import { AuthController } from './auth/auth.controller.js';
import { SessionCookies } from './auth/session-cookie.js';
import { AllExceptionsFilter } from './common/exception.filter.js';
import { APP_CONFIG, type AppConfig } from './config/env.js';
import { Database } from './db/database.js';
import { GraphqlService } from './graphql/graphql.service.js';
import { HealthController } from './health/health.controller.js';
import { Lifecycle } from './health/lifecycle.js';
import { JobHandlers } from './jobs/job-handlers.js';
import { JobsRepository } from './jobs/jobs.repository.js';
import { SchedulerService } from './jobs/scheduler.service.js';
import { WorkerService } from './jobs/worker.service.js';
import { PostgresShopTokenStore } from './shopify/postgres-shop-token.store.js';
import { ShopTokenStore } from './shopify/shop-token.store.js';
import { shopifyApiProvider } from './shopify/shopify-api.provider.js';
import { TokenService } from './shopify/token.service.js';
import { StatusController } from './status/status.controller.js';
import { WebhooksController } from './webhooks/webhooks.controller.js';

export interface AppModuleOptions {
  /** Replace AppHooks (tests use this; apps normally edit AppHooks itself). */
  hooks?: Type<AppHooks>;
}

@Module({})
export class AppModule {
  static forRoot(config: AppConfig, options: AppModuleOptions = {}): DynamicModule {
    const providers: Provider[] = [
      { provide: APP_CONFIG, useValue: config },
      { provide: APP_FILTER, useClass: AllExceptionsFilter },
      shopifyApiProvider,
      Database,
      Lifecycle,
      { provide: ShopTokenStore, useClass: PostgresShopTokenStore },
      TokenService,
      GraphqlService,
      SessionCookies,
      JobsRepository,
      JobHandlers,
      WorkerService,
      SchedulerService,
      ...appHookProviders,
      ...(options.hooks ? [{ provide: AppHooks, useClass: options.hooks }] : []),
    ];
    return {
      module: AppModule,
      controllers: config.runWeb
        ? [HealthController, AuthController, StatusController, WebhooksController]
        : [HealthController],
      providers,
      exports: [TokenService, GraphqlService, JobsRepository, WorkerService, Database],
    };
  }
}
