/** A store's offline token pair. Only TokenService and the store see this type. */
export interface ShopToken {
  shop: string;
  accessToken: string;
  accessTokenExpires: Date;
  refreshToken: string;
  refreshTokenExpires: Date;
  scope: string;
  installedAt: Date;
}

/** What callers outside the token layer may know about a connection. No token values. */
export interface ShopConnection {
  shop: string;
  scope: string;
  accessTokenExpires: Date;
  refreshTokenExpires: Date;
  installedAt: Date;
}

export abstract class ShopTokenStore {
  abstract find(shop: string): Promise<ShopToken | null>;
  abstract findConnection(shop: string): Promise<ShopConnection | null>;
  abstract save(token: ShopToken): Promise<void>;
  abstract delete(shop: string): Promise<boolean>;
  /** Shops whose refresh token expires before `date` (and hasn't expired yet). */
  abstract findRefreshExpiringBefore(date: Date): Promise<string[]>;
  /** Shops whose stored values aren't encrypted with the primary key. */
  abstract findNeedingReencryption(): Promise<string[]>;
  /**
   * Runs `fn` while holding a lock for this shop across ALL app instances.
   * Every token operation (OAuth callback, refresh, delete) runs inside it.
   */
  abstract withShopLock<T>(shop: string, fn: () => Promise<T>): Promise<T>;
}
