/** HTTP status of a library HttpResponseError (typed loosely by the library). */
export function httpStatusOf(error: unknown): number | undefined {
  const code = (error as { response?: { code?: unknown } } | null)?.response?.code;
  return typeof code === 'number' ? code : undefined;
}

/** The store has no usable connection: the merchant must open the app again. */
export class ShopNotConnectedError extends Error {
  constructor(readonly shop: string, reason = 'not connected') {
    super(`Shop ${shop} is ${reason}: the merchant must reopen the app`);
    this.name = 'ShopNotConnectedError';
  }
}

/** Temporary failure (429, 5xx, network). Tokens were kept; try again later. */
export class ShopifyRetryableError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs?: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'ShopifyRetryableError';
  }
}

/** A mutation timed out or got a 5xx: it may or may not have been applied. Not retried. */
export class MutationOutcomeUnknownError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'MutationOutcomeUnknownError';
  }
}

export interface GraphqlErrorDetail {
  message: string;
  path?: (string | number)[];
  extensions?: Record<string, unknown>;
}

/** The API answered with GraphQL `errors`. */
export class ShopifyGraphqlError extends Error {
  constructor(readonly errors: GraphqlErrorDetail[]) {
    super(`GraphQL error: ${errors.map((e) => e.message).join('; ').slice(0, 500)}`);
    this.name = 'ShopifyGraphqlError';
  }
}

export interface UserError {
  field?: string[] | null;
  message: string;
  code?: string | null;
}

/** A mutation returned `userErrors`. */
export class ShopifyUserErrorsError extends Error {
  constructor(
    readonly mutation: string,
    readonly userErrors: UserError[],
  ) {
    super(`${mutation} failed: ${userErrors.map((e) => e.message).join('; ').slice(0, 500)}`);
    this.name = 'ShopifyUserErrorsError';
  }
}
