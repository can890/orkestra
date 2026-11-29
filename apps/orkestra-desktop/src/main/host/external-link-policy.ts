/**
 * Whether `url` belongs to the origin the main window's renderer was loaded from.
 *
 * Only same-origin navigations may stay inside the main window. Everything else — including
 * local dev servers on `localhost` / `127.0.0.1` — must go through the external-link flow so
 * the user can pick an in-app browser tab or the system browser instead of getting a bare,
 * unmanaged Electron window.
 */
export function isInternalAppUrl(url: string, rendererUrl: string): boolean {
  const target = parseOrigin(url);
  const app = parseOrigin(rendererUrl);
  if (!target || !app) return false;
  return target.protocol === app.protocol && target.host === app.host;
}

function parseOrigin(value: string): { protocol: string; host: string } | undefined {
  try {
    const parsed = new URL(value);
    // `URL.origin` is "null" for custom schemes such as app://, so compare the parts directly.
    return { protocol: parsed.protocol, host: parsed.host.toLowerCase() };
  } catch {
    return undefined;
  }
}

export type WindowOpenDecision = 'external' | 'deny';

/**
 * What `window.open` / `target="_blank"` from the main window may do. NOTHING opens a new Electron
 * window: a child window inherits the main window's privileged preload, and a window the caller
 * can still navigate (`about:blank`, `blob:`, even the app's own origin) would hand that preload to
 * whatever content opened it (for example a remote document shown in an iframe). Web links go
 * through the external-link flow; everything else is refused.
 */
export function windowOpenDecision(url: string, rendererUrl: string): WindowOpenDecision {
  if (!/^https?:\/\//i.test(url)) return 'deny';
  return isInternalAppUrl(url, rendererUrl) ? 'deny' : 'external';
}
