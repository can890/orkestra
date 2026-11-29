import type { TerminalShellId } from '@orkestra/core/primitives/terminal-shell/api';
import { EmptyState } from '@orkestra/ui/react/components';
import { Button } from '@orkestra/ui/react/primitives';
import { Loader2 } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';
import { useIsActiveTask } from '@core/features/tasks/api/browser/hooks/use-is-active-task';
import { useTaskViewContext } from '@core/features/tasks/contributions/browser/task-view-context';
import { useTerminalShellAvailability } from '@core/features/terminals/api/browser/use-terminal-shell-availability';
import {
  TerminalDrawerTabBar,
  type TerminalDrawerMode,
  type TerminalShellMenuState,
} from '@core/features/terminals/browser/task-terminal/terminal-drawer-tab-bar';
import { resolveTerminalPanelActiveItem } from '@core/features/terminals/browser/task-terminal/terminal-panel-selection';
import { TerminalPtyContent } from '@core/features/terminals/browser/task-terminal/terminal-pty-content';
import { usePaneScope } from '@core/features/workbench/api/browser/tabs/use-pane-scope';
import {
  useTaskComposition,
  useTerminals,
  useWorkspace,
  useWorkspaceId,
} from '@core/features/workbench/api/browser/task-composition-context';
import { lifecycleScriptsStoreToken } from '@core/features/workspaces/contributions/browser/workspace-stores';
import { projectAvailabilityUi } from '@core/manifests/browser/project-availability-ui';
import { BoundShortcut } from '@core/primitives/keybindings/browser/shortcut';
import { ViewScopeInstanceProvider } from '@core/primitives/view-scopes/react';

export const TerminalsPanel = observer(function TerminalsPanel({
  variant = 'drawer',
}: {
  variant?: 'drawer' | 'sidebar';
} = {}) {
  const { projectId, taskId } = useTaskViewContext();
  const workspaceId = useWorkspaceId();
  const taskView = useTaskComposition();
  const workspace = useWorkspace();
  const terminalMgr = useTerminals();
  const terminalTabView = taskView.terminalTabs;
  const lifecycleScriptsMgr = workspace.get(lifecycleScriptsStoreToken);
  const isActive = useIsActiveTask(taskId);
  const remoteConnectionId = workspace.sshConnectionId;
  const liveActionsDisabled = terminalMgr.hostAccess?.liveAction.kind === 'disabled';
  const liveActionDisabledReason = projectAvailabilityUi.getLiveActionDisabledReason(projectId);
  const [shouldLoadShellAvailability, setShouldLoadShellAvailability] = useState(false);
  const [mode, setMode] = useState<TerminalDrawerMode>(() =>
    taskView.terminalDrawerActiveItem?.kind === 'script' ? 'scripts' : 'terminals'
  );
  const [autoSpawnFailed, setAutoSpawnFailed] = useState(false);
  const previousActiveItemRef = useRef(taskView.terminalDrawerActiveItem);
  const closingLastTabRef = useRef(false);
  const autoCreatingRef = useRef(false);
  const shellAvailabilityQuery = useTerminalShellAvailability(remoteConnectionId, {
    enabled: shouldLoadShellAvailability && !liveActionsDisabled,
  });
  const shellMenuState: TerminalShellMenuState = shellAvailabilityQuery.data
    ? { kind: 'ready', availability: shellAvailabilityQuery.data }
    : shellAvailabilityQuery.isError
      ? {
          kind: 'error',
          message:
            shellAvailabilityQuery.error instanceof Error
              ? shellAvailabilityQuery.error.message
              : 'Failed to load',
        }
      : { kind: 'loading' };

  const shouldAutoFocus =
    isActive && taskView.isTerminalDrawerOpen && taskView.focusedRegion === 'bottom';

  const lifecycleScriptTabs = lifecycleScriptsMgr?.tabs ?? [];
  const terminalIdsOpenInMain = new Set<string>();
  for (const group of taskView.paneLayout.groups) {
    for (const entry of group.pane.entries.values()) {
      if (entry.kind !== 'terminal') continue;
      const terminalId = (entry.state as { terminalId?: unknown }).terminalId;
      if (typeof terminalId === 'string') terminalIdsOpenInMain.add(terminalId);
    }
  }

  const terminalTabs = terminalTabView.tabs.filter(
    (terminal) => !terminalIdsOpenInMain.has(terminal.data.id)
  );

  // Unified active item — spans both terminals and scripts sections.
  const activeItem = resolveTerminalPanelActiveItem({
    requestedActiveItem: taskView.terminalDrawerActiveItem,
    activeTerminalId: terminalTabView.activeTabId,
    terminalIds: terminalTabs.map((terminal) => terminal.data.id),
    scriptIds: lifecycleScriptTabs.map((script) => script.data.id),
  });

  const selectedTerminalId =
    activeItem.kind === 'terminal' ? activeItem.id || undefined : terminalTabs[0]?.data.id;
  const selectedScriptId =
    activeItem.kind === 'script'
      ? activeItem.id
      : (lifecycleScriptsMgr?.activeTabId ?? lifecycleScriptTabs[0]?.data.id);
  const activeTerminalId = mode === 'terminals' ? selectedTerminalId : undefined;
  const activeScriptId = mode === 'scripts' ? selectedScriptId : undefined;

  const activeSession =
    mode === 'terminals'
      ? (terminalMgr.sessions.get(activeTerminalId ?? '') ?? null)
      : (lifecycleScriptTabs.find((script) => script.data.id === activeScriptId)?.session ?? null);

  const allSessionIds = [
    ...terminalTabs
      .map((t) => terminalMgr.sessions.get(t.data.id)?.sessionId)
      .filter((id): id is string => Boolean(id)),
    ...lifecycleScriptTabs.map((s) => s.session.sessionId),
  ];

  useEffect(() => {
    const previousActiveItem = previousActiveItemRef.current;
    const currentActiveItem = taskView.terminalDrawerActiveItem;
    const changed =
      currentActiveItem &&
      (currentActiveItem.kind !== previousActiveItem?.kind ||
        currentActiveItem.id !== previousActiveItem.id);

    if (changed) {
      setMode(currentActiveItem.kind === 'script' ? 'scripts' : 'terminals');
    }
    previousActiveItemRef.current = currentActiveItem;
  }, [taskView, taskView.terminalDrawerActiveItem?.id, taskView.terminalDrawerActiveItem?.kind]);

  useEffect(() => {
    if (!taskView.isTerminalDrawerOpen || terminalTabs.length > 0) {
      closingLastTabRef.current = false;
      setAutoSpawnFailed(false);
    }
  }, [taskView.isTerminalDrawerOpen, terminalTabs.length]);

  // Terminal açıldığında boş "Henüz terminal yok" ekranı yerine anında canlı bir terminal başlat.
  useEffect(() => {
    if (
      !taskView.isTerminalDrawerOpen ||
      mode !== 'terminals' ||
      liveActionsDisabled ||
      terminalMgr.isLoaded !== true ||
      terminalTabs.length > 0 ||
      closingLastTabRef.current ||
      autoCreatingRef.current ||
      autoSpawnFailed
    ) {
      return;
    }
    autoCreatingRef.current = true;
    void taskView
      .openNewTerminal()
      .then((createdId) => {
        if (!createdId) setAutoSpawnFailed(true);
      })
      .catch(() => {
        setAutoSpawnFailed(true);
      })
      .finally(() => {
        autoCreatingRef.current = false;
      });
  }, [
    taskView,
    taskView.isTerminalDrawerOpen,
    mode,
    liveActionsDisabled,
    terminalMgr.isLoaded,
    terminalTabs.length,
    autoSpawnFailed,
  ]);

  const handleHoverTerminal = (id: string) => {
    if (liveActionsDisabled) return;
    const session = terminalMgr.sessions.get(id);
    if (session?.status === 'disconnected') void session.connect();
  };

  const activeStore = mode === 'terminals' ? terminalTabView : (lifecycleScriptsMgr ?? undefined);
  const {
    attachRef: attachPaneScope,
    instance: paneScopeInstance,
    isFocused,
  } = usePaneScope(`terminal-drawer:${projectId}:${taskId}`, activeStore ?? terminalTabView);

  const handleCreate = async (shell?: TerminalShellId) => {
    if (liveActionsDisabled) return;
    closingLastTabRef.current = false;
    setAutoSpawnFailed(false);
    setMode('terminals');
    await taskView.openNewTerminal(shell);
  };

  const handleRemoveTerminal = (id: string) => {
    if (terminalTabs.length <= 1) {
      closingLastTabRef.current = true;
      terminalTabView.removeTab(id);
      taskView.chrome?.commands.closeTerminalDrawer();
      return;
    }
    terminalTabView.removeTab(id);
  };

  const handleShellMenuOpen = () => {
    if (liveActionsDisabled) return;
    if (!shouldLoadShellAvailability) {
      setShouldLoadShellAvailability(true);
      return;
    }
    if (!shellAvailabilityQuery.isFetching) void shellAvailabilityQuery.refetch();
  };

  const handleRunScript = (id: string) => {
    const script = lifecycleScriptsMgr?.tabs.find((s) => s.data.id === id);
    if (!script || script.isRunning) return;
    setMode('scripts');
    lifecycleScriptsMgr?.setActiveTab(id);
    taskView.setTerminalDrawerActiveItem({ kind: 'script', id });
    void script.run().catch(() => {});
  };

  const handleStopScript = (id: string) => {
    const script = lifecycleScriptsMgr?.tabs.find((s) => s.data.id === id);
    if (!script) return;
    script.stop();
  };

  const handleModeChange = (nextMode: TerminalDrawerMode) => {
    setMode(nextMode);

    if (nextMode === 'terminals') {
      const terminalId = terminalTabView.activeTabId ?? terminalTabs[0]?.data.id;
      if (!terminalId) return;
      terminalTabView.setActiveTab(terminalId);
      taskView.setTerminalDrawerActiveItem({ kind: 'terminal', id: terminalId });
      return;
    }

    const scriptId = lifecycleScriptsMgr?.activeTabId ?? lifecycleScriptTabs[0]?.data.id;
    if (!scriptId) return;
    lifecycleScriptsMgr?.setActiveTab(scriptId);
    taskView.setTerminalDrawerActiveItem({ kind: 'script', id: scriptId });
  };

  const terminalEmptyState = autoSpawnFailed ? (
    <EmptyState
      bare
      label="Terminal başlatılamadı"
      description="Shell oturumu açılırken bir sorun oluştu."
      action={
        <projectAvailabilityUi.LiveActionGuard projectId={projectId}>
          <Button
            disabled={liveActionsDisabled}
            size="sm"
            variant="secondary"
            onClick={() => void handleCreate()}
            className="flex items-center gap-2"
          >
            Tekrar dene
            <BoundShortcut command="task.newTerminal" variant="keycaps" />
          </Button>
        </projectAvailabilityUi.LiveActionGuard>
      }
    />
  ) : (
    <div className="flex h-full items-center justify-center gap-2 text-xs text-foreground-muted">
      <Loader2 className="size-3.5 animate-spin" />
      <span>Terminal başlatılıyor…</span>
    </div>
  );

  const scriptsEmptyState = (
    <EmptyState
      bare
      label="Henüz script tanımlı değil"
      description="Proje ayarlarından kurulum veya çalıştırma script'i ekleyebilirsiniz."
    />
  );

  return (
    <ViewScopeInstanceProvider instance={paneScopeInstance}>
      <div
        ref={attachPaneScope}
        tabIndex={-1}
        className="surface-paper flex h-full flex-col bg-(--em-surface)"
        onPointerDownCapture={(event) => event.currentTarget.focus({ preventScroll: true })}
        onFocus={() => {
          taskView.setFocusedRegion('bottom');
        }}
      >
        <TerminalDrawerTabBar
          compact={variant === 'sidebar'}
          onCloseDrawer={
            variant === 'sidebar' ? () => taskView.chrome?.commands.closeTerminalDrawer() : undefined
          }
          isFocused={isFocused}
          projectId={projectId}
          liveActionsDisabled={liveActionsDisabled}
          mode={mode}
          onModeChange={handleModeChange}
          lifecycleScriptsMgr={lifecycleScriptsMgr}
          activeScriptId={activeScriptId}
          onSelectScript={(id) => {
            setMode('scripts');
            lifecycleScriptsMgr?.setActiveTab(id);
            taskView.setTerminalDrawerActiveItem({ kind: 'script', id });
          }}
          onRunScript={handleRunScript}
          onStopScript={handleStopScript}
          terminals={terminalTabs}
          activeTerminalId={activeTerminalId}
          shellMenuState={shellMenuState}
          onShellMenuOpen={handleShellMenuOpen}
          onRetryShellAvailability={() => void shellAvailabilityQuery.refetch()}
          onSelectTerminal={(id) => {
            setMode('terminals');
            terminalTabView.setActiveTab(id);
            taskView.setTerminalDrawerActiveItem({ kind: 'terminal', id });
          }}
          onAddTerminal={(shell) => void handleCreate(shell)}
          onRemoveTerminal={handleRemoveTerminal}
          onRenameTerminal={(id, name) => void terminalMgr.renameTerminal(id, name)}
          onHoverTerminal={handleHoverTerminal}
        />
        <TerminalPtyContent
          className="min-h-0 flex-1"
          activeSession={activeSession}
          allSessionIds={allSessionIds}
          autoFocus={shouldAutoFocus}
          emptyState={mode === 'scripts' ? scriptsEmptyState : terminalEmptyState}
          unavailableState={
            <EmptyState
              bare
              label="Terminal kullanılamıyor"
              description={liveActionDisabledReason ?? 'Canlı işlemler şu anda kullanılamıyor.'}
            />
          }
          disabledReason={mode === 'terminals' ? liveActionDisabledReason : null}
          workspaceId={workspaceId}
          terminalPaddingBottom={0}
        />
      </div>
    </ViewScopeInstanceProvider>
  );
});
