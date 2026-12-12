import { BLOCK_REGISTRY } from '@components/rows/markdown/block-registry';
import type { StackLayout } from '@core/compose';
import type { Measured } from '@core/define';
import type { BlockLeafLayout } from '@core/layout/layout-types';
import { For, createMemo } from 'solid-js';
import { Dynamic } from 'solid-js/web';

function BlockLeafRender(props: { node: Measured<BlockLeafLayout> }) {
  const def = BLOCK_REGISTRY[props.node.layout.kind];
  if (!def) return null;
  // oxlint-disable-next-line typescript/no-explicit-any -- registry boundary
  return <Dynamic component={def.Render} node={props.node as any} />;
}

export type BlockStackViewProps = {
  node: Measured<StackLayout>;
  messageBodyRole?: 'assistant' | 'user' | 'thought';
};

export function BlockStackView(props: BlockStackViewProps) {
  // stack() allocates fresh placement wrappers on each streamed chunk.
  // Keep a settled block mounted only while its measured child and position
  // are identical. A growing paragraph or code fence gets a new measurement
  // and must remount because leaf renderers snapshot their layout at mount.
  const placed = createMemo<StackLayout['placed']>((previous) =>
    props.node.layout.placed.map((item, index) => {
      const old = previous?.[index];
      return old && old.child === item.child && old.top === item.top && old.id === item.id
        ? old
        : item;
    })
  );
  return (
    <div
      data-chat-message-body={props.messageBodyRole}
      style={{ position: 'relative', height: `${props.node.height}px`, width: '100%' }}
    >
      <For each={placed()}>
        {(p) => (
          <div
            style={{
              position: 'absolute',
              top: `${p.top}px`,
              left: 0,
              right: 0,
              height: `${p.child.height}px`,
            }}
          >
            <BlockLeafRender node={p.child as Measured<BlockLeafLayout>} />
          </div>
        )}
      </For>
    </div>
  );
}
