import { Resizable, useCollapsiblePanelBinding } from '@orkestra/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { useMemo } from 'react';
import { EditorFileTree } from '@core/features/editor/contributions/browser/editor-file-tree';
import { ChangesPanel } from '@core/features/source-control/contributions/browser/changes-panel';
import { taskPanelLayoutsMemento } from '@core/features/tasks/contributions/mementos';
import { TerminalsPanel } from '@core/features/terminals/contributions/browser/task-terminal/terminal-panel';
import { useTaskComposition } from '@core/features/workbench/api/browser/task-composition-context';
import { createLayoutStorage } from '@core/primitives/mementos/browser';
import { TaskDetailsPanel } from './task-details-panel';

const SIDEBAR_TERMINAL_CLOSE_THRESHOLD = 10;

/**
 * Sağ görev kenar çubuğu gövdesi. Terminal açıldığında sohbetin altına değil,
 * doğrudan bu kenar çubuğunun alt boşluğuna boyutlandırılabilir bir kart olarak yerleşir.
 */
export const TaskSidebar = observer(function TaskSidebar() {
  const taskView = useTaskComposition();
  const activeTab = taskView.sidebarTab;
  const terminalDocked = taskView.isTerminalDrawerOpen;

  const layoutStorage = useMemo(
    () => createLayoutStorage(taskView.space, taskPanelLayoutsMemento),
    [taskView.space]
  );
  const terminalBinding = useCollapsiblePanelBinding({
    storageKey: 'task-sidebar-terminal-vertical',
    storage: layoutStorage,
    panelIds: ['task-sidebar-content', 'task-sidebar-terminal'],
    collapsiblePanelId: 'task-sidebar-terminal',
    open: terminalDocked,
    onCloseRequest: () => taskView.chrome.commands.closeTerminalDrawer(),
    closeThreshold: SIDEBAR_TERMINAL_CLOSE_THRESHOLD,
  });

  const primaryContent = (
    <div className="h-full min-h-0 overflow-hidden">
      {(activeTab === 'details' || activeTab === 'conversations') && (
        <TaskDetailsPanel terminalDocked={terminalDocked} />
      )}
      {activeTab === 'changes' && <ChangesPanel />}
      {activeTab === 'files' && <EditorFileTree />}
    </div>
  );

  return (
    <Resizable.Group
      orientation="vertical"
      id={`task-sidebar-terminal-vertical--${taskView.taskId}`}
      className="h-full min-h-0 overflow-hidden bg-background"
      {...terminalBinding.groupProps}
    >
      <Resizable.Panel id="task-sidebar-content" minSize="22%">
        {primaryContent}
      </Resizable.Panel>
      {terminalDocked && (
        <>
          <Resizable.Handle />
          <Resizable.Panel
            {...terminalBinding.collapsiblePanelProps}
            defaultSize={terminalBinding.collapsiblePanelProps.defaultSize ?? '54%'}
            minSize="22%"
          >
            <div
              data-testid="sidebar-terminal-dock"
              className="flex h-full min-h-0 flex-col bg-background px-3 pt-1.5 pb-3"
            >
              <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-(--em-surface)">
                <TerminalsPanel variant="sidebar" />
              </div>
            </div>
          </Resizable.Panel>
        </>
      )}
    </Resizable.Group>
  );
});
