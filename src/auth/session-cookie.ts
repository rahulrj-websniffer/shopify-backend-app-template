import { createHmac, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { normalizeShop } from './shop-domain.js';

export const SESSION_COOKIE = 'app_session';
export const SCOPE_RETRY_COOKIE = 'app_scope_retry';
const SESSION_TTL_SECONDS = 30 * 60;
const SCOPE_RETRY_TTL_SECONDS = 5 * 60;

/**
 * Short-lived signed cookies. Set only after a request Shopify signed (App URL
 * with valid HMAC, or a completed OAuth callback), so holding one proves the
 * browser came from that store's admin recently.
 *
 * Value: base64url(JSON {s: shop, p: purpose, e: expiry}) + "." + HMAC-SHA256.
 */
@Injectable()
export class SessionCookies {
  private readonly secure: boolean;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.secure = config.shopify.appUrl.protocol === 'https:';
  }

  setSession(res: Response, shop: string): void {
    this.set(res, SESSION_COOKIE, shop, 'session', SESSION_TTL_SECONDS);
  }

  readSession(req: Request): string | null {
    return this.read(req, SESSION_COOKIE, 'session');
  }

  /** Marks that we just sent this shop to OAuth for missing scopes (loop guard). */
  setScopeRetry(res: Response, shop: string): void {
    this.set(res, SCOPE_RETRY_COOKIE, shop, 'scope-retry', SCOPE_RETRY_TTL_SECONDS);
  }

  hasScopeRetry(req: Request, shop: string): boolean {
    return this.read(req, SCOPE_RETRY_COOKIE, 'scope-retry') === shop;
  }

  clear(res: Response, name: string): void {
    res.clearCookie(name, { path: '/', httpOnly: true, secure: this.secure, sameSite: 'lax' });
  }

  private set(res: Response, name: string, shop: string, purpose: string, ttl: number): void {
    const body = Buffer.from(JSON.stringify({ s: shop, p: purpose, e: Math.floor(Date.now() / 1000) + ttl })).toString('base64url');
    res.cookie(name, `${body}.${this.sign(body)}`, {
      httpOnly: true,
      secure: this.secure,
      sameSite: 'lax',
      path: '/',
      maxAge: ttl * 1000,
    });
  }

  private read(req: Request, name: string, purpose: string): string | null {
    const raw = readCookie(req, name);
    if (!raw) return null;
    const dot = raw.lastIndexOf('.');
    if (dot <= 0) return null;
    const body = raw.slice(0, dot);
    const given = Buffer.from(raw.slice(dot + 1), 'base64url');
    const expected = Buffer.from(this.sign(body), 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    try {
      const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { s?: unknown; p?: unknown; e?: unknown };
      if (data.p !== purpose || typeof data.e !== 'number' || data.e < Date.now() / 1000) return null;
      return normalizeShop(data.s);
    } catch {
      return null;
    }
  }

  private sign(body: string): string {
    return createHmac('sha256', this.config.sessionSecret).update(body).digest('base64url');
  }
}

/** Minimal cookie header parser (no cookie-parser dependency). */
export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}
