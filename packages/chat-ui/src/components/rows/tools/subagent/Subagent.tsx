import { useCommands } from '@components/contexts/CommandsContext';
import { clsx } from 'clsx';
import { createEffect, createSignal, onCleanup, Show } from 'solid-js';
import type { ChatSubagentToolCall, SubagentPhase } from '@/model';
import {
  subagentCheckCompleted,
  subagentChevron,
  subagentChevronExpanded,
  subagentDotFailed,
  subagentDotUnknown,
  subagentHeader,
  subagentIndicator,
  subagentName,
  subagentNameRow,
  subagentOpenButton,
  subagentSpinner,
  subagentStatusRow,
  subagentStatusRowCollapsible,
  subagentStatusText,
} from './subagent.css';
import { textShimmer } from '@styles/effects.css';

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const SPINNER_INTERVAL_MS = 80;

const DIFFICULTY_WORD = '(?:trivial|standard|hard|critical|basit|standart|zor|kritik)';
const DIFFICULTY_SUFFIX_RE = new RegExp(`(?:^|[\\s·|/,(-])${DIFFICULTY_WORD}\\)?$`, 'i');
const DIFFICULTY_DOT_PREFIX_RE = new RegExp(
  `^.+?\\s*·\\s*${DIFFICULTY_WORD}\\s*·\\s*(.+)$`,
  'i'
);

/**
 * Strips verbose `<agent> · <model> · <difficulty> — ` metadata prefixes from sub-agent titles
 * while keeping short intentional role prefixes like `Müfettiş — kanıt kontrolü` or `Codex — testler`.
 */
export function cleanSubagentTitle(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';

  const dashMatch = /\s+[—–]\s+/.exec(trimmed);
  if (dashMatch) {
    const left = trimmed.slice(0, dashMatch.index).trim();
    const right = trimmed.slice(dashMatch.index + dashMatch[0].length).trim();
    if (right && (left.includes('·') || DIFFICULTY_SUFFIX_RE.test(left))) {
      return right;
    }
  }

  const dotMatch = DIFFICULTY_DOT_PREFIX_RE.exec(trimmed);
  if (dotMatch?.[1]?.trim()) {
    return dotMatch[1].trim();
  }

  return trimmed;
}

const PHASE_LABELS: Record<SubagentPhase, string> = {
  spawning: 'Başlatılıyor',
  running: 'Çalışıyor',
  completed: 'Tamamlandı',
  failed: 'Başarısız',
  unknown: 'Durumu bilinmiyor',
};

function SubagentProgressIndicator(props: { phase: SubagentPhase }) {
  const [frame, setFrame] = createSignal(0);

  // The phase can change live (Orkestra workers); the spinner only runs while active.
  createEffect(() => {
    if (props.phase !== 'spawning' && props.phase !== 'running') return;
    const interval = window.setInterval(() => {
      setFrame((value) => (value + 1) % SPINNER_FRAMES.length);
    }, SPINNER_INTERVAL_MS);
    onCleanup(() => window.clearInterval(interval));
  });

  return (
    <span class={subagentIndicator} aria-label={PHASE_LABELS[props.phase]}>
      <Show
        when={props.phase === 'completed'}
        fallback={
          <Show
            when={props.phase === 'failed' || props.phase === 'unknown'}
            fallback={<span class={subagentSpinner}>{SPINNER_FRAMES[frame()]}</span>}
          >
            <span
              class={props.phase === 'failed' ? subagentDotFailed : subagentDotUnknown}
              title={PHASE_LABELS[props.phase]}
            />
          </Show>
        }
      >
        <span class={subagentCheckCompleted} title={PHASE_LABELS.completed} aria-hidden="true">
          ✓
        </span>
      </Show>
    </span>
  );
}

export function SubagentHeader(props: {
  item: ChatSubagentToolCall;
  height: number;
  expanded?: boolean;
  collapsible?: boolean;
}) {
  const commands = useCommands();
  const source = () => props.item.source ?? 'subagent';
  const phase = (): SubagentPhase => {
    const toolCallId = props.item.toolCallId;
    const live = toolCallId
      ? commands().resolveSubagentPhase?.({ toolCallId, name: props.item.name, source: source() })
      : undefined;
    return live ?? props.item.phase;
  };
  const meta = (): string | undefined => {
    const toolCallId = props.item.toolCallId;
    if (!toolCallId) return undefined;
    return commands().resolveSubagentMeta?.({ toolCallId, name: props.item.name, source: source() });
  };
  const label = () => {
    const base = PHASE_LABELS[phase()];
    const detail = meta();
    return detail ? `${base} · ${detail}` : base;
  };
  const rawName = () =>
    props.item.background ? `${props.item.name} (arka plan)` : props.item.name;
  const displayName = () => {
    const cleaned = cleanSubagentTitle(props.item.name) || props.item.name.trim();
    return props.item.background ? `${cleaned} (arka plan)` : cleaned;
  };
  const canOpen = () => Boolean(props.item.toolCallId && commands().onOpenSubagent);

  return (
    <div class={subagentHeader} style={{ height: `${props.height}px` }}>
      <div class={subagentNameRow}>
        <SubagentProgressIndicator phase={phase()} />
        <span
          class={clsx(subagentName, phase() === 'running' && textShimmer)}
          title={rawName()}
        >
          {displayName()}
        </span>
        <Show when={canOpen()}>
          <span
            class={subagentOpenButton}
            role="button"
            title="Alt ajanı yan panelde izle"
            data-subagent-open={props.item.id}
            data-subagent-tool-call-id={props.item.toolCallId}
            data-subagent-name={props.item.name}
            data-subagent-source={source()}
          >
            İzle ›
          </span>
        </Show>
      </div>
      <div
        class={clsx(subagentStatusRow, props.collapsible && subagentStatusRowCollapsible)}
        data-collapse-id={props.collapsible ? props.item.id : undefined}
        role={props.collapsible ? 'button' : undefined}
        aria-expanded={props.collapsible ? Boolean(props.expanded) : undefined}
        title={
          phase() === 'failed'
            ? (props.item.error ?? PHASE_LABELS.failed)
            : phase() === 'unknown'
              ? 'Son görüldüğünde çalışıyordu; nasıl bittiği bildirilmedi.'
              : label()
        }
      >
        <span class={subagentStatusText}>{label()}</span>
        <Show when={props.collapsible}>
          <span class={clsx(subagentChevron, props.expanded && subagentChevronExpanded)}>›</span>
        </Show>
      </div>
    </div>
  );
}
