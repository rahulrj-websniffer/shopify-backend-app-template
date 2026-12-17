import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { Database } from '../db/database.js';

export type JobKind = 'webhook' | 'installed' | 'maintenance' | 'renew-token';
export type JobStatus = 'pending' | 'running' | 'succeeded' | 'failed';

export interface Job {
  id: string;
  kind: JobKind;
  topic: string | null;
  shop: string | null;
  dedupeKey: string;
  payload: unknown;
  meta: Record<string, unknown>;
  triggeredAt: Date | null;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  lockToken: string;
  createdAt: Date;
}

export interface NewJob {
  kind: JobKind;
  dedupeKey: string;
  topic?: string | null;
  shop?: string | null;
  payload?: unknown;
  meta?: Record<string, unknown>;
  triggeredAt?: Date | null;
  runAt?: Date;
}

interface JobRow {
  id: string;
  kind: JobKind;
  topic: string | null;
  shop: string | null;
  dedupe_key: string;
  payload: unknown;
  meta: Record<string, unknown>;
  triggered_at: Date | null;
  status: JobStatus;
  attempts: number;
  max_attempts: number;
  lock_token: string;
  created_at: Date;
}

/** Days finished/failed rows are kept. */
export const JOB_RETENTION_DAYS = 30;

@Injectable()
export class JobsRepository {
  constructor(
    private readonly db: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Inserts a job; returns false if one with the same dedupe key exists. */
  async enqueue(job: NewJob): Promise<boolean> {
    const result = await this.db.query(
      `INSERT INTO jobs (kind, topic, shop, dedupe_key, payload, meta, triggered_at, max_attempts, run_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9, now()))
       ON CONFLICT (dedupe_key) DO NOTHING`,
      [
        job.kind,
        job.topic ?? null,
        job.shop ?? null,
        job.dedupeKey,
        job.payload === undefined ? null : JSON.stringify(job.payload),
        JSON.stringify(job.meta ?? {}),
        job.triggeredAt ?? null,
        this.config.worker.maxAttempts,
        job.runAt ?? null,
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Claims up to `limit` due jobs. A job whose lease ran out (its worker
   * crashed or hung) is claimable again. Each claim gets a new lock token, so
   * a worker that lost its lease can't overwrite the new owner's result.
   */
  async claim(limit: number): Promise<Job[]> {
    const lockToken = randomUUID();
    const { rows } = await this.db.query<JobRow>(
      `WITH next AS (
         SELECT id FROM jobs
          WHERE (status = 'pending' AND run_at <= now())
             OR (status = 'running' AND locked_until < now())
          ORDER BY run_at, id
          LIMIT $1
          FOR UPDATE SKIP LOCKED
       )
       UPDATE jobs j
          SET status = 'running',
              attempts = j.attempts + 1,
              locked_until = now() + make_interval(secs => $2),
              lock_token = $3,
              updated_at = now()
         FROM next
        WHERE j.id = next.id
       RETURNING j.id, j.kind, j.topic, j.shop, j.dedupe_key, j.payload, j.meta, j.triggered_at,
                 j.status, j.attempts, j.max_attempts, j.lock_token, j.created_at`,
      [limit, this.config.worker.leaseSeconds, lockToken],
    );
    return rows.map(toJob);
  }

  /** Extends the lease of a running job. Returns false if the lease was lost. */
  async heartbeat(job: Job): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE jobs SET locked_until = now() + make_interval(secs => $3), updated_at = now()
        WHERE id = $1 AND lock_token = $2 AND status = 'running'`,
      [job.id, job.lockToken, this.config.worker.leaseSeconds],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /** Marks success and erases the payload, which may hold customer data. */
  async succeed(job: Job, options: { forgetShop?: boolean } = {}): Promise<void> {
    await this.db.query(
      `UPDATE jobs
          SET status = 'succeeded', payload = NULL, meta = '{}'::jsonb, last_error = NULL,
              shop = CASE WHEN $3 THEN NULL ELSE shop END,
              locked_until = NULL, finished_at = now(), updated_at = now()
        WHERE id = $1 AND lock_token = $2`,
      [job.id, job.lockToken, options.forgetShop === true],
    );
  }

  /** Schedules a retry after `delayMs`, or marks the job failed when out of attempts. */
  async fail(job: Job, error: string, delayMs: number): Promise<'retry' | 'failed'> {
    const final = job.attempts >= job.maxAttempts;
    await this.db.query(
      `UPDATE jobs
          SET status = $3, last_error = $4, locked_until = NULL, updated_at = now(),
              run_at = CASE WHEN $3 = 'pending' THEN now() + make_interval(secs => $5) ELSE run_at END,
              finished_at = CASE WHEN $3 = 'failed' THEN now() ELSE NULL END
        WHERE id = $1 AND lock_token = $2`,
      [job.id, job.lockToken, final ? 'failed' : 'pending', error.slice(0, 1000), delayMs / 1000],
    );
    return final ? 'failed' : 'retry';
  }

  /** Deletes every job row for a shop except `keepId` (shop/redact). */
  async deleteForShop(shop: string, keepId?: string): Promise<number> {
    const result = await this.db.query('DELETE FROM jobs WHERE shop = $1 AND id IS DISTINCT FROM $2', [shop, keepId ?? null]);
    return result.rowCount ?? 0;
  }

  /** Deletes succeeded and failed rows finished more than `days` ago. */
  async deleteFinishedOlderThan(days = JOB_RETENTION_DAYS): Promise<number> {
    const result = await this.db.query(
      `DELETE FROM jobs WHERE status IN ('succeeded', 'failed') AND finished_at < now() - make_interval(days => $1)`,
      [days],
    );
    return result.rowCount ?? 0;
  }
}

function toJob(row: JobRow): Job {
  return {
    id: String(row.id),
    kind: row.kind,
    topic: row.topic,
    shop: row.shop,
    dedupeKey: row.dedupe_key,
    payload: row.payload,
    meta: row.meta,
    triggeredAt: row.triggered_at,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    lockToken: row.lock_token,
    createdAt: row.created_at,
  };
}
