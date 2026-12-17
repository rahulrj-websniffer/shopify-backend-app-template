import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import '@shopify/shopify-api/adapters/node';
import { setAbstractFetchFunc } from '@shopify/shopify-api/runtime';

export interface GraphqlCall {
  shop: string;
  token: string;
  query: string;
  variables: unknown;
}

export interface FakeReply {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
  /** Close the socket without answering (simulates a network failure). */
  destroy?: boolean;
}

type GraphqlHandler = (call: GraphqlCall) => FakeReply | undefined;

const rand = (prefix: string) => `${prefix}${randomBytes(16).toString('hex')}`;

/**
 * A stand-in for Shopify's OAuth token endpoint and Admin GraphQL API.
 * Tokens rotate on refresh like the real thing: the old access and refresh
 * tokens stop working.
 */
export class FakeShopify {
  private server?: Server;
  port = 0;

  readonly codes = new Map<string, { shop: string; scope: string }>();
  readonly accessTokens = new Map<string, string>(); // token -> shop
  readonly refreshTokens = new Map<string, string>(); // token -> shop
  /** Every value this server ever issued (for log-leak checks). */
  readonly issuedSecrets: string[] = [];

  codeExchanges = 0;
  refreshCalls = 0;
  refreshDelayMs = 0;
  /** If set, every refresh answers with this status. */
  refreshFailure: 401 | 429 | 503 | null = null;
  accessTokenTtlSeconds = 3600;
  lastExpiringFlag: string | undefined;

  graphqlCalls: GraphqlCall[] = [];
  private graphqlHandlers: GraphqlHandler[] = [];

  constructor(
    readonly apiKey: string,
    readonly apiSecret: string,
  ) {}

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
    // Route the library's https://<shop>/... calls to this server.
    setAbstractFetchFunc(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const headers = new Headers(init?.headers);
      headers.set('x-fake-shop', url.host);
      return fetch(`http://127.0.0.1:${this.port}${url.pathname}${url.search}`, { ...init, headers });
    });
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.closeAllConnections();
      this.server.close(() => resolve());
    });
  }

  issueCode(shop: string, scope: string): string {
    const code = rand('code_');
    this.codes.set(code, { shop, scope });
    this.issuedSecrets.push(code);
    return code;
  }

  /** Queue a one-shot GraphQL answer; return undefined from it to fall through. */
  onGraphql(handler: GraphqlHandler): void {
    this.graphqlHandlers.push(handler);
  }

  resetGraphql(): void {
    this.graphqlHandlers = [];
    this.graphqlCalls = [];
  }

  revokeShop(shop: string): void {
    for (const [t, s] of [...this.accessTokens]) if (s === shop) this.accessTokens.delete(t);
    for (const [t, s] of [...this.refreshTokens]) if (s === shop) this.refreshTokens.delete(t);
  }

  private issuePair(shop: string, scope: string) {
    const access = rand('shpat_');
    const refresh = rand('shprt_');
    this.revokeShop(shop);
    this.accessTokens.set(access, shop);
    this.refreshTokens.set(refresh, shop);
    this.issuedSecrets.push(access, refresh);
    return {
      access_token: access,
      scope,
      expires_in: this.accessTokenTtlSeconds,
      refresh_token: refresh,
      refresh_token_expires_in: 7_776_000,
    };
  }

  private scopes = new Map<string, string>();

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const shop = String(req.headers['x-fake-shop'] ?? '');
    const send = (reply: FakeReply) => {
      if (reply.destroy) {
        req.socket.destroy();
        return;
      }
      res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
      res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
    };

    if (req.url === '/admin/oauth/access_token' && req.method === 'POST') {
      const body = JSON.parse(raw) as Record<string, string>;
      if (body.client_id !== this.apiKey || body.client_secret !== this.apiSecret) {
        return send({ status: 401, body: { error: 'invalid_client' } });
      }
      if (body.grant_type === 'refresh_token') {
        this.refreshCalls++;
        if (this.refreshDelayMs) await new Promise((r) => setTimeout(r, this.refreshDelayMs));
        if (this.refreshFailure === 429) return send({ status: 429, body: { errors: 'Too many requests' }, headers: { 'retry-after': '2' } });
        if (this.refreshFailure === 503) return send({ status: 503, body: { errors: 'Unavailable' } });
        const owner = this.refreshTokens.get(body.refresh_token ?? '');
        if (this.refreshFailure === 401 || owner !== shop) {
          return send({ status: 401, body: { error: 'invalid_request', error_description: 'This request requires an active refresh_token' } });
        }
        return send({ status: 200, body: this.issuePair(shop, this.scopes.get(shop) ?? '') });
      }
      this.codeExchanges++;
      this.lastExpiringFlag = body.expiring;
      const grant = this.codes.get(body.code ?? '');
      this.codes.delete(body.code ?? '');
      if (!grant || grant.shop !== shop) return send({ status: 400, body: { error: 'invalid_request' } });
      this.scopes.set(shop, grant.scope);
      return send({ status: 200, body: this.issuePair(shop, grant.scope) });
    }

    if (/^\/admin\/api\/[^/]+\/graphql\.json$/.test(req.url ?? '') && req.method === 'POST') {
      const token = String(req.headers['x-shopify-access-token'] ?? '');
      const { query, variables } = JSON.parse(raw) as { query: string; variables: unknown };
      const call = { shop, token, query, variables };
      this.graphqlCalls.push(call);
      if (this.accessTokens.get(token) !== shop) {
        return send({ status: 401, body: { errors: '[API] Invalid API key or access token (unrecognized login or wrong password)' } });
      }
      while (this.graphqlHandlers.length) {
        const handler = this.graphqlHandlers.shift()!;
        const reply = handler(call);
        if (reply) return send(reply);
      }
      return send({
        status: 200,
        body: {
          data: /shop\s*\{\s*name/.test(query) ? { shop: { name: 'Fake Store' } } : {},
          extensions: { cost: { requestedQueryCost: 1, actualQueryCost: 1, throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 1999, restoreRate: 100 } } },
        },
      });
    }

    send({ status: 404, body: { errors: 'Not Found' } });
  }
}

export function throttledReply(requested = 50, available = 10, restoreRate = 1000): FakeReply {
  return {
    status: 200,
    body: {
      errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED', documentation: 'https://shopify.dev/api/usage/rate-limits' } }],
      extensions: {
        cost: {
          requestedQueryCost: requested,
          actualQueryCost: null,
          throttleStatus: { maximumAvailable: 2000, currentlyAvailable: available, restoreRate },
        },
      },
    },
  };
}
