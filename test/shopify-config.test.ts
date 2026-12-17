import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, it } from 'node:test';

// `shopify app config link` rewrites shopify.app.toml from the Partner
// Dashboard, which can silently drop the webhook subscriptions or change the
// callback path. These checks catch that before it reaches `shopify app deploy`.
const appConfigs = readdirSync('.').filter((f) => /^shopify\.app(\.[\w-]+)?\.toml$/.test(f));

describe('Shopify CLI configuration', () => {
  it('has at least one app config', () => {
    assert.ok(appConfigs.includes('shopify.app.toml'));
  });

  for (const file of appConfigs) {
    describe(file, () => {
      const text = readFileSync(file, 'utf8');

      it('is a non-embedded app', () => {
        assert.match(text, /^embedded\s*=\s*false\s*$/m);
      });

      it('redirects to /auth/callback', () => {
        const urls = /redirect_urls\s*=\s*\[([^\]]*)\]/.exec(text)?.[1] ?? '';
        assert.match(urls, /\/auth\/callback"/);
      });

      it('subscribes to app/uninstalled and the compliance topics', () => {
        assert.match(text, /topics\s*=\s*\[\s*"app\/uninstalled"\s*\]\s*\nuri\s*=\s*"[^"]*\/webhooks\/shopify"/);
        assert.match(
          text,
          /compliance_topics\s*=\s*\[\s*"customers\/data_request",\s*"customers\/redact",\s*"shop\/redact"\s*\]\s*\nuri\s*=\s*"[^"]*\/webhooks\/shopify"/,
        );
      });

      it('declares a webhook API version and access scopes', () => {
        assert.match(text, /^api_version\s*=\s*"\d{4}-\d{2}"/m);
        assert.match(text, /^scopes\s*=\s*"[a-z_,]+"/m);
      });
    });
  }

  it('gives every environment its own Shopify app and the same scopes', () => {
    const field = (file: string, name: string) =>
      new RegExp(`^${name}\\s*=\\s*"([^"]*)"`, 'm').exec(readFileSync(file, 'utf8'))?.[1];
    const ids = appConfigs.map((f) => field(f, 'client_id')).filter(Boolean);
    assert.equal(new Set(ids).size, ids.length, 'two app configs share a client_id');
    const scopes = new Set(appConfigs.map((f) => field(f, 'scopes')?.split(',').sort().join(',')));
    assert.equal(scopes.size, 1, 'access scopes differ between app configs');
  });

  it('shopify.web.toml points the CLI at the backend routes', () => {
    const text = readFileSync('shopify.web.toml', 'utf8');
    assert.match(text, /^webhooks_path\s*=\s*"\/webhooks\/shopify"/m);
    assert.match(text, /^auth_callback_path\s*=\s*"\/auth\/callback"/m);
  });
});
