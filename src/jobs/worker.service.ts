import { BeforeApplicationShutdown, Inject, Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { Logger, describeError, runWithLogContext, scrub } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { JobHandlers } from './job-handlers.js';
import { Job, JobsRepository } from './jobs.repository.js';

const log = new Logger('worker');
const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;

/**
 * Polls the jobs table and runs due jobs, up to WORKER_CONCURRENCY at once.
 * Started only when RUN_WORKER is true. On shutdown it stops claiming and
 * waits for running jobs to finish.
 */
@Injectable()
export class WorkerService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly running = new Set<Promise<void>>();
  private stopping = false;
  private loop?: Promise<void>;
  private wake?: () => void;

  constructor(
    private readonly jobs: JobsRepository,
    private readonly handlers: JobHandlers,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.runWorker) this.start();
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  start(): void {
    if (this.loop) return;
    this.stopping = false;
    this.loop = this.run();
    log.info('worker started', { concurrency: this.config.worker.concurrency });
  }

  /** Stops claiming jobs and waits for the running ones. */
  async stop(): Promise<void> {
    if (!this.loop) return;
    this.stopping = true;
    this.wake?.();
    await this.loop;
    await Promise.allSettled([...this.running]);
    this.loop = undefined;
    log.info('worker stopped');
  }

  get activeJobs(): number {
    return this.running.size;
  }

  private async run(): Promise<void> {
    const { concurrency, pollMs } = this.config.worker;
    while (!this.stopping) {
      const free = concurrency - this.running.size;
      let claimed: Job[] = [];
      if (free > 0) {
        try {
          claimed = await this.jobs.claim(free);
        } catch (error) {
          log.error('could not claim jobs', { error: describeError(error) });
        }
      }
      for (const job of claimed) {
        const task: Promise<void> = this.execute(job).finally(() => {
          this.running.delete(task);
          this.wake?.();
        });
        this.running.add(task);
      }
      // A full batch suggests more work is waiting; otherwise sleep until the
      // next poll or until a running job finishes.
      if (free > 0 && claimed.length === free) continue;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollMs);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = undefined;
    }
  }

  private execute(job: Job): Promise<void> {
    return runWithLogContext({ jobId: job.id, ...(job.shop ? { shop: job.shop } : {}) }, async () => {
      if (job.attempts > job.maxAttempts) {
        // Claimed again after its worker died on the last attempt.
        await this.jobs.fail(job, 'worker stopped during the final attempt', 0);
        log.error('job failed permanently', { kind: job.kind, topic: job.topic, attempts: job.attempts });
        return;
      }
      const heartbeat = setInterval(() => {
        this.jobs.heartbeat(job).catch((error) => log.warn('job heartbeat failed', { error: describeError(error) }));
      }, (this.config.worker.leaseSeconds * 1000) / 3);
      heartbeat.unref();
      const started = Date.now();
      try {
        const outcome = await this.handlers.run(job);
        await this.jobs.succeed(job, outcome);
        log.info('job succeeded', { kind: job.kind, topic: job.topic, attempt: job.attempts, durationMs: Date.now() - started });
      } catch (error) {
        const delay = this.backoffMs(job.attempts, (error as { retryAfterMs?: number }).retryAfterMs);
        const message = scrub(`${(error as Error)?.name ?? 'Error'}: ${(error as Error)?.message ?? String(error)}`);
        try {
          const result = await this.jobs.fail(job, message, delay);
          if (result === 'failed') {
            log.error('job failed permanently', { kind: job.kind, topic: job.topic, attempts: job.attempts, error: describeError(error) });
          } else {
            log.warn('job failed; will retry', { kind: job.kind, topic: job.topic, attempt: job.attempts, retryInMs: delay, error: describeError(error) });
          }
        } catch (saveError) {
          // The lease will expire and another worker will pick the job up.
          log.error('could not record job failure', { error: describeError(saveError) });
        }
      } finally {
        clearInterval(heartbeat);
      }
    });
  }

  private backoffMs(attempt: number, retryAfterMs?: number): number {
    const base = this.config.worker.retryBaseMs * 2 ** Math.max(0, attempt - 1);
    const jittered = base * (0.8 + Math.random() * 0.4);
    return Math.min(Math.max(jittered, retryAfterMs ?? 0), MAX_BACKOFF_MS);
  }
}
