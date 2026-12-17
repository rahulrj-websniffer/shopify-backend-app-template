import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { AppModule, type AppModuleOptions } from './app.module.js';
import { CALLBACK_PATH } from './auth/auth.controller.js';
import { STYLE_HASH, messagePage } from './common/html.js';
import { Logger, NestJsonLogger, configureLogging, runWithLogContext } from './common/logger.js';
import type { AppConfig } from './config/env.js';
import { Lifecycle } from './health/lifecycle.js';
import { WorkerService } from './jobs/worker.service.js';
import { SchedulerService } from './jobs/scheduler.service.js';

const httpLog = new Logger('http');
const shutdownLog = new Logger('shutdown');

/** Builds the Nest application (not yet listening). Used by main.ts and the tests. */
export async function createApp(config: AppConfig, options: AppModuleOptions = {}): Promise<NestExpressApplication> {
  configureLogging({ level: config.logLevel, env: config.appEnv });
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config, options), {
    rawBody: true, // webhook signatures are computed over the exact bytes
    bodyParser: true,
    logger: new NestJsonLogger(),
  });
  app.useBodyParser('json', { limit: '5mb' });
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use(requestContext);
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'none'"],
          styleSrc: [STYLE_HASH],
          imgSrc: ["'self'", 'data:'],
          baseUri: ["'none'"],
          formAction: ["'none'"],
          frameAncestors: ["'none'"],
        },
      },
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );

  // Install routes only: never webhooks (Shopify sends bursts) or health checks.
  const limiter = rateLimit({
    windowMs: 60_000,
    limit: config.installRateLimitPerMinute,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).type('html').send(messagePage('Too many requests', 'Please wait a minute and try again.'));
    },
  });
  const limitedPaths = new Set(['/', CALLBACK_PATH, '/status']);
  app.use((req: Request, res: Response, next: NextFunction) => (limitedPaths.has(req.path) ? limiter(req, res, next) : next()));

  return app;
}

/** Request ID + JSON access log. Logs the path only, never the query string. */
function requestContext(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.headers['x-request-id'];
  const requestId = typeof incoming === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(incoming) ? incoming : randomUUID();
  res.setHeader('X-Request-Id', requestId);
  const started = process.hrtime.bigint();
  runWithLogContext({ requestId }, () => {
    res.on('finish', () => {
      if (req.path.startsWith('/health/')) return;
      httpLog.info('request', {
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs: Number((process.hrtime.bigint() - started) / 1_000_000n),
      });
    });
    next();
  });
}

/**
 * Graceful shutdown: fail readiness, stop taking new connections and jobs,
 * let current requests and jobs finish, then close the pools.
 */
export function installShutdownHandlers(app: NestExpressApplication, config: AppConfig): void {
  let started = false;
  const shutdown = async (signal: string) => {
    if (started) return;
    started = true;
    shutdownLog.info('shutting down', { signal });
    const force = setTimeout(() => {
      shutdownLog.error('shutdown timed out; exiting');
      process.exit(1);
    }, config.shutdownTimeoutMs);
    force.unref();
    try {
      app.get(Lifecycle).shuttingDown = true;
      app.get(SchedulerService).stop();
      const server: Server = app.getHttpServer();
      const httpClosed = new Promise<void>((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
        server.closeIdleConnections();
      });
      await Promise.all([httpClosed, app.get(WorkerService).stop()]);
      await app.close(); // runs shutdown hooks; Database closes its pools last
      shutdownLog.info('shutdown complete');
      process.exit(0);
    } catch (error) {
      shutdownLog.error('error during shutdown', { error: String(error) });
      process.exit(1);
    }
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}
