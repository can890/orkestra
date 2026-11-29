import { useCommands } from '@components/contexts/CommandsContext';
import { IconCheck, IconCopy, IconTerminal } from '@components/primitives/icons';
import { createClipboard } from '@components/primitives/use-clipboard';
import { Show, createEffect, createSignal, onCleanup, onMount } from 'solid-js';
import type { ChatMiniTerminalSnapshot } from '@/commands';
import { setMiniTerminalHeight } from './mini-terminal-height-store';
import type { ChatMiniTerminal } from './mini-terminal-node';
import {
  actionBtn,
  actionBtnDanger,
  actionBtnPrimary,
  actions,
  card,
  commandInput,
  commandRow,
  cwdBadge,
  description,
  errorBanner,
  header,
  headerLeft,
  outputBox,
  promptPrefix,
  statusDotError,
  statusDotIdle,
  statusDotRunning,
  statusPill,
  stdinRow,
  title,
} from './mini-terminal.css';

function IconPlay() {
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

function IconStop() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="5" y="5" width="14" height="14" rx="2" />
    </svg>
  );
}

/**
 * Interactive in-chat mini terminal card rendered from `open_mini_terminal` tool calls.
 * Users can edit and run the shell command live right inside the chat transcript,
 * send interactive stdin / Ctrl+C, attach the output back to the chat draft, or pop
 * it into the right-panel full PTY terminal.
 */
export function MiniTerminal(props: { data: ChatMiniTerminal }) {
  const commands = useCommands();
  const clipboard = createClipboard();
  const [commandText, setCommandText] = createSignal(props.data.command ?? '');
  const [stdinText, setStdinText] = createSignal('');
  const [expanded, setExpanded] = createSignal(false);
  const [snapshot, setSnapshot] = createSignal<ChatMiniTerminalSnapshot | null>(
    commands().miniTerminal?.getSnapshot(props.data.id) ?? null
  );

  let cardEl: HTMLElement | undefined;
  let outputEl: HTMLDivElement | undefined;

  onMount(() => {
    const reportHeight = () => {
      if (!cardEl) return;
      const rect = cardEl.getBoundingClientRect();
      if (rect.height > 0) setMiniTerminalHeight(props.data.id, rect.height);
    };
    reportHeight();
    const ro = new ResizeObserver(reportHeight);
    if (cardEl) ro.observe(cardEl);
    onCleanup(() => ro.disconnect());
  });

  createEffect(() => {
    const host = commands().miniTerminal;
    if (!host) return;
    const current = host.getSnapshot(props.data.id);
    if (current) setSnapshot(current);
    const unsubscribe = host.subscribe(props.data.id, (next) => {
      setSnapshot(next);
    });
    onCleanup(unsubscribe);
  });

  createEffect(() => {
    const lines = snapshot()?.lines;
    if (!lines || !outputEl) return;
    requestAnimationFrame(() => {
      if (outputEl) outputEl.scrollTop = outputEl.scrollHeight;
    });
  });

  const status = () => snapshot()?.status ?? 'idle';
  const isRunning = () => status() === 'starting' || status() === 'running';
  const outputLines = () => snapshot()?.lines ?? [];
  const hasOutput = () => outputLines().length > 0;
  const hostAvailable = () => Boolean(commands().miniTerminal);

  const handleRun = () => {
    const host = commands().miniTerminal;
    if (!host) return;
    const cmd = commandText().trim();
    if (!cmd) return;
    void host.run(props.data.id, cmd, { cwd: props.data.cwd });
  };

  const handleStop = () => {
    void commands().miniTerminal?.stop(props.data.id);
  };

  const handleCtrlC = () => {
    void commands().miniTerminal?.sendInput(props.data.id, '\x03');
  };

  const handleSendStdin = () => {
    const host = commands().miniTerminal;
    if (!host) return;
    const text = stdinText();
    setStdinText('');
    void host.sendInput(props.data.id, `${text}\r`);
  };

  const handleOpenInSidebar = () => {
    const host = commands().miniTerminal;
    if (!host) return;
    const cmd = commandText().trim() || props.data.command || '';
    void host.openInSidebarTerminal(cmd, { cwd: props.data.cwd });
  };

  const handleAttachOutput = () => {
    const host = commands().miniTerminal;
    if (!host) return;
    const text = outputLines().join('\n').trim();
    if (!text) return;
    host.attachOutputToDraft(commandText().trim() || props.data.title, text);
  };

  const statusLabel = () => {
    switch (status()) {
      case 'starting':
        return 'Başlatılıyor…';
      case 'running':
        return 'Çalışıyor…';
      case 'done': {
        const code = snapshot()?.exitCode;
        return code && code !== 0 ? `Hata (${code})` : 'Tamamlandı';
      }
      case 'stopped':
        return 'Durduruldu';
      case 'error':
        return 'Hata';
      default:
        return 'Hazır';
    }
  };
  const isErrorState = () =>
    status() === 'error' || (status() === 'done' && Boolean(snapshot()?.exitCode));

  return (
    <section
      ref={(el) => {
        cardEl = el;
      }}
      class={card}
      aria-label={`Mini terminal: ${props.data.title}`}
      data-testid="chat-mini-terminal-card"
    >
      <div class={header}>
        <div class={headerLeft}>
          <IconTerminal />
          <span class={title} title={props.data.title}>
            {props.data.title}
          </span>
          <Show when={props.data.cwd}>
            {(cwd) => (
              <span class={cwdBadge} title={cwd()}>
                {cwd()}
              </span>
            )}
          </Show>
          <span class={statusPill}>
            <span
              class={
                isRunning()
                  ? statusDotRunning
                  : isErrorState()
                    ? statusDotError
                    : statusDotIdle
              }
            />
            <span>{statusLabel()}</span>
          </span>
        </div>

        <div class={actions}>
          <Show
            when={isRunning()}
            fallback={
              <button
                type="button"
                class={actionBtnPrimary}
                disabled={!hostAvailable() || !commandText().trim()}
                onClick={handleRun}
                title={hasOutput() ? 'Tekrar çalıştır' : 'Çalıştır'}
                aria-label="Çalıştır"
              >
                <IconPlay />
              </button>
            }
          >
            <button
              type="button"
              class={actionBtn}
              onClick={handleCtrlC}
              title="Ctrl+C gönder"
            >
              ^C
            </button>
            <button
              type="button"
              class={actionBtnDanger}
              onClick={handleStop}
              title="Durdur"
              aria-label="Durdur"
            >
              <IconStop />
            </button>
          </Show>

          <button
            type="button"
            class={actionBtn}
            disabled={!hostAvailable()}
            onClick={handleOpenInSidebar}
            title="Sağ paneldeki canlı terminalde aç ve çalıştır"
          >
            Panelde aç
          </button>

          <Show when={hasOutput()}>
            <button
              type="button"
              class={actionBtn}
              onClick={handleAttachOutput}
              title="Terminal çıktısını sohbet taslağına ekle"
            >
              Sohbete ekle
            </button>
          </Show>

          <button
            type="button"
            class={actionBtn}
            onClick={() => clipboard.copy(commandText())}
            title={clipboard.copied() ? 'Kopyalandı' : 'Komutu kopyala'}
            aria-label="Komutu kopyala"
          >
            <Show when={clipboard.copied()} fallback={<IconCopy />}>
              <IconCheck />
            </Show>
          </button>
        </div>
      </div>

      <Show when={props.data.description}>
        {(desc) => <div class={description}>{desc()}</div>}
      </Show>

      <div class={commandRow}>
        <span class={promptPrefix}>$</span>
        <input
          type="text"
          class={commandInput}
          value={commandText()}
          placeholder="Çalıştırılacak komutu yazıp Enter'a basın…"
          onInput={(e) => setCommandText(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              handleRun();
            }
          }}
        />
        <Show when={hasOutput() && outputLines().length > 10}>
          <button
            type="button"
            class={actionBtn}
            onClick={() => setExpanded((prev) => !prev)}
            title={expanded() ? 'Çıktı alanını daralt' : 'Çıktı alanını büyüt'}
          >
            {expanded() ? 'Daralt' : 'Büyüt'}
          </button>
        </Show>
      </div>

      <Show when={snapshot()?.error}>
        {(errMsg) => <div class={errorBanner}>{errMsg()}</div>}
      </Show>

      <Show when={hasOutput() || isRunning()}>
        <div
          ref={(el) => {
            outputEl = el;
          }}
          class={outputBox}
          style={{
            'max-height': expanded() ? '360px' : '196px',
            'min-height': '48px',
          }}
        >
          {hasOutput() ? outputLines().join('\n') : 'Komut çalıştırılıyor…'}
        </div>
      </Show>

      <Show when={isRunning()}>
        <div class={stdinRow}>
          <span class={promptPrefix}>›</span>
          <input
            type="text"
            class={commandInput}
            value={stdinText()}
            placeholder="Canlı terminale girdi/komut gönderip Enter'a basın…"
            onInput={(e) => setStdinText(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleSendStdin();
              }
            }}
          />
          <button type="button" class={actionBtn} onClick={handleSendStdin}>
            Gönder
          </button>
        </div>
      </Show>
    </section>
  );
}
