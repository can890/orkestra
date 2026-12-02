import type { DesktopAppPermissions } from '../api';

export interface BuildDesktopAppDocumentInput {
  readonly appId: string;
  readonly title: string;
  readonly rawHtml: string;
  readonly permissions: DesktopAppPermissions;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * İzin kademesine göre Content-Security-Policy oluşturur:
 * - `default`: dış ağ kapalı (yalnızca self/data/blob/inline), tam izole sandbox.
 * - `app` / `full`: standart modern web araçlarına (yerel veya harici CDN/API çağrıları dahil)
 *   izin verir; hassas OS işlemleri yine ana süreçteki izin kapısından geçer.
 */
export function buildDesktopAppCsp(permissions: DesktopAppPermissions): string {
  if (permissions.tier === 'default') {
    return [
      "default-src 'self' data: blob:",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
      "style-src 'self' 'unsafe-inline' data:",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "connect-src 'none'",
      "base-uri 'self'",
    ].join('; ');
  }
  return [
    "default-src 'self' https: http: data: blob:",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https: blob:",
    "style-src 'self' 'unsafe-inline' https: data:",
    "img-src 'self' https: http: data: blob:",
    "font-src 'self' https: data:",
    "connect-src 'self' https: http: ws: wss:",
    "base-uri 'self'",
  ].join('; ');
}

const DEFAULT_THEME_STYLE = `<style data-sovra-desktop-app-theme>:root{color-scheme:light dark;--widget-bg:#ffffff;--widget-fg:#1f2328;--widget-muted:#59636e;--widget-border:#d1d9e0;--widget-accent:#0969da}@media (prefers-color-scheme:dark){:root{--widget-bg:#14171d;--widget-fg:#e6e8ec;--widget-muted:#9ba1ad;--widget-border:#2c3038;--widget-accent:#6cb0ff}}html,body{margin:0;min-height:100%;background:var(--widget-bg);color:var(--widget-fg);font-family:system-ui,-apple-system,"Segoe UI",sans-serif}</style>`;

/**
 * Ajanın ürettiği ham HTML parçasını, tam HTML belgesini veya SVG içeriğini
 * bağımsız masaüstü penceresinde çalışacak tam belgeye dönüştürür.
 */
export function buildDesktopAppDocument(input: BuildDesktopAppDocumentInput): string {
  const csp = buildDesktopAppCsp(input.permissions);
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
  const trimmed = input.rawHtml.trim();

  // Tam HTML belgesi ise `<head>` içine tema değişkenleri ve CSP'yi nazikçe yerleştir.
  const isFullDoc = /<!doctype\s+html/i.test(trimmed) || /<html[\s>]/i.test(trimmed);
  if (isFullDoc) {
    // Mevcut kullanıcı tanımlı CSP varsa üzerine yazmak yerine başa bizim güvenliği koy.
    const headMatch = /<head(\s[^>]*)?>/i.exec(trimmed);
    if (headMatch) {
      const insertAt = headMatch.index + headMatch[0].length;
      return (
        trimmed.slice(0, insertAt) +
        `\n${cspMeta}\n${DEFAULT_THEME_STYLE}\n` +
        trimmed.slice(insertAt)
      );
    }
    const htmlMatch = /<html(\s[^>]*)?>/i.exec(trimmed);
    if (htmlMatch) {
      const insertAt = htmlMatch.index + htmlMatch[0].length;
      return (
        trimmed.slice(0, insertAt) +
        `\n<head><meta charset="utf-8">${cspMeta}<title>${escapeHtml(input.title)}</title>${DEFAULT_THEME_STYLE}</head>\n` +
        trimmed.slice(insertAt)
      );
    }
  }

  return [
    '<!doctype html>',
    '<html lang="tr">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    cspMeta,
    `<title>${escapeHtml(input.title)}</title>`,
    DEFAULT_THEME_STYLE,
    '</head>',
    '<body>',
    trimmed,
    '</body>',
    '</html>',
  ].join('\n');
}
