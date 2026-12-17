import { Inject, Injectable, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { Logger, describeError } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { JobsRepository } from './jobs.repository.js';

const log = new Logger('scheduler');
const CHECK_EVERY_MS = 60 * 60 * 1000;

/**
 * Queues the daily maintenance job. Every worker instance tries each hour;
 * the dedupe key (one per UTC day) means exactly one job is created per day,
 * and SKIP LOCKED means exactly one worker runs it.
 */
@Injectable()
export class SchedulerService implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly jobs: JobsRepository,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.runWorker) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), CHECK_EVERY_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    this.stop();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async tick(now = new Date()): Promise<boolean> {
    const day = now.toISOString().slice(0, 10);
    try {
      return await this.jobs.enqueue({ kind: 'maintenance', dedupeKey: `maintenance:${day}` });
    } catch (error) {
      log.error('could not queue daily maintenance', { error: describeError(error) });
      return false;
    }
  }
}
