import { Injectable } from '@nestjs/common';

/** Process-wide shutdown flag, read by the readiness check. */
@Injectable()
export class Lifecycle {
  shuttingDown = false;
}
