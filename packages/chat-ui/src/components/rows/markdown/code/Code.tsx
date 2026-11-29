/**
 * Code — Solid component rendering a CodeLaidOut block.
 *
 * Renders plain text first (synchronous), then applies Shiki highlighting
 * asynchronously on an idle callback.
 *
 * Shell code blocks (`bash`, `sh`, `zsh`, `shell`, etc.) also act as interactive
 * Claude-style mini terminals right inside the chat: clicking "Çalıştır" runs the
 * command directly in-place inside the block with a live "Çalışıyor" indicator,
 * streaming output, interactive stdin, and exit status — without opening any bottom panel.
 */

import { useCaches } from '@components/contexts/CachesContext';
import { useCommands } from '@components/contexts/CommandsContext';
import { useStreamAnimation } from '@components/contexts/StreamContext';
import { BlockFrame } from '@components/engine/block-frame';
import { cancelIdle, scheduleIdle } from '@components/engine/dom-utils';
import { CopyButton } from '@components/primitives/CopyButton';
import { IconTerminal } from '@components/primitives/icons';
import { applyTokenLines } from '@core/highlight/apply-tokens';
import type { CodeLaidOut } from '@core/layout/layout-types';
import type { CodeBlock } from '@core/markdown/document';
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from 'solid-js';
import type { ChatMiniTerminalSnapshot } from '@/commands';
import { codeBlockExtraHeight, setCodeBlockExtraHeight } from './code-terminal-store';
import {
  codeCard,
  codeInlineCopy,
  codeLine,
  codeOverlayActions,
  codeRunButton,
  codeRunningDot,
  codeRunningPill,
  codeSidebarRunButton,
  codeStopButton,
  codeTerminalHeader,
  codeTerminalInput,
  codeTerminalMiniBtn,
  codeTerminalOutput,
  codeTerminalPane,
  codeTerminalStatus,
  codeTerminalStdin,
  codeWrapper,
} from './code.css';
import { codeGroup } from '@components/primitives/copy-button.css';

const SHELL_LANGS = new Set([
  'bash',
  'sh',
  'zsh',
  'shell',
  'shellsession',
  'console',
  'terminal',
  'fish',
]);

function isRunnableShellBlock(lang: string | undefined, code: string): boolean {
  if (!code.trim()) return false;
  if (!lang) return false;
  return SHELL_LANGS.has(lang.trim().toLowerCase());
}

function IconPlaySmall() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <polygon points="6 4 20 12 6 20 6 4" />
    </svg>
  );
}

function IconStopSmall() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <rect x="5" y="5" width="14" height="14" rx="2" />
    </svg>
  );
}

export type CodeProps = {
  block: CodeLaidOut;
  rawBlock: CodeBlock;
};

export function Code(props: CodeProps) {
  const caches = useCaches();
  const commands = useCommands();
  const streamAnim = useStreamAnimation();
  const lineElsMap: Map<number, HTMLElement> = new Map();
  let wrapperEl: HTMLElement | undefined;
  let terminalPaneEl: HTMLDivElement | undefined;
  let outputEl: HTMLDivElement | undefined;

  const canRunShell = createMemo(
    () =>
      Boolean(commands().miniTerminal) &&
      isRunnableShellBlock(props.block.lang, props.rawBlock.code)
  );

  const [snapshot, setSnapshot] = createSignal<ChatMiniTerminalSnapshot | null>(
    commands().miniTerminal?.getSnapshot(props.rawBlock.id) ?? null
  );
  const [paneHidden, setPaneHidden] = createSignal(false);
  const [expanded, setExpanded] = createSignal(false);
  const [stdinText, setStdinText] = createSignal('');

  // Subscribe to inline run state for this specific code block id.
  createEffect(() => {
    if (!canRunShell()) return;
    const host = commands().miniTerminal;
    if (!host) return;
    const current = host.getSnapshot(props.rawBlock.id);
    if (current) setSnapshot(current);
    const unsub = host.subscribe(props.rawBlock.id, (next) => {
      setSnapshot(next);
      if (next.status === 'starting' || next.status === 'running') {
        setPaneHidden(false);
      }
    });
    onCleanup(unsub);
  });

  const status = () => snapshot()?.status ?? 'idle';
  const isRunning = () => status() === 'starting' || status() === 'running';
  const showTerminalPane = () => canRunShell() && !paneHidden() && status() !== 'idle';
  const outputLines = () => snapshot()?.lines ?? [];
  const hasOutput = () => outputLines().length > 0;
  const isErrorExit = () =>
    status() === 'error' || (status() === 'done' && Boolean(snapshot()?.exitCode));

  // Measure the in-place terminal output section and sync its height into the virtualizer.
  createEffect(() => {
    if (!showTerminalPane()) {
      setCodeBlockExtraHeight(props.rawBlock.id, 0);
      return;
    }
    const el = terminalPaneEl;
    if (!el) return;
    const sync = () => {
      const h = el.getBoundingClientRect().height;
      if (h > 0) setCodeBlockExtraHeight(props.rawBlock.id, h);
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    onCleanup(() => ro.disconnect());
  });

  // Auto-scroll live output to bottom as new lines arrive.
  createEffect(() => {
    const lines = snapshot()?.lines;
    if (!lines || !outputEl) return;
    requestAnimationFrame(() => {
      if (outputEl) outputEl.scrollTop = outputEl.scrollHeight;
    });
  });

  // Derive the block's position from its id (`${messageId}#${index}`).
  const blockIndex = Number(props.rawBlock.id.slice(props.rawBlock.id.lastIndexOf('#') + 1));

  const settled = createMemo(
    () => !streamAnim?.streaming() || blockIndex < (streamAnim?.settledCount() ?? 0)
  );

  createEffect(() => {
    if (!wrapperEl) return;
    const lang = props.block.lang;
    if (!lang) return;
    if (!settled()) return;

    const code = props.rawBlock.code;
    const cached = caches.peekHighlight(code, lang);
    if (cached) {
      const lineEls = Array.from(lineElsMap.values());
      if (cached.rootStyle) {
        for (const decl of cached.rootStyle.split(';')) {
          const colon = decl.indexOf(':');
          if (colon === -1) continue;
          const prop = decl.slice(0, colon).trim();
          const val = decl.slice(colon + 1).trim();
          if (prop) wrapperEl!.style.setProperty(prop, val);
        }
      }
      applyTokenLines(lineEls, cached.lines);
      return;
    }

    let cancelled = false;
    const handle = scheduleIdle(() => {
      if (cancelled) return;
      const hl = caches.highlight(code, lang);
      if (!hl || cancelled) return;
      const el = wrapperEl;
      if (!el) return;
      if (hl.rootStyle) {
        for (const decl of hl.rootStyle.split(';')) {
          const colon = decl.indexOf(':');
          if (colon === -1) continue;
          const prop = decl.slice(0, colon).trim();
          const val = decl.slice(colon + 1).trim();
          if (prop) el.style.setProperty(prop, val);
        }
      }
      const lineEls = Array.from(lineElsMap.values());
      applyTokenLines(lineEls, hl.lines);
    });

    onCleanup(() => {
      cancelled = true;
      cancelIdle(handle);
    });
  });

  // Original code box height inside the outer card (total height minus border & terminal extra height).
  const codeBodyH = createMemo(() => {
    const extra = codeBlockExtraHeight(props.rawBlock.id)();
    return Math.max(0, props.block.height - extra - 2);
  });

  const handleRunInline = (e: MouseEvent) => {
    e.stopPropagation();
    setPaneHidden(false);
    void commands().miniTerminal?.run(props.rawBlock.id, props.rawBlock.code);
  };

  const handleStopInline = (e: MouseEvent) => {
    e.stopPropagation();
    void commands().miniTerminal?.stop(props.rawBlock.id);
  };

  const handleSendStdin = () => {
    const text = stdinText();
    setStdinText('');
    void commands().miniTerminal?.sendInput(props.rawBlock.id, `${text}\n`);
  };

  const statusText = () => {
    switch (status()) {
      case 'starting':
        return 'Başlatılıyor…';
      case 'running':
        return 'Çalışıyor…';
      case 'done': {
        const code = snapshot()?.exitCode;
        const dur = snapshot()?.durationMs;
        const durStr =
          typeof dur === 'number' && dur >= 0
            ? dur >= 1000
              ? ` · ${(dur / 1000).toFixed(1)} sn`
              : ` · ${dur} ms`
            : '';
        return code && code !== 0 ? `Hata (kod ${code})${durStr}` : `Tamamlandı${durStr}`;
      }
      case 'stopped':
        return 'Durduruldu';
      case 'error':
        return 'Hata';
      default:
        return '';
    }
  };

  return (
    <BlockFrame layout={props.block} class={codeGroup}>
      <Show
        when={canRunShell()}
        fallback={<CopyButton text={props.rawBlock.code} variant="overlay" label="Kodu kopyala" />}
      >
        <div class={codeOverlayActions}>
          <Show
            when={isRunning()}
            fallback={
              <button
                type="button"
                class={codeRunButton}
                title={status() === 'idle' ? 'Çalıştır' : 'Tekrar çalıştır'}
                aria-label="Sohbet içi mini terminalde çalıştır"
                onClick={handleRunInline}
              >
                <IconPlaySmall />
              </button>
            }
          >
            <span class={codeRunningPill} data-testid="code-block-running-badge">
              <span class={codeRunningDot} />
              <span>Çalışıyor</span>
            </span>
            <button
              type="button"
              class={codeStopButton}
              title="Durdur"
              aria-label="Komutu durdur"
              onClick={handleStopInline}
            >
              <IconStopSmall />
            </button>
          </Show>
          <button
            type="button"
            class={codeSidebarRunButton}
            title="Sağ paneldeki terminalde çalıştır"
            aria-label="Sağ paneldeki terminalde çalıştır"
            onClick={(e) => {
              e.stopPropagation();
              void commands().miniTerminal?.openInSidebarTerminal(props.rawBlock.code);
            }}
          >
            <IconTerminal />
          </button>
          <CopyButton
            text={props.rawBlock.code}
            variant="overlay"
            label="Kodu kopyala"
            class={codeInlineCopy}
          />
        </div>
      </Show>

      <div class={codeCard}>
        <div
          ref={(el) => {
            wrapperEl = el;
          }}
          class={codeWrapper}
          style={{ height: `${codeBodyH()}px` }}
        >
          <For each={props.block.lines}>
            {(line, i) => (
              <div
                ref={(el) => {
                  lineElsMap.set(i(), el);
                  onCleanup(() => lineElsMap.delete(i()));
                }}
                class={codeLine}
                style={{ top: `${line.top}px` }}
              >
                {line.text}
              </div>
            )}
          </For>
        </div>

        <Show when={showTerminalPane()}>
          <div
            ref={(el) => {
              terminalPaneEl = el;
            }}
            class={codeTerminalPane}
            data-testid="code-inline-terminal-output"
          >
            <div class={codeTerminalHeader}>
              <span
                class={codeTerminalStatus}
                style={{
                  color: isErrorExit() ? '#fca5a5' : undefined,
                }}
              >
                <Show when={isRunning()}>
                  <span class={codeRunningDot} />
                </Show>
                <span>{statusText()}</span>
              </span>
              <span style={{ display: 'inline-flex', 'align-items': 'center', gap: '4px' }}>
                <Show when={hasOutput()}>
                  <button
                    type="button"
                    class={codeTerminalMiniBtn}
                    onClick={() =>
                      commands().miniTerminal?.attachOutputToDraft(
                        props.rawBlock.code.split('\n')[0]?.trim() || 'komut',
                        outputLines().join('\n')
                      )
                    }
                  >
                    Sohbete ekle
                  </button>
                </Show>
                <Show when={outputLines().length > 8}>
                  <button
                    type="button"
                    class={codeTerminalMiniBtn}
                    onClick={() => setExpanded((prev) => !prev)}
                  >
                    {expanded() ? 'Daralt' : 'Büyüt'}
                  </button>
                </Show>
                <Show when={!isRunning()}>
                  <button
                    type="button"
                    class={codeTerminalMiniBtn}
                    title="Çıktıyı gizle"
                    aria-label="Çıktıyı gizle"
                    onClick={() => {
                      setPaneHidden(true);
                      setCodeBlockExtraHeight(props.rawBlock.id, 0);
                    }}
                  >
                    ×
                  </button>
                </Show>
              </span>
            </div>

            <div
              ref={(el) => {
                outputEl = el;
              }}
              class={codeTerminalOutput}
              style={{
                'max-height': expanded() ? '320px' : '180px',
                'min-height': '36px',
              }}
            >
              {snapshot()?.error
                ? snapshot()!.error
                : hasOutput()
                  ? outputLines().join('\n')
                  : isRunning()
                    ? 'Çıktı bekleniyor…'
                    : '(çıktı yok)'}
            </div>

            <Show when={isRunning()}>
              <div class={codeTerminalStdin}>
                <span style={{ opacity: 0.7, 'font-weight': 600 }}>›</span>
                <input
                  type="text"
                  class={codeTerminalInput}
                  value={stdinText()}
                  placeholder="Canlı girdi yazıp Enter'a basın…"
                  onInput={(e) => setStdinText(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleSendStdin();
                    }
                  }}
                />
                <button type="button" class={codeTerminalMiniBtn} onClick={handleSendStdin}>
                  Gönder
                </button>
              </div>
            </Show>
          </div>
        </Show>
      </div>
    </BlockFrame>
  );
}
