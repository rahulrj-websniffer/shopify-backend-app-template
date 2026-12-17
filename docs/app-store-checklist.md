# App Store checklist

What this template already does, and what each app built on it must still do before submitting to the Shopify App Store. Requirements change; check the current [App Store requirements](https://shopify.dev/docs/apps/launch/shopify-app-store/app-store-requirements) before you submit.

## Covered by the template

- [x] **OAuth before anything else** (2.3.2): the App URL starts the authorization code grant immediately for a store that isn't connected; no manual entry of a `myshopify.com` domain anywhere (2.3.1).
- [x] **Redirect to the app UI after approval** (2.3.3): the callback lands on `/status`.
- [x] **Reinstall works** (2.3.4): uninstall deletes the tokens; a stale uninstall that predates a reinstall is ignored.
- [x] **Expiring offline tokens** (3.1.2): `expiring: true` on the callback; tokens refreshed under a lock; refresh tokens renewed daily before their 90 days run out. (Non-expiring tokens are not allowed for public apps; apps still using them are delisted from January 1, 2027.)
- [x] **GraphQL Admin API only** (2.2.4): no REST client is included.
- [x] **Mandatory compliance webhooks**: `customers/data_request`, `customers/redact`, `shop/redact` are subscribed in `shopify.app.toml`, verified, and answered with 200 (401 for an invalid HMAC).
- [x] **`shop/redact` deletes the template's data** for the store (tokens and job rows).
- [x] **A UI merchants can interact with** (2.1.3) and **no raw error pages** (2.1.1): the status page; every error becomes a plain page with a retry link.
- [x] HTTPS-only settings, security headers with a strict CSP, encrypted tokens, no secrets in logs.

## Each app must still

### Scopes
- [ ] Request only the access scopes the app actually uses, in `shopify.app.toml` **and** `SHOPIFY_SCOPES`. Shopify reviews every scope.
- [ ] Use `optional_scopes` for features not every merchant needs.
- [ ] When adding a scope later, deploy the config; merchants are sent through OAuth again the next time they open the app.

### Protected customer data
- [ ] If the app reads customer data (names, emails, phones, addresses), or webhooks with customer fields such as `orders/*` and `customers/*`, request **protected customer data access** in the Partner Dashboard and meet its requirements (data minimisation, retention, encryption, staff access, incident response) for the level you request.
- [ ] Fill in `onCustomerDataRequest` and `onCustomerRedact` in `src/app-hooks/app-hooks.ts` as soon as you store any customer data, and complete each request within 30 days.
- [ ] Extend `onShopRedact` to delete everything your own tables hold for the store.
- [ ] Keep webhook payloads out of logs and your error tracker (the template's logger already drops them).

### Billing
- [ ] Charge only through Shopify's **Billing API** or **Shopify App Pricing** (1.2.1). The template has no billing code: add a subscription check to `onInstalled` / the status page, and handle re-approval after a reinstall (1.2.2).

### Listing and UI
- [ ] App name, icon, listing copy, screenshots, demo store / screencast, support email and privacy policy URL in the Partner Dashboard.
- [ ] Replace `APP_NAME`, `APP_DESCRIPTION`, `SUPPORT_URL`, `PRIVACY_POLICY_URL`; publish a real privacy policy.
- [ ] Build the merchant-facing UI your app needs; `/status` is a starting point, not a settings page.
- [ ] Decide whether the app should be embedded. This template is non-embedded; an embedded app must use session tokens and App Bridge instead (1.1.1).

### Operations
- [ ] Production `application_url` and `redirect_urls` in `shopify.app.toml`, then `shopify app deploy`.
- [ ] Set the alerts in [operations.md](operations.md); plan key rotation and API version upgrades.
- [ ] Test install, reinstall, uninstall, scope changes and the three compliance webhooks on a development store (`shopify app webhook trigger`).
- [ ] Review performance requirements for any storefront-facing work (none in this template).
