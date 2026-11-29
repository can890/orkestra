/**
 * Which workspace files the HTML preview may read and inline into the previewed page.
 *
 * The preview runs the page's own scripts (sandboxed, but with network access), so whatever gets
 * inlined is readable by that page. A stylesheet/script reference is therefore only followed when
 * it really points at a stylesheet/script: `<link rel="stylesheet" href="/.env">` or
 * `<script src="../secrets.json">` must not turn the preview into a file reader for a page written
 * by a prompt-injected agent or an untrusted branch.
 */

const STYLESHEET_EXTENSIONS = new Set(['css']);
const SCRIPT_EXTENSIONS = new Set(['js', 'mjs', 'cjs']);

export type InlineTextKind = 'stylesheet' | 'script';

export function isInlineableTextResource(resolvedPath: string, kind: InlineTextKind): boolean {
  const segments = resolvedPath.split(/[/\\]/).filter(Boolean);
  const name = segments.at(-1);
  if (!name) return false;
  // Nokta ile başlayan dosya ve klasörler (.env, .git, .ssh, .aws …) hiçbir zaman gömülmez.
  if (segments.some((segment) => segment.startsWith('.'))) return false;
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  const extension = name.slice(dot + 1).toLowerCase();
  return (kind === 'stylesheet' ? STYLESHEET_EXTENSIONS : SCRIPT_EXTENSIONS).has(extension);
}
