import { ApiVersion } from '@shopify/shopify-api';
import { z } from 'zod';

/**
 * Every setting the app reads. Validated once at startup; nothing else reads
 * process.env. Variable names that `shopify app dev` injects (SCOPES, HOST,
 * APP_URL, BACKEND_PORT, ...) are accepted as fallbacks.
 */

const bool = (fallback: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => (v === undefined ? fallback : v === 'true' || v === '1'));

const int = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;

const keyring = z.string().transform((value, ctx) => {
  const keys = new Map<string, Buffer>();
  for (const entry of value.split(',').map((s) => s.trim()).filter(Boolean)) {
    const sep = entry.indexOf(':');
    const id = sep > 0 ? entry.slice(0, sep) : '';
    const key = Buffer.from(entry.slice(sep + 1), 'base64');
    if (!KEY_ID.test(id)) {
      ctx.addIssue({ code: 'custom', message: 'each entry must look like <keyId>:<base64 key>, keyId of [A-Za-z0-9_-]{1,32}' });
      return z.NEVER;
    }
    if (key.length !== 32) {
      ctx.addIssue({ code: 'custom', message: `key "${id}" must be 32 bytes, base64 encoded (openssl rand -base64 32)` });
      return z.NEVER;
    }
    if (keys.has(id)) {
      ctx.addIssue({ code: 'custom', message: `key "${id}" is listed twice` });
      return z.NEVER;
    }
    keys.set(id, key);
  }
  if (keys.size === 0) {
    ctx.addIssue({ code: 'custom', message: 'at least one key is required' });
    return z.NEVER;
  }
  return keys;
});

const trustProxy = z
  .string()
  .default('false')
  .transform((v): boolean | number | string => {
    if (v === 'true') return true;
    if (v === 'false') return false;
    if (/^\d+$/.test(v)) return Number(v);
    return v; // e.g. "loopback, 10.0.0.0/8"
  });

export type AppEnv = 'development' | 'staging' | 'production';

/** APP_ENV if set; otherwise development for NODE_ENV development/test, production for production. */
const resolveAppEnv = (appEnv: AppEnv | undefined, nodeEnv: string): AppEnv =>
  appEnv ?? (nodeEnv === 'production' ? 'production' : 'development');

/** Development tunnels: their URLs change on every `shopify app dev`. */
const TUNNEL_HOST = /(^|\.)(trycloudflare\.com|ngrok\.io|ngrok-free\.app|ngrok\.app|loca\.lt)$/i;

const required = (message = 'is required') => z.string({ error: message }).min(1, message);

const buildSchema = (isTest: boolean) => z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
    APP_ENV: z.enum(['development', 'staging', 'production'], { error: 'must be development, staging or production' }).optional(),
    PORT: int(3000, 1, 65535),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).optional(),

    SHOPIFY_API_KEY: required(),
    SHOPIFY_API_SECRET: required(),
    SHOPIFY_SCOPES: required('is required (comma separated, must match shopify.app.toml)'),
    SHOPIFY_API_VERSION: z
      .string()
      .default(ApiVersion.October26)
      .refine((v) => (Object.values(ApiVersion) as string[]).includes(v) && v !== 'unstable', {
        message: `must be a stable version supported by @shopify/shopify-api (${Object.values(ApiVersion).join(', ')})`,
      }),
    APP_URL: z
      .url({ error: 'must be the public https URL of this app, e.g. https://app.example.com' })
      .refine((v) => isTest || v.startsWith('https://'), { message: 'must use https (Shopify requires it)' })
      .refine((v) => {
        const url = new URL(v);
        return url.pathname === '/' && !url.search && !url.hash;
      }, { message: 'must be an origin with no path, e.g. https://app.example.com' }),

    APP_NAME: required('is required (shown on the status page)'),
    APP_DESCRIPTION: required('is required (shown on the status page)'),
    SUPPORT_URL: z.url({ error: 'is required: a URL (https:// or mailto:)' }),
    PRIVACY_POLICY_URL: z.url({ error: 'is required: the URL of your privacy policy' }),

    DATABASE_URL: z.string({ error: 'is required' }).regex(/^postgres(ql)?:\/\//, 'must be a postgres:// URL'),
    DATABASE_POOL_MAX: int(10, 2, 200),
    DATABASE_LOCK_POOL_MAX: int(5, 1, 50),

    TOKEN_ENCRYPTION_KEYS: z.string({ error: 'is required: <keyId>:<base64 32-byte key>[,...]' }).pipe(keyring),
    TOKEN_ENCRYPTION_PRIMARY_KEY_ID: z.string({ error: 'is required' }).regex(KEY_ID, 'must be one of the key IDs in TOKEN_ENCRYPTION_KEYS'),
    TOKEN_ENCRYPTION_LEGACY_KEY_ID: z.string().regex(KEY_ID).optional(),
    SESSION_SECRET: z.string({ error: 'is required (openssl rand -base64 48)' }).min(32, 'must be at least 32 characters (openssl rand -base64 48)'),

    TRUST_PROXY: trustProxy,
    RUN_WEB: bool(true),
    RUN_WORKER: bool(true),
    WORKER_CONCURRENCY: int(4, 1, 64),
    WORKER_POLL_MS: int(1000, 50, 60_000),
    JOB_MAX_ATTEMPTS: int(8, 1, 50),
    JOB_LEASE_SECONDS: int(300, 5, 3600),
    JOB_RETRY_BASE_MS: int(5000, 10, 3_600_000),
    GRAPHQL_MAX_RETRIES: int(4, 0, 20),
    GRAPHQL_TIMEOUT_MS: int(30_000, 1000, 300_000),
    INSTALL_RATE_LIMIT_PER_MINUTE: int(60, 1, 100_000),
    SHUTDOWN_TIMEOUT_MS: int(25_000, 1000, 600_000),
  })
  .superRefine((env, ctx) => {
    const appEnv = resolveAppEnv(env.APP_ENV, env.NODE_ENV);
    if (appEnv !== 'development' && env.NODE_ENV !== 'production') {
      ctx.addIssue({ code: 'custom', path: ['NODE_ENV'], message: `must be production when APP_ENV is ${appEnv}` });
    }
    if (appEnv === 'production' && TUNNEL_HOST.test(new URL(env.APP_URL).hostname)) {
      ctx.addIssue({ code: 'custom', path: ['APP_URL'], message: 'is a development tunnel; production needs its own stable domain' });
    }
    if (!env.TOKEN_ENCRYPTION_KEYS.has(env.TOKEN_ENCRYPTION_PRIMARY_KEY_ID)) {
      ctx.addIssue({ code: 'custom', path: ['TOKEN_ENCRYPTION_PRIMARY_KEY_ID'], message: 'is not in TOKEN_ENCRYPTION_KEYS' });
    }
    if (env.TOKEN_ENCRYPTION_LEGACY_KEY_ID && !env.TOKEN_ENCRYPTION_KEYS.has(env.TOKEN_ENCRYPTION_LEGACY_KEY_ID)) {
      ctx.addIssue({ code: 'custom', path: ['TOKEN_ENCRYPTION_LEGACY_KEY_ID'], message: 'is not in TOKEN_ENCRYPTION_KEYS' });
    }
    if (env.SESSION_SECRET === env.SHOPIFY_API_SECRET) {
      ctx.addIssue({ code: 'custom', path: ['SESSION_SECRET'], message: 'must differ from SHOPIFY_API_SECRET' });
    }
    if (!env.RUN_WEB && !env.RUN_WORKER) {
      ctx.addIssue({ code: 'custom', path: ['RUN_WORKER'], message: 'RUN_WEB and RUN_WORKER cannot both be false' });
    }
  });

export interface AppConfig {
  nodeEnv: 'development' | 'production' | 'test';
  /** Which deployment this is. Each one has its own Shopify app, database and secrets. */
  appEnv: AppEnv;
  port: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  shopify: {
    apiKey: string;
    apiSecret: string;
    scopes: string[];
    apiVersion: ApiVersion;
    appUrl: URL;
  };
  app: { name: string; description: string; supportUrl: string; privacyPolicyUrl: string };
  database: { url: string; poolMax: number; lockPoolMax: number };
  tokenKeys: { keys: ReadonlyMap<string, Buffer>; primaryKeyId: string; legacyKeyId: string | undefined };
  sessionSecret: string;
  trustProxy: boolean | number | string;
  runWeb: boolean;
  runWorker: boolean;
  worker: { concurrency: number; pollMs: number; maxAttempts: number; leaseSeconds: number; retryBaseMs: number };
  graphql: { maxRetries: number; timeoutMs: number };
  installRateLimitPerMinute: number;
  shutdownTimeoutMs: number;
}

export class ConfigError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid configuration:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/** Parses settings; throws ConfigError listing every problem. Never echoes values. */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const pick = (...names: string[]) => names.map((n) => source[n]).find((v) => v !== undefined && v !== '');
  const raw = {
    ...source,
    APP_ENV: pick('APP_ENV'),
    LOG_LEVEL: pick('LOG_LEVEL'),
    PORT: pick('PORT', 'BACKEND_PORT', 'SERVER_PORT'),
    SHOPIFY_SCOPES: pick('SHOPIFY_SCOPES', 'SCOPES'),
    APP_URL: pick('APP_URL', 'HOST', 'SHOPIFY_APP_URL'),
  };
  const result = buildSchema(source.NODE_ENV === 'test').safeParse(raw);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => `${issue.path.join('.') || 'config'}: ${issue.message}`),
    );
  }
  const env = result.data;
  const appEnv = resolveAppEnv(env.APP_ENV, env.NODE_ENV);
  return Object.freeze({
    nodeEnv: env.NODE_ENV,
    appEnv,
    port: env.PORT,
    logLevel: env.LOG_LEVEL ?? (appEnv === 'development' ? 'debug' : 'info'),
    shopify: {
      apiKey: env.SHOPIFY_API_KEY,
      apiSecret: env.SHOPIFY_API_SECRET,
      scopes: env.SHOPIFY_SCOPES.split(',').map((s) => s.trim()).filter(Boolean),
      apiVersion: env.SHOPIFY_API_VERSION as ApiVersion,
      appUrl: new URL(env.APP_URL),
    },
    app: {
      name: env.APP_NAME,
      description: env.APP_DESCRIPTION,
      supportUrl: env.SUPPORT_URL,
      privacyPolicyUrl: env.PRIVACY_POLICY_URL,
    },
    database: { url: env.DATABASE_URL, poolMax: env.DATABASE_POOL_MAX, lockPoolMax: env.DATABASE_LOCK_POOL_MAX },
    tokenKeys: {
      keys: env.TOKEN_ENCRYPTION_KEYS,
      primaryKeyId: env.TOKEN_ENCRYPTION_PRIMARY_KEY_ID,
      legacyKeyId: env.TOKEN_ENCRYPTION_LEGACY_KEY_ID,
    },
    sessionSecret: env.SESSION_SECRET,
    trustProxy: env.TRUST_PROXY,
    runWeb: env.RUN_WEB,
    runWorker: env.RUN_WORKER,
    worker: {
      concurrency: env.WORKER_CONCURRENCY,
      pollMs: env.WORKER_POLL_MS,
      maxAttempts: env.JOB_MAX_ATTEMPTS,
      leaseSeconds: env.JOB_LEASE_SECONDS,
      retryBaseMs: env.JOB_RETRY_BASE_MS,
    },
    graphql: { maxRetries: env.GRAPHQL_MAX_RETRIES, timeoutMs: env.GRAPHQL_TIMEOUT_MS },
    installRateLimitPerMinute: env.INSTALL_RATE_LIMIT_PER_MINUTE,
    shutdownTimeoutMs: env.SHUTDOWN_TIMEOUT_MS,
  });
}

/** Only the database settings, for `npm run migrate`. */
export function loadDatabaseUrl(source: NodeJS.ProcessEnv = process.env): string {
  const parsed = z.string().regex(/^postgres(ql)?:\/\//).safeParse(source.DATABASE_URL);
  if (!parsed.success) throw new ConfigError(['DATABASE_URL: must be a postgres:// URL']);
  return parsed.data;
}

export const APP_CONFIG = Symbol('APP_CONFIG');
