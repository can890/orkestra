import { observer } from 'mobx-react-lite';
import { useEffect, useRef, type ReactNode } from 'react';
import { usePaneContext } from '@core/primitives/workbench-shell/browser/tabs/pane-context';
import { PaneDropZone } from './tab-bar/draggable-tab';

export const TabBar = observer(function TabBar({
  trailingSlot,
  onEmptyDoubleClick,
}: {
  trailingSlot?: ReactNode;
  onEmptyDoubleClick?: () => void;
}) {
  const { paneId, pane } = usePaneContext();

  const resolvedTabs = pane.resolvedTabs;

  const scrollContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const id = pane.activeTabId;
    if (!id || !scrollContainerRef.current) return;
    const el = scrollContainerRef.current.querySelector<HTMLElement>(
      `[data-tabid="${CSS.escape(id)}"]`
    );
    el?.scrollIntoView({ behavior: 'instant', inline: 'nearest', block: 'nearest' });
  }, [pane.activeTabId, resolvedTabs.length]);

  return (
    // Any click in the tab bar (select, close, pin, empty space) should return
    // DOM focus to the active content. Child handlers run first; the rAF in
    // focusActiveContent() defers the focus call until after they settle.
    // The inline rename input stops propagation, so it keeps focus while editing.
    // The bar owns one paper surface, matching the task sidebar panels. Tabs
    // carry no fills — the active tab is marked by text contrast plus an
    // underline drawn inside the strip, just above the bottom border.
    <div
      className="task-tab-bar surface-paper flex h-9 shrink-0 items-center border-b border-border bg-(--em-surface)"
      onClick={() => pane.focusActiveContent()}
    >
      <div
        ref={scrollContainerRef}
        className="no-scrollbar flex h-full min-w-0 flex-1 items-center overflow-x-auto overflow-y-hidden"
        onWheel={(e) => {
          const el = scrollContainerRef.current;
          if (!el || el.scrollWidth <= el.clientWidth) return;
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && e.deltaY !== 0) {
            el.scrollLeft += e.deltaY;
          }
        }}
      >
        {resolvedTabs.map((tab) => {
          if (!pane.registry.has(tab.kind)) return null;
          const def = pane.registry.get(tab.kind);
          const TabItemComponent = def.TabBarItem;
          return <TabItemComponent key={tab.tabId} tab={tab} host={pane} ctx={pane.ctx} />;
        })}
        <PaneDropZone paneId={paneId} onDoubleClick={onEmptyDoubleClick} />
      </div>
      {trailingSlot && (
        <div className="flex h-full shrink-0 items-center gap-0.5 border-l border-border/50 bg-(--em-surface) px-1.5">
          {trailingSlot}
        </div>
      )}
    </div>
  );
});
