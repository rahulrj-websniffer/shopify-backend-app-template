import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module.js';
import { Logger, NestJsonLogger, describeError } from '../common/logger.js';
import { ConfigError, loadConfig } from '../config/env.js';
import { TokenService } from '../shopify/token.service.js';

/**
 * Re-encrypts every stored token with TOKEN_ENCRYPTION_PRIMARY_KEY_ID.
 * Run after adding a new primary key, before removing the old one.
 */
const log = new Logger('reencrypt');
try {
  const config = { ...loadConfig(), runWorker: false };
  const app = await NestFactory.createApplicationContext(AppModule.forRoot(config), { logger: new NestJsonLogger() });
  const count = await app.get(TokenService).reencryptAll();
  log.info('tokens re-encrypted', { stores: count });
  await app.close();
} catch (error) {
  if (error instanceof ConfigError) process.stderr.write(`${error.message}\n`);
  else log.error('re-encryption failed', { error: describeError(error) });
  process.exitCode = 1;
}
