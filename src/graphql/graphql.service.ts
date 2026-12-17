import { Inject, Injectable } from '@nestjs/common';
import {
  GraphqlQueryError,
  HttpInternalError,
  HttpRequestError,
  HttpResponseError,
  HttpThrottlingError,
} from '@shopify/shopify-api';
import { Logger } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import {
  GraphqlErrorDetail,
  MutationOutcomeUnknownError,
  ShopifyGraphqlError,
  ShopifyRetryableError,
  ShopifyUserErrorsError,
  UserError,
  httpStatusOf,
} from '../shopify/errors.js';
import { TokenService } from '../shopify/token.service.js';

export interface GraphqlRequestOptions {
  variables?: Record<string, unknown>;
  /** Throttle/transient retries (default GRAPHQL_MAX_RETRIES). */
  maxRetries?: number;
  timeoutMs?: number;
  /**
   * Set true only for a mutation that is safe to repeat (e.g. it sets a value
   * rather than creating something). Then timeouts and 5xx are retried too.
   */
  idempotent?: boolean;
}

export interface GraphqlCost {
  requestedQueryCost?: number;
  actualQueryCost?: number;
  throttleStatus?: { maximumAvailable: number; currentlyAvailable: number; restoreRate: number };
}

export interface GraphqlResult<T> {
  data: T;
  extensions?: { cost?: GraphqlCost } & Record<string, unknown>;
}

/** Longest single wait between retries. */
const MAX_WAIT_MS = 30_000;
const log = new Logger('graphql');

/**
 * Admin GraphQL API client by shop domain.
 *
 * - Every call gets a valid access token from TokenService.
 * - THROTTLED and 429: waits as long as the cost data / Retry-After says, then retries.
 * - 401: refreshes once (only if the rejected token is still stored) and retries once.
 * - Timeout / 5xx: queries retry with backoff; mutations throw
 *   MutationOutcomeUnknownError instead, because they may have been applied.
 */
@Injectable()
export class GraphqlService {
  /** Overridable in tests. */
  sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  constructor(
    private readonly tokens: TokenService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async request<T = Record<string, unknown>>(
    shop: string,
    operation: string,
    options: GraphqlRequestOptions = {},
  ): Promise<GraphqlResult<T>> {
    const maxRetries = options.maxRetries ?? this.config.graphql.maxRetries;
    const timeoutMs = options.timeoutMs ?? this.config.graphql.timeoutMs;
    const mutation = isMutation(operation);
    const repeatable = !mutation || options.idempotent === true;
    let retries = 0;
    let refreshedAfter401 = false;

    for (;;) {
      const { client, handle } = await this.tokens.graphqlClient(shop);
      try {
        const response = await client.request(operation, {
          variables: options.variables,
          retries: 0,
          signal: AbortSignal.timeout(timeoutMs),
        });
        return { data: response.data as T, extensions: response.extensions as GraphqlResult<T>['extensions'] };
      } catch (error) {
        // GraphQL-level errors (HTTP 200 with `errors`).
        if (error instanceof GraphqlQueryError) {
          const details = graphqlErrors(error);
          if (details.some((e) => e.extensions?.code === 'THROTTLED')) {
            // Throttled requests were not executed, so mutations are safe to retry.
            if (retries >= maxRetries) throw new ShopifyRetryableError('GraphQL request still throttled after retries', 1000, { cause: error });
            retries++;
            const wait = throttleWaitMs(error);
            log.warn('throttled; waiting before retry', { shop, waitMs: wait, attempt: retries });
            await this.sleep(wait);
            continue;
          }
          throw new ShopifyGraphqlError(details);
        }
        if (error instanceof HttpThrottlingError) {
          if (retries >= maxRetries) throw new ShopifyRetryableError('GraphQL request still rate limited after retries', 1000, { cause: error });
          retries++;
          const retryAfter = error.response.retryAfter;
          const wait = clamp(retryAfter !== undefined && Number.isFinite(retryAfter) ? retryAfter * 1000 : 1000);
          log.warn('HTTP 429; waiting before retry', { shop, waitMs: wait, attempt: retries });
          await this.sleep(wait);
          continue;
        }
        if (error instanceof HttpInternalError || error instanceof HttpRequestError) {
          // 5xx, timeout or network failure: the operation may have run.
          if (!repeatable) {
            throw new MutationOutcomeUnknownError(
              'Mutation failed with a server error or timeout and was not retried, because it may have been applied',
              { cause: error },
            );
          }
          if (retries >= maxRetries) throw new ShopifyRetryableError('GraphQL request failed after retries', undefined, { cause: error });
          retries++;
          const wait = clamp(500 * 2 ** retries + Math.random() * 250);
          log.warn('transient GraphQL failure; retrying', { shop, waitMs: wait, attempt: retries });
          await this.sleep(wait);
          continue;
        }
        if (error instanceof HttpResponseError && httpStatusOf(error) === 401 && !refreshedAfter401) {
          refreshedAfter401 = true;
          await this.tokens.refreshAfterRejection(handle);
          continue;
        }
        throw error;
      }
    }
  }
}

/**
 * Throws ShopifyUserErrorsError if a mutation payload has userErrors, else
 * returns the payload. Usage:
 *   const { data } = await graphql.request(shop, CREATE, { variables });
 *   const payload = assertNoUserErrors(data.productCreate, 'productCreate');
 */
export function assertNoUserErrors<P extends { userErrors?: UserError[] | null } | null | undefined>(
  payload: P,
  mutation: string,
): NonNullable<P> {
  if (!payload) throw new ShopifyUserErrorsError(mutation, [{ message: 'mutation returned no payload' }]);
  const errors = payload.userErrors ?? [];
  if (errors.length > 0) throw new ShopifyUserErrorsError(mutation, errors);
  return payload;
}

/** True if the document's first operation is a mutation. */
export function isMutation(operation: string): boolean {
  const withoutComments = operation.replace(/#[^\n]*/g, '').replace(/"""[\s\S]*?"""|"(?:[^"\\]|\\.)*"/g, '""');
  const match = /(^|[\s}])(query|mutation|subscription)\b|^\s*\{/.exec(withoutComments);
  return match?.[2] === 'mutation';
}

function graphqlErrors(error: GraphqlQueryError): GraphqlErrorDetail[] {
  const body = error.body as { errors?: { graphQLErrors?: GraphqlErrorDetail[] } } | undefined;
  return body?.errors?.graphQLErrors ?? [{ message: error.message }];
}

/** Waits until enough cost points have been restored for the request. */
function throttleWaitMs(error: GraphqlQueryError): number {
  const cost = (error.body as { extensions?: { cost?: GraphqlCost } } | undefined)?.extensions?.cost;
  const status = cost?.throttleStatus;
  if (cost?.requestedQueryCost !== undefined && status && status.restoreRate > 0) {
    const missing = cost.requestedQueryCost - status.currentlyAvailable;
    return clamp(Math.max(missing, 0) / status.restoreRate * 1000 + 100);
  }
  return 1000;
}

function clamp(ms: number): number {
  return Math.min(Math.max(Math.ceil(ms), 50), MAX_WAIT_MS);
}
