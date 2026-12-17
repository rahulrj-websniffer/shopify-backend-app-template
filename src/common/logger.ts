import { AsyncLocalStorage } from 'node:async_hooks';
import type { LoggerService } from '@nestjs/common';

/**
 * Structured JSON logging with request/job context.
 *
 * Rules (enforced here, not by callers):
 * - Keys that can carry secrets or customer data are dropped.
 * - Strings are scrubbed of anything shaped like a Shopify token, a query
 *   string or an hmac/code/state parameter.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogContext {
  requestId?: string;
  shop?: string;
  jobId?: string;
}

const context = new AsyncLocalStorage<LogContext>();

export function runWithLogContext<T>(ctx: LogContext, fn: () => T): T {
  return context.run({ ...context.getStore(), ...ctx }, fn);
}

/** Adds fields (e.g. shop) to the current context once they are known. */
export function setLogContext(fields: LogContext): void {
  const store = context.getStore();
  if (store) Object.assign(store, fields);
}

type Sink = (line: string) => void;
let sink: Sink = (line) => process.stdout.write(`${line}\n`);
let minLevel: LogLevel = 'info';
let environment: string | undefined;

/** `env` is added to every line, so logs from several deployments can share one sink. */
export function configureLogging(options: { level?: LogLevel; sink?: Sink; env?: string }): void {
  if (options.level) minLevel = options.level;
  if (options.sink) sink = options.sink;
  if (options.env) environment = options.env;
}

const SENSITIVE_KEY =
  /token|secret|password|passwd|authorization|cookie|hmac|signature|^code$|^state$|nonce|payload|body|query|^email$|^phone$|customer|^key$|apikey|api_key|credential/i;

const SECRET_PATTERNS: [RegExp, string][] = [
  [/\bshp(at|ua|ca|pa|ss|rt)_[A-Za-z0-9_-]+/g, '[redacted-token]'],
  [/\b(access_token|refresh_token|client_secret|code|hmac|state|signature|session|token)=([^&\s"']+)/gi, '$1=[redacted]'],
  [/(\/[^\s?"']*)\?[^\s"']*/g, '$1?[query-redacted]'],
  [/(stateFromCookie|state|code|hmac)(["']?\s*[:=]\s*["']?)[A-Za-z0-9._-]{6,}/gi, '$1$2[redacted]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]'],
];

export function scrub(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out.length > 2000 ? `${out.slice(0, 2000)}…` : out;
}

function sanitize(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrub(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return describeError(value);
  if (depth > 4) return '[depth]';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => sanitize(v, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY.test(k) ? '[redacted]' : sanitize(v, depth + 1);
    }
    return out;
  }
  return typeof value;
}

/** Error summary safe for logs: name, scrubbed message, HTTP status if any. No stack bodies with data. */
export function describeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { message: scrub(String(error)) };
  const out: Record<string, unknown> = { name: error.name, message: scrub(error.message) };
  const status = (error as { response?: { code?: unknown } }).response?.code;
  if (typeof status === 'number') out.status = status;
  if (error.stack) {
    out.stack = scrub(error.stack.split('\n').slice(1, 8).join('\n'));
  }
  return out;
}

export class Logger {
  constructor(private readonly scope: string) {}

  debug(msg: string, fields?: Record<string, unknown>): void {
    this.write('debug', msg, fields);
  }
  info(msg: string, fields?: Record<string, unknown>): void {
    this.write('info', msg, fields);
  }
  warn(msg: string, fields?: Record<string, unknown>): void {
    this.write('warn', msg, fields);
  }
  error(msg: string, fields?: Record<string, unknown>): void {
    this.write('error', msg, fields);
  }

  private write(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
    if (ORDER[level] < ORDER[minLevel]) return;
    const entry: Record<string, unknown> = {
      time: new Date().toISOString(),
      level,
      ...(environment ? { env: environment } : {}),
      scope: this.scope,
      msg: scrub(msg),
      ...context.getStore(),
      ...(fields ? (sanitize(fields) as Record<string, unknown>) : {}),
    };
    try {
      sink(JSON.stringify(entry));
    } catch {
      // Logging must never take the process down.
    }
  }
}

/** Routes NestJS's own log calls through the JSON logger. */
export class NestJsonLogger implements LoggerService {
  private readonly out = new Logger('nest');
  private write(level: LogLevel, message: unknown, optional: unknown[]): void {
    const scope = typeof optional.at(-1) === 'string' ? (optional.at(-1) as string) : undefined;
    this.out[level](typeof message === 'string' ? message : JSON.stringify(sanitize(message)), scope ? { context: scope } : undefined);
  }
  log(message: unknown, ...optional: unknown[]): void {
    this.write('info', message, optional);
  }
  error(message: unknown, ...optional: unknown[]): void {
    this.write('error', message, optional.filter((o) => typeof o === 'string' && !o.includes('\n')));
  }
  warn(message: unknown, ...optional: unknown[]): void {
    this.write('warn', message, optional);
  }
  debug(message: unknown, ...optional: unknown[]): void {
    this.write('debug', message, optional);
  }
  verbose(message: unknown, ...optional: unknown[]): void {
    this.write('debug', message, optional);
  }
}
