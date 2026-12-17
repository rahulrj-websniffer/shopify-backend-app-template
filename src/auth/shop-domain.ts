/**
 * Shopify's documented shop hostname format, anchored at both ends. Stricter
 * than the library's sanitizeShop (which also accepts admin URLs, trailing
 * slashes and other Shopify domains); every shop key in the database matches it.
 */
const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

export function normalizeShop(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 255) return null;
  const shop = input.trim().toLowerCase();
  return SHOP_DOMAIN.test(shop) ? shop : null;
}

/** Where a merchant opens this app from their admin (used for retry links). */
export function adminAppUrl(shop: string, apiKey: string): string {
  return `https://${shop}/admin/apps/${encodeURIComponent(apiKey)}`;
}
