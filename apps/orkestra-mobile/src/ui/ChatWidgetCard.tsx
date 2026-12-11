import { useEffect, useMemo, useRef, useState } from 'react';
import { triggerHaptic } from '@/core/native-bridge';
import { MaximizeIcon } from './icons';
import { IconButton, Sheet } from './kit';

/**
 * Sohbet içi korumalı etkileşimli HTML/SVG widget kartı (Sovra Mobil 2.0).
 *
 * Masaüstündeki `packages/chat-ui/src/components/rows/widget/widget-srcdoc.ts`
 * güvenlik modelini birebir uygular:
 * - `sandbox="allow-scripts"` (KESİNLİKLE `allow-same-origin` eklenmez)
 * - Strict CSP `<meta>` (ağ erişimi, harici kaynak, form ve base yok)
 * - `<base>` ve `<meta http-equiv>` etiketleri quote-aware şekilde temizlenir
 * - Host ile tek köprü: yalnızca bu iframe'in kendi `contentWindow`'ından gelen
 *   `orkestra-widget-height` boy ölçümü mesajı.
 */

const WIDGET_SANDBOX = 'allow-scripts';

const WIDGET_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  'font-src data:',
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const WIDGET_THEME_MESSAGE = 'orkestra-widget-theme';
const WIDGET_HEIGHT_MESSAGE = 'orkestra-widget-height';

const INLINE_MIN_HEIGHT = 96;
const INLINE_MAX_HEIGHT = 560;
const INLINE_DEFAULT_HEIGHT = 200;
const WIDGET_MAX_BYTES = 512 * 1024;
const WIDGET_MAX_TITLE_LENGTH = 200;

type WidgetThemeKey = 'bg' | 'fg' | 'muted' | 'border' | 'accent';
type WidgetThemeColors = Partial<Record<WidgetThemeKey, string>>;

const WIDGET_THEME_KEYS: readonly WidgetThemeKey[] = ['bg', 'fg', 'muted', 'border', 'accent'];

const THEME_TOKEN_SOURCES: Record<WidgetThemeKey, string> = {
  bg: 'var(--sv-surface)',
  fg: 'var(--sv-text)',
  muted: 'var(--sv-muted)',
  border: 'var(--sv-line)',
  accent: 'var(--sv-live)',
};

const COLOR_FUNCTION = /^(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch)\([0-9a-z.,%\s/+-]{1,80}\)$/i;
const COLOR_FUNCTION_COLOR = /^color\((?:srgb|display-p3|srgb-linear) [0-9a-z.,%\s/+-]{1,80}\)$/i;
const COLOR_HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

function isSafeColorValue(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 100) return false;
  return (
    trimmed === 'transparent' ||
    COLOR_HEX.test(trimmed) ||
    COLOR_FUNCTION.test(trimmed) ||
    COLOR_FUNCTION_COLOR.test(trimmed)
  );
}

function sanitizeThemeColors(raw: Record<string, unknown>): WidgetThemeColors {
  const colors: WidgetThemeColors = {};
  for (const key of WIDGET_THEME_KEYS) {
    const value = raw[key];
    if (isSafeColorValue(value)) colors[key] = value.trim();
  }
  return colors;
}

function themeDeclarations(colors: WidgetThemeColors): string {
  return WIDGET_THEME_KEYS.flatMap((key) => {
    const value = colors[key];
    return isSafeColorValue(value) ? [`--widget-${key}:${value.trim()}`] : [];
  }).join(';');
}

function resolveThemeColors(probeEl: HTMLElement): WidgetThemeColors {
  const raw: Record<string, string> = {};
  for (const key of WIDGET_THEME_KEYS) {
    probeEl.style.color = THEME_TOKEN_SOURCES[key];
    raw[key] = getComputedStyle(probeEl).color;
  }
  probeEl.style.color = '';
  return sanitizeThemeColors(raw);
}

/** `<base>` ve `<meta http-equiv>` etiketlerini tırnak-duyarlı biçimde temizler. */
function neutralizeDocumentTags(html: string): string {
  return html.replace(/<(base|meta)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, (tag, name: string) =>
    name.toLowerCase() === 'base' || /\bhttp-equiv\b/i.test(tag) ? '' : tag
  );
}

const FRAME_SCRIPT = `(function(){
var last=0,keys=["bg","fg","muted","border","accent"];
function height(){var b=document.body,r=document.documentElement.getBoundingClientRect().height;return Math.ceil(Math.max(r,b?b.getBoundingClientRect().height:0));}
function report(){var h=height();if(h>0&&h!==last){last=h;try{parent.postMessage({type:"${WIDGET_HEIGHT_MESSAGE}",height:h},"*");}catch(e){}}}
window.addEventListener("message",function(e){
if(e.source!==parent)return;var d=e.data;
if(!d||d.type!=="${WIDGET_THEME_MESSAGE}"||!d.colors)return;
for(var i=0;i<keys.length;i++){var v=d.colors[keys[i]];if(typeof v==="string")document.documentElement.style.setProperty("--widget-"+keys[i],v);}
});
if(typeof ResizeObserver==="function"){var ro=new ResizeObserver(report);ro.observe(document.documentElement);}
window.addEventListener("load",report);document.addEventListener("DOMContentLoaded",report);
setTimeout(report,50);setTimeout(report,400);
})();`;

const BASE_STYLE = `
:root{color-scheme:light dark;--widget-bg:#111318;--widget-fg:#f3f4f7;--widget-muted:#868d9c;--widget-border:rgba(255,255,255,0.08);--widget-accent:#6b9bff}
@media (prefers-color-scheme:light){:root{--widget-bg:#ffffff;--widget-fg:#101216;--widget-muted:#626975;--widget-border:rgba(12,16,22,0.08);--widget-accent:#2563eb}}
html,body{margin:0;background:var(--widget-bg);color:var(--widget-fg)}
body{padding:12px;font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;box-sizing:border-box;overflow-wrap:anywhere}
svg{max-width:100%;height:auto}
`;

function buildWidgetSrcdoc(input: {
  html?: string;
  svg?: string;
  colors?: WidgetThemeColors;
}): string {
  const agentMarkup = neutralizeDocumentTags(input.svg ?? input.html ?? '');
  const overrides = themeDeclarations(input.colors ?? {});
  return [
    '<!doctype html>',
    '<html lang="tr"><head>',
    `<meta http-equiv="Content-Security-Policy" content="${WIDGET_CSP}">`,
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<style>${BASE_STYLE}${overrides ? `:root{${overrides}}` : ''}</style>`,
    `<script>${FRAME_SCRIPT}</script>`,
    '</head><body>',
    agentMarkup,
    '</body></html>',
  ].join('');
}

function clampInlineHeight(height: number): number {
  return Math.min(INLINE_MAX_HEIGHT, Math.max(INLINE_MIN_HEIGHT, Math.round(height)));
}

function parseWidgetHeightMessage(
  event: MessageEvent,
  frameWindow: Window | null | undefined
): number | null {
  if (!frameWindow || event.source !== frameWindow) return null;
  const data: unknown = event.data;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const keys = Object.keys(data);
  if (keys.length !== 2 || !keys.includes('type') || !keys.includes('height')) return null;
  const msg = data as { type?: unknown; height?: unknown };
  if (msg.type !== WIDGET_HEIGHT_MESSAGE) return null;
  if (typeof msg.height !== 'number' || !Number.isFinite(msg.height)) return null;
  return clampInlineHeight(msg.height);
}

export type MobileChatWidget = {
  id: string;
  title: string;
  html?: string;
  svg?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function tryParseJson(raw: unknown): Record<string, unknown> | null {
  if (isRecord(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isShowWidgetName(value: string | null | undefined): boolean {
  if (!value) return false;
  const lower = value.trim().toLowerCase();
  return (
    lower === 'show_widget' ||
    /(?:^|[:/._\s-])show_widget\b/.test(lower) ||
    lower === 'show widget'
  );
}

function validateWidgetPayload(
  candidate: unknown,
  fallbackTitle: string | null | undefined
): { title: string; html?: string; svg?: string } | null {
  const rec = tryParseJson(candidate);
  if (!rec) return null;
  const nested =
    (isRecord(rec['Arguments']) ? rec['Arguments'] : null) ??
    (isRecord(rec['arguments']) ? rec['arguments'] : null) ??
    (isRecord(rec['input']) ? rec['input'] : null) ??
    rec;
  const html = typeof nested['html'] === 'string' && nested['html'].trim() !== '' ? nested['html'] : undefined;
  const svg = typeof nested['svg'] === 'string' && nested['svg'].trim() !== '' ? nested['svg'] : undefined;
  // Tam olarak biri dolu olmalı (masaüstü kuralı).
  if ((html !== undefined) === (svg !== undefined)) return null;
  const markup = svg ?? html ?? '';
  if (markup.length > WIDGET_MAX_BYTES) return null;
  const rawTitle =
    (typeof nested['title'] === 'string' ? nested['title'].trim() : '') ||
    (typeof fallbackTitle === 'string' ? fallbackTitle.trim() : '') ||
    'Etkileşimli Görünüm';
  const title = rawTitle.slice(0, WIDGET_MAX_TITLE_LENGTH);
  return {
    title,
    ...(html !== undefined ? { html } : {}),
    ...(svg !== undefined ? { svg } : {}),
  };
}

/**
 * Bir araç çağrısından güvenli `MobileChatWidget` çıkarır.
 * Hem doğrudan `tool.widget` alanını hem de `show_widget` çağrılarının `rawInput` yükünü doğrular.
 * Çalışan veya hatalı araç çağrıları çizilmez (`null`).
 */
export function extractMobileWidgetFromTool(tool: {
  id: string;
  name?: string | null;
  title?: string | null;
  status?: string | null;
  widget?: unknown;
  rawInput?: unknown;
}): MobileChatWidget | null {
  if (!tool.id) return null;
  if (tool.status) {
    const st = tool.status.toLowerCase();
    if (st !== 'done' && st !== 'completed' && st !== 'success') {
      return null;
    }
  }

  if (tool.widget !== undefined && tool.widget !== null) {
    const valid = validateWidgetPayload(tool.widget, tool.title);
    if (valid) {
      return { id: tool.id, ...valid };
    }
  }

  const matchesTool = isShowWidgetName(tool.name) || isShowWidgetName(tool.title);
  if (tool.rawInput !== undefined && tool.rawInput !== null) {
    const rawRec = tryParseJson(tool.rawInput);
    const nestedToolName =
      typeof rawRec?.['ToolName'] === 'string'
        ? rawRec['ToolName']
        : typeof rawRec?.['toolName'] === 'string'
          ? rawRec['toolName']
          : typeof rawRec?.['tool'] === 'string'
            ? rawRec['tool']
            : null;
    if (matchesTool || isShowWidgetName(nestedToolName)) {
      const valid = validateWidgetPayload(rawRec ?? tool.rawInput, tool.title);
      if (valid) {
        return { id: tool.id, ...valid };
      }
    }
  }

  return null;
}

export function ChatWidgetCard(props: { widget: MobileChatWidget }) {
  const { widget } = props;
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const fullFrameRef = useRef<HTMLIFrameElement | null>(null);
  const probeRef = useRef<HTMLSpanElement | null>(null);
  const [height, setHeight] = useState(INLINE_DEFAULT_HEIGHT);
  const [expanded, setExpanded] = useState(false);
  const [colors, setColors] = useState<WidgetThemeColors>({});

  useEffect(() => {
    const probe = probeRef.current;
    if (!probe) return;

    const syncTheme = () => {
      const next = resolveThemeColors(probe);
      setColors(next);
      frameRef.current?.contentWindow?.postMessage(
        { type: WIDGET_THEME_MESSAGE, colors: next },
        '*'
      );
      fullFrameRef.current?.contentWindow?.postMessage(
        { type: WIDGET_THEME_MESSAGE, colors: next },
        '*'
      );
    };

    syncTheme();

    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(syncTheme);
    };

    const observer = new MutationObserver(schedule);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme', 'data-color-scheme'],
    });
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', schedule);

    return () => {
      observer.disconnect();
      media.removeEventListener('change', schedule);
      cancelAnimationFrame(raf);
    };
  }, []);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const measured = parseWidgetHeightMessage(event, frameRef.current?.contentWindow);
      if (measured !== null) setHeight(measured);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const srcdoc = useMemo(
    () => buildWidgetSrcdoc({ html: widget.html, svg: widget.svg, colors }),
    [widget.html, widget.svg, colors]
  );

  return (
    <>
      <section
        aria-label={`Widget: ${widget.title}`}
        style={{
          margin: '4px 0',
          border: '1px solid var(--sv-line)',
          borderRadius: 'var(--sv-r-lg)',
          background: 'var(--sv-surface)',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '4px 6px 4px 14px',
            borderBottom: '1px solid var(--sv-line)',
            background: 'var(--sv-surface-2)',
            minHeight: 42,
          }}
        >
          <span
            title={widget.title}
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: '13.5px',
              fontWeight: 650,
              color: 'var(--sv-text)',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {widget.title}
          </span>
          <IconButton
            label="Tam ekran aç"
            onClick={() => {
              triggerHaptic('light');
              setExpanded(true);
            }}
            style={{ width: 36, height: 36 }}
          >
            <MaximizeIcon size={16} />
          </IconButton>
        </div>

        <span
          ref={probeRef}
          aria-hidden="true"
          style={{ position: 'absolute', width: 0, height: 0, overflow: 'hidden', pointerEvents: 'none' }}
        />

        <iframe
          ref={frameRef}
          title={widget.title}
          sandbox={WIDGET_SANDBOX}
          referrerPolicy="no-referrer"
          srcDoc={srcdoc}
          style={{
            display: 'block',
            width: '100%',
            height: `${height}px`,
            border: 0,
            background: 'var(--sv-surface)',
            transition: 'height 140ms var(--sv-ease)',
          }}
        />
      </section>

      <Sheet
        open={expanded}
        onClose={() => setExpanded(false)}
        size="full"
        title={widget.title}
        subtitle="Tam ekran etkileşimli görünüm"
      >
        <div
          style={{
            border: '1px solid var(--sv-line)',
            borderRadius: 'var(--sv-r-md)',
            overflow: 'hidden',
            background: 'var(--sv-surface)',
          }}
        >
          <iframe
            ref={fullFrameRef}
            title={`${widget.title} (Tam ekran)`}
            sandbox={WIDGET_SANDBOX}
            referrerPolicy="no-referrer"
            srcDoc={srcdoc}
            style={{
              display: 'block',
              width: '100%',
              height: '80dvh',
              border: 0,
              background: 'var(--sv-surface)',
            }}
          />
        </div>
      </Sheet>
    </>
  );
}
