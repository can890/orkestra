import { clipTrackedHeight } from '@components/primitives/card-clip';
import type { StackLayout } from '@core/compose';
import { type Measured, type MeasureCtx, type RenderCtx } from '@core/define';
import { layoutBlockStack } from '@core/layout/block-stack';
import type { SegmentCtx } from '@core/units';
import { defineUnit } from '@core/units';
import { pxTokens } from '@styles/px-tokens';
import { assignInlineVars } from '@vanilla-extract/dynamic';
import { Show, createMemo } from 'solid-js';
import type { ChatPlan, ChatPlanEntry, PlanEntryPriority, PlanEntryStatus, ToolNode } from '@/model';
import { PlanCompactBar, PlanList } from './Plan';
import {
  planCard,
  planCardCompact,
  planCompactChevron,
  planCompactChevronExpanded,
  planCompactExpandedBody,
  planVars,
  type PlanStyleVars,
} from './plan.css';

export type PlanVars = {
  /** Border width (px) of the plan card. */
  border: number;
  /** Horizontal padding (px) inside the plan card border, each side. */
  padX: number;
  /** Vertical padding (px) inside the entry list, applied top and bottom. */
  padY: number;
  /** Width (px) of the status-icon box to the left of each entry body. */
  iconBox: number;
  /** Minimum height (px) of an entry, matching the status-icon box. */
  entryMinH: number;
  /** Horizontal gap (px) between the status icon and the entry text. */
  iconGap: number;
  /** Vertical gap (px) between consecutive plan entries. */
  entryGap: number;
  /** Pano kompakt modunda kapalı tek satır yüksekliği (bordür hariç). */
  compactBarH: number;
};

export function planFromItem(
  item: Extract<ToolNode, { kind: 'create-plan-tool-call' }>,
  ctx: SegmentCtx
): ChatPlan {
  const entries = item.entries ?? ctx.plan()?.entries ?? [];
  return {
    kind: 'plan',
    id: item.id,
    entries,
    turnEnded: !ctx.active,
    streaming: ctx.active && item.status === 'running',
    ...(ctx.compactPlan?.() ? { compact: true } : {}),
  };
}

/**
 * Pano kompakt modunda kapalıyken gösterilecek öne çıkan tek adımı seçer:
 * 1) Şu an aktif (`in_progress`) olan adım
 * 2) Yoksa sıradaki ilk `pending` adım
 * 3) Hepsi tamamlandıysa son `completed` adım
 */
export function pickFeaturedPlanEntry(entries: readonly ChatPlanEntry[]): ChatPlanEntry | null {
  if (entries.length === 0) return null;
  const active = entries.find((entry) => entry.status === 'in_progress');
  if (active) return active;
  const pending = entries.find((entry) => entry.status === 'pending');
  if (pending) return pending;
  return entries[entries.length - 1] ?? entries[0] ?? null;
}

export type PlanDisplayStatus = PlanEntryStatus | 'unconfirmed';

function planDisplayStatus(status: PlanEntryStatus, turnEnded?: boolean): PlanDisplayStatus {
  return turnEnded && status === 'in_progress' ? 'unconfirmed' : status;
}

export type PlanEntryLaid = {
  /** Pre-measured block stack for this entry's content. */
  measured: Measured<StackLayout>;
  status: PlanDisplayStatus;
  priority: PlanEntryPriority;
};

/** Total horizontal chrome: 2*padX + 2*border. */
function chromeX(vars: PlanVars, extraRight = 0): number {
  return 2 * vars.padX + 2 * vars.border + extraRight;
}

/** Total vertical chrome: top border + bottom border. */
function chromeY(vars: PlanVars): number {
  return 2 * vars.border;
}

/** Total entry indent: icon box + icon gap. */
function entryIndent(vars: PlanVars): number {
  return vars.iconBox + vars.iconGap;
}

const COMPACT_EXPANDED_CHEVRON_RESERVE = 22;

/** Lay out each entry's content into a measured block stack. */
function measureEntries(
  item: ChatPlan,
  ctx: MeasureCtx,
  vars: PlanVars,
  extraRight = 0
): PlanEntryLaid[] {
  const bodyWidth = Math.max(40, ctx.width - chromeX(vars, extraRight) - entryIndent(vars));
  return item.entries.map((entry, i) => {
    const blocks = ctx.caches.parseBlocks(`${item.id}:e${i}`, entry.content);
    const measured = layoutBlockStack(blocks, { ...ctx, width: bodyWidth }, { padY: 0 });
    return {
      measured,
      status: planDisplayStatus(entry.status, item.turnEnded),
      priority: entry.priority,
    };
  });
}

function listHeight(entries: PlanEntryLaid[], vars: PlanVars): number {
  if (entries.length === 0) return 0;
  const totalEntryH = entries.reduce(
    (sum, entry) => sum + Math.max(entry.measured.height, vars.entryMinH),
    0
  );
  const gaps = entries.length > 1 ? (entries.length - 1) * vars.entryGap : 0;
  return totalEntryH + gaps + 2 * vars.padY;
}

export function planMeasure(item: ChatPlan, ctx: MeasureCtx, vars: PlanVars): number {
  if (item.entries.length === 0) return 0;
  if (item.compact) {
    const isExpanded = ctx.expanded(item.id);
    if (!isExpanded) return vars.compactBarH + chromeY(vars);
    const entries = measureEntries(item, ctx, vars, COMPACT_EXPANDED_CHEVRON_RESERVE);
    return listHeight(entries, vars) + chromeY(vars);
  }
  const entries = measureEntries(item, ctx, vars);
  return listHeight(entries, vars) + chromeY(vars);
}

function PlanUnitRender(props: { data: ChatPlan; ctx: RenderCtx; vars: PlanVars }) {
  const mCtx = () => props.ctx.measureCtx?.();
  const isCompact = () => Boolean(props.data.compact);
  // Inverted semantics: stored "collapsed" bool = "expanded".
  const isExpanded = () => !isCompact() || props.ctx.viewState.isCollapsed(props.data.id);

  const entries = createMemo(() => {
    if (!isExpanded()) return [];
    const ctx = mCtx();
    if (!ctx || props.data.entries.length === 0) return [];
    return measureEntries(
      props.data,
      ctx,
      props.vars,
      isCompact() ? COMPACT_EXPANDED_CHEVRON_RESERVE : 0
    );
  });

  const featured = createMemo(() => {
    const entry = pickFeaturedPlanEntry(props.data.entries);
    return entry && {
      content: entry.content,
      status: planDisplayStatus(entry.status, props.data.turnEnded),
    };
  });

  const totalH = createMemo(() => {
    if (props.data.entries.length === 0) return 0;
    const ctx = mCtx();
    if (!ctx) {
      return isCompact() && !isExpanded()
        ? props.vars.compactBarH + chromeY(props.vars)
        : chromeY(props.vars) + 2 * props.vars.padY;
    }
    return planMeasure(props.data, ctx, props.vars);
  });

  const cardH = clipTrackedHeight(props.ctx, totalH);

  const listStyleVars = (): PlanStyleVars => ({
    cardH: isCompact() ? cardH() : totalH(),
    padX: props.vars.padX,
    padY: props.vars.padY,
    iconBox: props.vars.iconBox,
    entryMinH: props.vars.entryMinH,
    iconGap: props.vars.iconGap,
    entryGap: props.vars.entryGap,
    compactBarH: props.vars.compactBarH,
  });

  return (
    <Show when={props.data.entries.length > 0}>
      <Show
        when={isCompact()}
        fallback={
          <div
            class={planCard}
            style={assignInlineVars(planVars, pxTokens(listStyleVars()))}
            role="region"
            aria-label="Çalışma adımları"
          >
            <PlanList entries={entries()} />
          </div>
        }
      >
        <div
          class={planCardCompact}
          style={assignInlineVars(planVars, pxTokens(listStyleVars()))}
          data-collapse-id={props.data.id}
          role="button"
          aria-expanded={isExpanded()}
          aria-label={
            isExpanded()
              ? 'Çalışma adımlarını küçült'
              : 'Çalışma adımlarının tümünü görmek için tıkla'
          }
          title={isExpanded() ? 'Küçültmek için tıkla' : 'Tüm adımları görmek için tıkla'}
          onClick={(event) => {
            if (isExpanded() && window.getSelection()?.toString()) {
              event.stopPropagation();
            }
          }}
        >
          <Show
            when={isExpanded()}
            fallback={
              <Show when={featured()}>{(entry) => <PlanCompactBar featured={entry()} />}</Show>
            }
          >
            <span
              class={`${planCompactChevron} ${planCompactChevronExpanded}`}
              aria-hidden="true"
            >
              ›
            </span>
            <div class={planCompactExpandedBody}>
              <PlanList entries={entries()} />
            </div>
          </Show>
        </div>
      </Show>
    </Show>
  );
}

export const planUnitDef = defineUnit<ChatPlan, PlanVars>({
  kind: 'plan',
  margin: { top: 10, bottom: 10 },
  collapseIds: (item) => (item.compact ? [item.id] : []),
  vars: {
    border: 1,
    padX: 18,
    padY: 14,
    iconBox: 16,
    entryMinH: 20,
    iconGap: 11,
    entryGap: 10,
    compactBarH: 48,
  },

  estimate(item, ctx, vars): number {
    if (item.entries.length === 0) return 0;
    if (item.compact && !ctx.expanded(item.id)) {
      return vars.compactBarH + chromeY(vars);
    }
    const lineH = ctx.theme.fonts.body.lineHeight;
    const entryH = Math.max(lineH, vars.entryMinH);
    const gaps = item.entries.length > 1 ? (item.entries.length - 1) * vars.entryGap : 0;
    return item.entries.length * entryH + gaps + 2 * vars.padY + chromeY(vars);
  },

  measure: planMeasure,

  Render: PlanUnitRender,
});
