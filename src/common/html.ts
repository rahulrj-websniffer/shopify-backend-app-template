import { createHash } from 'node:crypto';

/** HTML-escapes any value. Every dynamic value in a page goes through this. */
export function esc(value: string | number | null | undefined): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;');
}

/** Only http(s) and mailto links are rendered; anything else becomes "#". */
export function safeHref(url: string): string {
  try {
    const parsed = new URL(url);
    return ['https:', 'http:', 'mailto:'].includes(parsed.protocol) ? esc(parsed.href) : '#';
  } catch {
    return '#';
  }
}

const STYLE = `
:root{color-scheme:light dark;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
body{margin:0;background:#f6f6f7;color:#202223}
main{max-width:40rem;margin:3rem auto;padding:2rem;background:#fff;border-radius:12px;box-shadow:0 1px 3px rgba(0,0,0,.12)}
h1{font-size:1.4rem;margin:0 0 .5rem}
p{line-height:1.5}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.5rem 1rem}
dt{font-weight:600}
dd{margin:0;word-break:break-word}
.badge{display:inline-block;padding:.15rem .6rem;border-radius:999px;font-size:.85rem;font-weight:600}
.ok{background:#aee9d1;color:#0c5132}.bad{background:#fed3d1;color:#8e1f0b}.warn{background:#ffea8a;color:#5c4800}
.button{display:inline-block;margin-top:1rem;padding:.55rem 1rem;border-radius:8px;background:#303030;color:#fff;text-decoration:none}
footer{margin-top:2rem;font-size:.9rem;color:#6d7175}
footer a{color:inherit}
@media (prefers-color-scheme:dark){body{background:#1a1a1a;color:#e3e3e3}main{background:#262626}footer{color:#a0a0a0}}
`;

/** CSP hash of the only inline style, so `style-src` needs no 'unsafe-inline'. */
export const STYLE_HASH = `'sha256-${createHash('sha256').update(STYLE).digest('base64')}'`;

/** Wraps already-escaped body HTML in the page layout. */
export function page(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>${STYLE}</style>
</head>
<body><main>
${bodyHtml}
</main></body>
</html>`;
}

export function messagePage(title: string, message: string, action?: { href: string; label: string }): string {
  const button = action ? `<a class="button" href="${safeHref(action.href)}">${esc(action.label)}</a>` : '';
  return page(title, `<h1>${esc(title)}</h1><p>${esc(message)}</p>${button}`);
}
