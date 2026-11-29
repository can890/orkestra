import { BlockStackView } from '@components/primitives/BlockStackView';
import {
  PlanCompletedIcon,
  PlanInProgressIcon,
  PlanPendingIcon,
} from '@components/primitives/icons';
import { vars } from '@styles/theme.css';
import { For, Match, Switch } from 'solid-js';
import type { PlanDisplayStatus, PlanEntryLaid } from './plan.def';
import {
  planCompactBar,
  planCompactChevron,
  planCompactText,
  planEntryActive,
  planEntryCompleted,
  planEntryPending,
  planVars,
} from './plan.css';

// ── Status visual helpers ─────────────────────────────────────────────────────

function iconColor(status: PlanDisplayStatus): string {
  if (status === 'in_progress') return vars.fgMuted;
  if (status === 'completed') return vars.fgPassive;
  return `color-mix(in srgb, ${vars.fgPassive} 74%, transparent)`;
}

function entryTextClass(status: PlanDisplayStatus): string {
  if (status === 'in_progress') return planEntryActive;
  if (status === 'completed') return planEntryCompleted;
  return planEntryPending;
}

function statusAriaLabel(status: PlanDisplayStatus): string {
  if (status === 'completed') return 'tamamlandı';
  if (status === 'in_progress') return 'devam ediyor';
  if (status === 'unconfirmed') return 'Tur bitti, adımın sonucu bildirilmedi';
  return 'bekliyor';
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function PlanStatusGlyph(props: { status: PlanDisplayStatus }) {
  return (
    <div
      style={{
        width: planVars.iconBox,
        height: planVars.entryMinH,
        'flex-shrink': '0',
        display: 'flex',
        'align-items': 'center',
        'justify-content': 'center',
        color: iconColor(props.status),
        'user-select': 'none',
      }}
      aria-label={statusAriaLabel(props.status)}
      title={props.status === 'unconfirmed' ? statusAriaLabel(props.status) : undefined}
    >
      <Switch fallback={<PlanPendingIcon />}>
        <Match when={props.status === 'completed'}>
          <PlanCompletedIcon />
        </Match>
        <Match when={props.status === 'in_progress'}>
          <PlanInProgressIcon />
        </Match>
      </Switch>
    </div>
  );
}

// ── Compact Plan Bar (Pano kapalı tek satır görünümü) ─────────────────────────

export function PlanCompactBar(props: { featured: { content: string; status: PlanDisplayStatus } }) {
  return (
    <div class={planCompactBar}>
      <PlanStatusGlyph status={props.featured.status} />
      <span class={`${planCompactText} ${entryTextClass(props.featured.status)}`}>
        {stripInlineMarkdown(props.featured.content)}
      </span>
      <span class={planCompactChevron} aria-hidden="true">
        ›
      </span>
    </div>
  );
}

// ── PlanList ──────────────────────────────────────────────────────────────────

export type PlanListProps = {
  entries: PlanEntryLaid[];
};

export function PlanList(props: PlanListProps) {
  return (
    <div
      style={{
        'padding-top': planVars.padY,
        'padding-bottom': planVars.padY,
      }}
    >
      <For each={props.entries}>
        {(entry, i) => (
          <div
            style={{
              display: 'flex',
              'align-items': 'flex-start',
              'column-gap': planVars.iconGap,
              'margin-top': i() > 0 ? planVars.entryGap : '0',
            }}
          >
            <PlanStatusGlyph status={entry.status} />
            <div class={entryTextClass(entry.status)} style={{ flex: '1', 'min-width': '0' }}>
              <BlockStackView node={entry.measured} />
            </div>
          </div>
        )}
      </For>
    </div>
  );
}
