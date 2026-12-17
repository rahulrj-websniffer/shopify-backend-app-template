import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Logger, describeError } from './logger.js';
import { messagePage } from './html.js';

const log = new Logger('http');

/** Turns any error into a plain page with no stack trace or internals. */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const req = host.switchToHttp().getRequest<Request>();
    const status = exception instanceof HttpException ? exception.getStatus() : 500;
    if (status >= 500) log.error('unhandled error', { method: req.method, path: req.path, error: describeError(exception) });
    if (res.headersSent) {
      res.end();
      return;
    }
    const title = status === 404 ? 'Page not found' : status < 500 ? 'Request not accepted' : 'Something went wrong';
    const message =
      status === 404
        ? 'There is nothing at this address.'
        : status < 500
          ? 'This request could not be processed.'
          : 'An unexpected error occurred. Please try again in a moment.';
    res.status(status).type('html').send(messagePage(title, message));
  }
}
