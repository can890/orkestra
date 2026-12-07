import { useCommands } from '@components/contexts/CommandsContext';
import { StreamContext, type StreamAnimation } from '@components/contexts/StreamContext';
import { BlockStackView } from '@components/primitives/BlockStackView';
import { CopyButton } from '@components/primitives/CopyButton';
import { IconFork, IconReply, IconRetry } from '@components/primitives/icons';
import type { StackLayout } from '@core/compose';
import type { MeasureCtx, Measured, RenderCtx } from '@core/define';
import { layoutBlockStack } from '@core/layout/block-stack';
import type { Block } from '@core/markdown/document';
import { blockPlainText } from '@core/markdown/plain-text';
import type { SegmentCtx } from '@core/units';
import { defineUnit } from '@core/units';
import { formatTurnFoldDuration } from '@state/turn-fold';
import { pxTokens } from '@styles/px-tokens';
import { assignInlineVars } from '@vanilla-extract/dynamic';
import { Show, createMemo } from 'solid-js';
import type { ChatMessage } from '@/model';
import { formatClockTime, formatFullMessageTime, useMinuteClock } from './format-time';
import {
  attachStripHeight,
  type MessageVars,
  userBubbleMaxWidth,
  userMessageGeometry,
} from './metrics';
import { measureSystemNotice, SystemNoticeMessage } from './SystemNoticeMessage';
import { UserMessageCard } from './UserMessageCard';
import {
  assistantActionBtn,
  assistantActionReveal,
  assistantOuter,
  assistantRoot,
  assistantTimestamp,
  assistantVars,
  footerRow,
  messageText,
  srOnly,
} from './message.css';
import { actionTooltip, actionTooltipStart } from '@components/primitives/action-tooltip.css';

export function messageFromItem(item: ChatMessage, ctx: SegmentCtx): ChatMessage {
  const notice = item.role === 'user' ? (ctx.userNotice?.(item) ?? null) : null;
  const streaming =
    item.streaming !== undefined ? item.streaming : ctx.active && item.role === 'assistant';
  return {
    ...item,
    ...(notice ? { notice } : {}),
    streaming,
    attachments: item.attachments?.map((attachment) => ({
      id: attachment.id,
      name: attachment.name,
      mimeType: attachment.mimeType,
      ...(attachment.dataUrl !== undefined ? { dataUrl: attachment.dataUrl } : {}),
    })),
  };
}

// ── Measure ───────────────────────────────────────────────────────────────────

export function measureMessage(item: ChatMessage, ctx: MeasureCtx, vars: MessageVars): number {
  if (item.role === 'user' && item.notice) {
    return measureSystemNotice(item, ctx, vars);
  }

  if (item.role === 'user') {
    // Kullanıcı balonu hiçbir zaman katlanmaz: yükseklik çizimle aynı geometriden gelir.
    return userMessageGeometry(item, ctx, vars).totalH;
  }

  const blocks = item.streaming
    ? ctx.caches.parseBlocksStreaming(item.id, item.text)
    : ctx.caches.parseBlocks(item.id, item.text);

  // assistant / thought
  const footer = item.role === 'assistant' ? vars.footerH : 0;
  if (blocks.length === 0) {
    return ctx.theme.fonts.body.lineHeight + footer;
  }
  const stack = layoutBlockStack(blocks, ctx, { isCollapsed: ctx.isCollapsed });
  return stack.height + footer;
}

function AssistantRender(props: { data: ChatMessage; ctx: RenderCtx; vars: MessageVars }) {
  const commands = useCommands();
  const mCtx = () => props.ctx.measureCtx?.();

  // One frontier Map per mounted instance — persists across streaming chunks
  // because the <For> in UnitRow keeps this component alive. Shared by ref with
  // StreamContext so Prose.tsx can update it after each render without reactivity.
  //
  // `streaming` and `settledCount` are reactive accessors so Code.tsx effects
  // track the per-block settled transition (fence close or blank-line boundary)
  // and highlight each block exactly once when it crosses that boundary.
  const parsed = createMemo(() => {
    const ctx = mCtx();
    if (!ctx) return { blocks: [] as Block[], settledCount: 0 };
    const blocks = props.data.streaming
      ? ctx.caches.parseBlocksStreaming(props.data.id, props.data.text)
      : ctx.caches.parseBlocks(props.data.id, props.data.text);
    const settledCount = props.data.streaming
      ? ctx.caches.settledBlockCount(props.data.id)
      : blocks.length;
    return { blocks, settledCount };
  });

  const streamAnimation: StreamAnimation = {
    frontier: new Map(),
    streaming: () => props.data.streaming === true,
    settledCount: () => parsed().settledCount,
  };

  const stack = createMemo<Measured<StackLayout> | null>(() => {
    const ctx = mCtx();
    if (!ctx) return null;
    const blocks = parsed().blocks;
    if (blocks.length === 0) return null;
    return layoutBlockStack(blocks, ctx, { isCollapsed: ctx.isCollapsed });
  });

  const totalH = createMemo(() => {
    const ctx = mCtx();
    if (!ctx) return props.data.role === 'assistant' ? props.vars.footerH : 0;
    return measureMessage(props.data, ctx, props.vars);
  });

  const plainText = () => {
    const ctx = mCtx();
    if (!ctx) return props.data.text;
    // Use the same parse path as the renderer so we don't trigger a full reparse
    // during streaming just for the screen-reader text.
    const parse = props.data.streaming ? ctx.caches.parseBlocksStreaming : ctx.caches.parseBlocks;
    return parse(props.data.id, props.data.text).map(blockPlainText).join('\n\n');
  };

  const role = () =>
    (props.data.role === 'thought' ? 'thought' : 'assistant') as 'thought' | 'assistant';

  const now = useMinuteClock();
  const formattedTime = () => formatClockTime(props.data.createdAt, now());
  const fullTime = () => formatFullMessageTime(props.data.createdAt) ?? undefined;
  const durationLabel = () => {
    const d = formatTurnFoldDuration(props.data.turnDurationMs);
    return d ? `${d} çalıştı` : null;
  };
  const metaText = () => {
    const dur = durationLabel();
    const time = formattedTime();
    if (dur && time) return `${dur} · ${time}`;
    return dur ?? time;
  };

  return (
    <div
      class={`${assistantOuter} ${messageText({ role: role() })} ${assistantRoot}`}
      style={assignInlineVars(assistantVars, pxTokens({ height: totalH() }))}
    >
      <div class={srOnly}>{plainText()}</div>
      <StreamContext.Provider value={props.data.streaming ? streamAnimation : null}>
        <Show when={stack()}>{(s) => <BlockStackView node={s()} messageBodyRole={role()} />}</Show>
      </StreamContext.Provider>
      <Show when={props.data.role === 'assistant'}>
        <div
          class={footerRow}
          style={{ height: `${props.vars.footerH}px` }}
          aria-hidden={props.data.streaming ? 'true' : undefined}
        >
          <Show when={!props.data.streaming}>
            <Show when={metaText()}>
              {(meta) => (
                <span class={assistantTimestamp} title={fullTime()}>
                  {meta()}
                </span>
              )}
            </Show>
            <CopyButton
              text={props.data.text}
              variant="icon"
              label="Kopyala"
              tooltipAlign="start"
              class={assistantActionReveal}
            />
            <Show when={commands().onForkFromMessage}>
              {(forkFrom) => (
                <button
                  type="button"
                  class={`${assistantActionBtn} ${actionTooltipStart}`}
                  aria-label="Bu yanıttan yeni sohbet aç"
                  data-tooltip="Bu yanıttan yeni sohbet aç"
                  onClick={() => forkFrom()({ itemId: props.data.id, text: props.data.text })}
                >
                  <IconFork />
                </button>
              )}
            </Show>
            <Show when={commands().onReplyToMessage}>
              {(replyTo) => (
                <button
                  type="button"
                  class={`${assistantActionBtn} ${actionTooltip}`}
                  aria-label="Bu yanıta cevap ver"
                  data-tooltip="Bu yanıta cevap ver"
                  onClick={() => replyTo()({ itemId: props.data.id, text: props.data.text })}
                >
                  <IconReply />
                </button>
              )}
            </Show>
            <Show when={commands().onRetryMessage}>
              {(retry) => (
                <button
                  type="button"
                  class={`${assistantActionBtn} ${actionTooltip}`}
                  aria-label="Yeniden üret"
                  data-tooltip="Yeniden üret"
                  onClick={() => retry()({ itemId: props.data.id, text: props.data.text })}
                >
                  <IconRetry />
                </button>
              )}
            </Show>
          </Show>
        </div>
      </Show>
    </div>
  );
}

// ── MessageUnitRender ─────────────────────────────────────────────────────────

function MessageUnitRender(props: { data: ChatMessage; ctx: RenderCtx; vars: MessageVars }) {
  if (props.data.role === 'user' && props.data.notice) {
    return <SystemNoticeMessage data={props.data} ctx={props.ctx} vars={props.vars} />;
  }
  if (props.data.role === 'user') {
    return <UserMessageCard data={props.data} ctx={props.ctx} vars={props.vars} />;
  }
  return <AssistantRender data={props.data} ctx={props.ctx} vars={props.vars} />;
}

// ── UnitDef ───────────────────────────────────────────────────────────────────

/** Kullanıcı isteği için pratikte sınırsız yükseklik (katlama kapalı). */
export const USER_MESSAGE_MAX_H = 1_000_000;

export const messageUnitDef = defineUnit<ChatMessage, MessageVars>({
  kind: 'message',
  margin: { top: 8, bottom: 8 },
  vars: {
    cardBorder: 1,
    // Kullanıcı istekleri hiçbir zaman katlanmaz: tamamı her zaman görünür. Sınırlar, ölçüm ve
    // çizim kodundaki ortak `min(içerik, sınır)` hesabı hiç devreye girmesin diye çok büyüktür.
    collapsedMaxH: USER_MESSAGE_MAX_H,
    expandedMaxH: USER_MESSAGE_MAX_H,
    // Claude tarzı balon: kenarlık şeffaf (1 px), yani görünür iç boşluk 18 × 12 px.
    userCardPadX: 17,
    userCardPadY: 11,
    attachThumb: 72,
    attachGap: 6,
    footerH: 26,
    // Balonun altındaki zaman + eylem satırı; gizliyken de yeri ayrılır (satır zıplamaz).
    userFooterH: 32,
    noticeBodyPadX: 12,
    noticeBodyPadY: 8,
    noticeBodyGap: 4,
  },

  estimate(item, ctx, vars): number {
    if (item.role === 'user' && item.notice) {
      return measureSystemNotice(item, ctx, vars);
    }
    if (item.role === 'user') {
      const lines = Math.max(1, Math.ceil(item.text.length / 60));
      const aH = attachStripHeight(
        item.attachments?.length ?? 0,
        userBubbleMaxWidth(ctx.width),
        vars
      );
      const bubble =
        aH > 0 && !item.text.trim()
          ? 0
          : lines * ctx.theme.fonts.body.lineHeight + 2 * vars.userCardPadY + 2 * vars.cardBorder;
      return aH + bubble + vars.userFooterH;
    }
    const lines = Math.max(1, Math.ceil(item.text.length / 60));
    const footer = item.role === 'assistant' ? vars.footerH : 0;
    return lines * ctx.theme.fonts.body.lineHeight + footer;
  },

  measure: measureMessage,

  Render: MessageUnitRender,
});
