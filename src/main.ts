import { createApp, installShutdownHandlers } from './app.factory.js';
import { Logger, describeError } from './common/logger.js';
import { ConfigError, loadConfig } from './config/env.js';

const log = new Logger('main');

process.on('unhandledRejection', (reason) => log.error('unhandled promise rejection', { error: describeError(reason) }));

try {
  const config = loadConfig();
  const app = await createApp(config);
  installShutdownHandlers(app, config);
  await app.listen(config.port, '0.0.0.0');
  log.info('listening', { appEnv: config.appEnv, port: config.port, web: config.runWeb, worker: config.runWorker });
  if (config.appEnv !== 'development' && config.runWeb && config.trustProxy === false) {
    // Behind a load balancer every request would then appear to come from the
    // proxy, so all merchants would share one install rate-limit bucket.
    log.warn('TRUST_PROXY is false: set it to the number of proxies in front of the app (usually 1) unless clients connect directly');
  }
} catch (error) {
  if (error instanceof ConfigError) {
    process.stderr.write(`${error.message}\nSee .env.example and README.md for every setting.\n`);
  } else {
    log.error('startup failed', { error: describeError(error) });
  }
  process.exit(1);
}
