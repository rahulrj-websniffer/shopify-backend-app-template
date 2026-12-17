import { Controller, Get, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Logger, describeError } from '../common/logger.js';
import { Database } from '../db/database.js';
import { Lifecycle } from './lifecycle.js';

const log = new Logger('health');

@Controller('health')
export class HealthController {
  constructor(
    private readonly db: Database,
    private readonly lifecycle: Lifecycle,
  ) {}

  /** The process is up. */
  @Get('live')
  live(@Res() res: Response): void {
    res.status(200).json({ status: 'ok' });
  }

  /** The process can serve traffic: not shutting down and the database answers. */
  @Get('ready')
  async ready(@Res() res: Response): Promise<void> {
    if (this.lifecycle.shuttingDown) {
      res.status(503).json({ status: 'shutting-down' });
      return;
    }
    try {
      await this.db.ping();
      res.status(200).json({ status: 'ok' });
    } catch (error) {
      log.warn('readiness check failed', { error: describeError(error) });
      res.status(503).json({ status: 'database-unavailable' });
    }
  }
}
