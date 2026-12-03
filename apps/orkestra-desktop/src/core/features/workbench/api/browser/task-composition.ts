import { nativePathIdentityKey } from '@orkestra/core/primitives/path/api';
import type { TerminalShellId } from '@orkestra/core/primitives/terminal-shell/api';
import { computed, makeAutoObservable, observable, reaction, runInAction, when } from 'mobx';
import type { ConversationManagerStore } from '@core/features/conversations/api/browser/conversation-manager';
import { retryConversationPtyHydration } from '@core/features/conversations/api/browser/conversation-view-switch';
import { isSupersededConversation } from '@core/features/conversations/api/browser/handoff-visibility';
import { EditorViewStore } from '@core/features/editor/api/browser/task-editor/stores/editor-view-store';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import {
  asAvailableProject,
  getProjectStore,
} from '@core/features/projects/api/browser/stores/project-selectors';
import { workspaceChromeStoreToken } from '@core/features/projects/contributions/project-stores';
import { DiffViewStore } from '@core/features/source-control/api/browser/diff-view/stores/diff-view-store';
import { createPrAutomationStore } from '@core/features/source-control/api/browser/pr-automation-wiring';
import type { GitRepositoryStore } from '@core/features/source-control/api/browser/stores/git-repository-store';
import type { PrAutomationStore } from '@core/features/source-control/api/browser/stores/pr-automation-store';
import { PrStore } from '@core/features/source-control/api/browser/stores/pr-store';
import { getTaskPrAssociationStore } from '@core/features/source-control/api/browser/stores/task-source-control-selectors';
import {
  diffTabManagerStoreToken,
  gitCheckoutStoreToken,
} from '@core/features/source-control/contributions/browser/workspace-store-tokens';
import {
  taskPrAutomationMemento,
  type PrAutomationMementoState,
} from '@core/features/source-control/contributions/mementos';
import { PreviewServerStore } from '@core/features/tasks/api/browser/stores/preview-server-store';
import {
  taskChromeStore,
  type TaskChromeStore,
  type TaskFocusedRegion,
} from '@core/features/tasks/api/browser/stores/task-chrome-store';
import { TaskNavigationParticipant } from '@core/features/tasks/api/browser/stores/task-navigation-participant';
import type { TaskStore } from '@core/features/tasks/api/browser/stores/task-store';
import { type SidebarTab } from '@core/features/tasks/api/browser/types';
import {
  taskDiffPreferencesMemento,
  taskDiffSelectionMemento,
  taskEditorTreeMemento,
  taskPaneLayoutMemento,
  taskPanelLayoutsMemento,
  taskTerminalSelectionMemento,
  type TaskDiffPreferencesState,
  type TaskDiffSelectionState,
  type TaskPaneLayoutState,
  type TaskTerminalSelectionState,
  type TerminalDrawerActiveItem,
} from '@core/features/tasks/contributions/mementos';
import { taskSubject } from '@core/features/tasks/contributions/subject';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import { computeSeededGridDimensions } from '@core/features/terminals/api/browser/pty/seeded-grid-dimensions';
import type { TerminalManagerStore } from '@core/features/terminals/api/browser/task-terminal/terminal-manager';
import { TerminalTabViewStore } from '@core/features/terminals/api/browser/task-terminal/terminal-tab-view-store';
import type { TaskTabContext } from '@core/features/workbench/api/browser/tabs/task-tab-context';
import { taskTabView } from '@core/features/workbench/api/browser/task-tab-registry';
import {
  deleteSplitPaneLayoutEntries,
  resolvePaneLayoutFilePaths,
  sanitizeDiffSelection,
} from '@core/features/workbench/browser/task-composition-state';
import type { WorkspaceStore } from '@core/features/workspaces/api/browser/stores/workspace';
import { workspaceRegistry } from '@core/features/workspaces/api/browser/stores/workspace-registry';
import { createChromeStore } from '@core/primitives/chrome-stores/browser';
import { log } from '@core/primitives/logging/browser/logger';
import {
  createLayoutStorage,
  sanitizedMemento,
  type MementoHandle,
  type SubjectSpace,
} from '@core/primitives/mementos/browser';
import { getMementoClient } from '@core/primitives/mementos/browser';
import { getNavigation } from '@core/primitives/navigation/browser/navigation-selectors';
import { focusTracker } from '@core/primitives/telemetry/browser/focus-tracker';

export type RendererKind =
  | 'monaco'
  | 'markdown'
  | 'diff'
  | 'agents'
  | 'browser'
  | 'terminal'
  | 'other-file';

/**
 * Workbench-owned composition boundary for a task view.
 *
 * Task identity is joined to workspace-scoped stores only here. Feature state is
 * resolved through scoped-store tokens and task-tab providers rather than being
 * attached to TaskStore.
 */
export class TaskComposition {
  readonly space: SubjectSpace<'task'>;
  /** Task chrome command store — the only mutation path for chrome facts. */
  readonly chrome: TaskChromeStore;
  readonly paneLayout: ReturnType<typeof taskTabView.createPaneLayoutStore>;
  readonly terminalTabs: TerminalTabViewStore;
  readonly editorView: EditorViewStore;

  get activePane(): ReturnType<typeof taskTabView.createPaneLayoutStore>['focusedPane'] {
    return this.paneLayout.focusedPane;
  }

  diffView: DiffViewStore | null = null;
  prStore: PrStore | null = null;
  /** PR otomasyonu (otomatik düzelt); PR deposu ile birlikte oluşur ve yok edilir. */
  prAutomation: PrAutomationStore | null = null;
  previewServers: PreviewServerStore | null = null;

  private readonly _disposers: (() => void)[] = [];
  private _sessionDisposers: (() => void)[] = [];
  private _workspace: WorkspaceStore | null = null;
  private _acquiredWorkspaceId: string | null = null;
  private _activated = false;
  private _isCreatingTerminal = false;
  private _paneHydrated = false;
  private _seededEmptyPane = false;
  private _initializing = false;
  /** Embedded surfaces holding the pane layout "view active" without navigation. */
  private _surfaceVisibilityHolds = 0;

  private readonly _terminalSelectionHandle: MementoHandle<TaskTerminalSelectionState>;
  private readonly _diffPreferencesHandle: MementoHandle<TaskDiffPreferencesState>;
  private readonly _diffSelectionHandle: MementoHandle<TaskDiffSelectionState>;
  private readonly _prAutomationHandle: MementoHandle<PrAutomationMementoState>;

  constructor(
    readonly projectId: string,
    readonly taskId: string,
    readonly workspaceId: string,
    private readonly _taskStore: TaskStore,
    private readonly _terminals: TerminalManagerStore,
    private readonly _conversations: ConversationManagerStore,
    private readonly _gitRepository: GitRepositoryStore
  ) {
    this.space = getMementoClient().subject(taskSubject({ taskId }));
    this.chrome = createChromeStore(taskChromeStore, this.space);
    this._terminalSelectionHandle = sanitizedMemento(
      this.space.handle(taskTerminalSelectionMemento),
      {
        deps: () =>
          this._terminals.isLoaded ? new Set(this._terminals.terminals.keys()) : undefined,
        sanitize: sanitizeTerminalSelection,
      }
    );
    this._diffPreferencesHandle = this.space.handle(taskDiffPreferencesMemento);
    this._diffSelectionHandle = this.space.handle(taskDiffSelectionMemento);
    this._prAutomationHandle = this.space.handle(taskPrAutomationMemento);

    const taskRef = taskViewDef({ projectId, taskId });
    const getWorkspacePath = () => this._workspace?.path;
    const paneLayoutMemento = sanitizedMemento(
      sanitizedMemento(this.space.handle(taskPaneLayoutMemento), {
        deps: () =>
          this._conversations.list.data
            ? new Set(this._conversations.conversations.keys())
            : undefined,
        sanitize: sanitizePaneLayoutConversations,
      }),
      {
        deps: getWorkspacePath,
        sanitize: resolvePaneLayoutFilePaths,
      }
    );
    const taskCtx: TaskTabContext = {
      viewId: taskId,
      projectId,
      workspaceId,
      taskId,
      get workspacePath(): string | undefined {
        return getWorkspacePath();
      },
      getRemoteConnectionId: () => this._workspace?.sshConnectionId,
    };
    // Split-pane sizes live on the shared panel-layouts storage (spec:
    // pane-layout ownership); when a pane group is destroyed its persisted
    // entries are dropped so a later re-split starts fresh from defaults.
    const panelLayoutsHandle = this.space.handle(taskPanelLayoutsMemento);
    const panelLayoutsStorage = createLayoutStorage(this.space, taskPanelLayoutsMemento);
    this.paneLayout = taskTabView.createPaneLayoutStore(taskCtx, {
      snapshotMemento: paneLayoutMemento,
      onActiveTabChange: (tabId) => {
        if (tabId) getNavigation().reportLocation(taskRef, { tabId });
      },
      onPaneDestroyed: (paneId) => {
        deleteSplitPaneLayoutEntries(
          panelLayoutsStorage,
          Object.keys(panelLayoutsHandle.value.layouts),
          paneId
        );
      },
    });
    this._disposers.push(
      getNavigation().attachParticipant(taskRef, new TaskNavigationParticipant(this.paneLayout))
    );
    // Feed measured pane dimensions to conversation PTY spawns so the first
    // spawn starts at the pane's real size instead of the backend default.
    this._conversations.setInitialSizeResolver((conversationId) =>
      resolveConversationInitialSize(this.paneLayout, conversationId)
    );
    this.terminalTabs = new TerminalTabViewStore(
      this._terminalSelectionHandle,
      () => this._terminals
    );
    this.editorView = new EditorViewStore(
      this.paneLayout,
      projectId,
      workspaceId,
      this.space.handle(taskEditorTreeMemento),
      this._terminals.hostAccess
    );

    makeAutoObservable<
      TaskComposition,
      | '_diffPreferencesHandle'
      | '_diffSelectionHandle'
      | '_terminalSelectionHandle'
      | '_prAutomationHandle'
    >(this, {
      paneLayout: false,
      terminalTabs: false,
      editorView: false,
      diffView: observable.ref,
      activeRenderer: computed,
      space: false,
      chrome: false,
      _terminalSelectionHandle: false,
      _diffPreferencesHandle: false,
      _diffSelectionHandle: false,
      _prAutomationHandle: false,
      prAutomation: observable.ref,
    });

    this._disposers.push(
      reaction(
        () =>
          (getNavigation().currentRef.viewId === 'task' &&
            (getNavigation().currentRef.params as { taskId?: string }).taskId === taskId) ||
          this._surfaceVisibilityHolds > 0,
        (isActive) => this.paneLayout.setViewActive(isActive),
        { fireImmediately: true }
      ),
      reaction(
        () => ({
          state: this._taskStore.state,
          workspaceId: this._taskStore.workspaceId,
          path: this._taskStore.workspacePath,
          sshConnectionId: this._taskStore.workspaceSshConnectionId,
        }),
        () => this.syncWorkspace(),
        { fireImmediately: true }
      ),
      // focusedRegion is mutated only inside chrome commands; the analytics
      // transition observes the ephemeral field so every path is reported.
      reaction(
        () => this.chrome.ephemeral.focusedRegion,
        (region) => focusTracker.transition({ focusedRegion: region }, 'region_switch')
      ),
      reaction(
        () => this._conversations.conversations.size,
        () => this._seedInitialConversationIfEmpty()
      ),
      reaction(
        () => {
          if (!this._paneHydrated) return '';
          const parts: string[] = [];
          for (const group of this.paneLayout.groups) {
            for (const tabId of group.pane.tabOrder) {
              const entry = group.pane.entries.get(tabId);
              if (!entry || (entry.kind !== 'acp-chat' && entry.kind !== 'conversation')) continue;
              const conversationId = (entry.state as { conversationId?: string } | undefined)
                ?.conversationId;
              if (!conversationId) continue;
              const convType = this._conversations.conversations.get(conversationId)?.data.type;
              if (convType !== 'acp' && convType !== 'pty') continue;
              parts.push(`${group.paneId}:${tabId}:${entry.kind}:${conversationId}:${convType}`);
            }
          }
          return parts.join('|');
        },
        () => this._reconcileConversationTabViews(),
        { fireImmediately: true }
      )
    );
  }

  /**
   * Keeps the pane layout "view active" while a surface other than the navigation-owned task
   * view (for example a board tile) shows this task. Returns an idempotent release.
   */
  retainSurfaceVisibility(): () => void {
    this._surfaceVisibilityHolds += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      runInAction(() => {
        this._surfaceVisibilityHolds -= 1;
      });
    };
  }

  get sidebarTab(): SidebarTab {
    return this.chrome.state.sidebarTab;
  }

  get isSidebarCollapsed(): boolean {
    return this.chrome.state.sidebarCollapsed;
  }

  get isPrPanelVisible(): boolean {
    const ref = getNavigation().currentRef;
    const params = ref.params as { projectId?: string; taskId?: string };
    const project = asAvailableProject(getProjectStore(this.projectId));
    return (
      ref.viewId === taskViewDef.id &&
      params.projectId === this.projectId &&
      params.taskId === this.taskId &&
      this.space.isHydrated &&
      project !== undefined &&
      !!this._workspace?.get(gitCheckoutStoreToken).hasData &&
      !this.isSidebarCollapsed &&
      this.sidebarTab === 'changes' &&
      !project.get(workspaceChromeStoreToken).state.zen.active &&
      this.diffView?.changesView.expandedSections.pullRequests === true
    );
  }

  get isTerminalDrawerOpen(): boolean {
    return this.chrome.state.terminalDrawerOpen;
  }

  /** Terminal sağ panelde görünür durumda mı? (Sağ panel daraltıldıysa kapalı sayılır.) */
  get isTerminalDrawerVisible(): boolean {
    return this.chrome.state.terminalDrawerOpen && !this.chrome.state.sidebarCollapsed;
  }

  /** Ana bölmeye taşınmamış, terminal dock'unda görünen terminaller. */
  get drawerTerminalIds(): string[] {
    const openInMain = new Set<string>();
    for (const group of this.paneLayout.groups) {
      for (const entry of group.pane.entries.values()) {
        if (entry.kind !== 'terminal') continue;
        const terminalId = (entry.state as { terminalId?: unknown }).terminalId;
        if (typeof terminalId === 'string') openInMain.add(terminalId);
      }
    }
    return this.terminalTabs.tabs
      .filter((tab) => !openInMain.has(tab.data.id))
      .map((tab) => tab.data.id);
  }

  get focusedRegion(): TaskFocusedRegion {
    return this.chrome.ephemeral.focusedRegion;
  }

  get terminalDrawerActiveItem(): TerminalDrawerActiveItem | undefined {
    return this._terminalSelectionHandle.value.activeItem;
  }

  get activeRenderer(): RendererKind {
    const desc = this.activePane.activeEntry;
    if (desc?.kind === 'diff') return 'diff';
    if (desc?.kind === 'browser') return 'browser';
    if (desc?.kind === 'terminal') return 'terminal';
    const resource = this.activePane.activeResourceOfKind<FileTabResource>('file');
    if (!resource) return 'agents';
    if (resource.fileKind === 'markdown' && resource.viewMode === 'preview') return 'markdown';
    if (resource.fileKind === 'text' || resource.viewMode === 'source') return 'monaco';
    return 'other-file';
  }

  get workspace(): WorkspaceStore | null {
    return this._workspace;
  }

  /**
   * True once the persisted pane layout has been restored. Opening tabs before
   * that would be lost: hydration replaces the initial pane.
   */
  get isPaneLayoutHydrated(): boolean {
    return this._paneHydrated;
  }

  private async hydrateAndSeedPaneLayout(): Promise<void> {
    if (this._paneHydrated) return;
    await this._conversations.list.load();
    // Persisted pane state must be loaded before hydrate() reads it; the
    // conversations-list await above is not a reliable ordering guarantee.
    // hydrate() also awaits the memento's own ready internally, so restore
    // can never silently skip on slow hydration.
    await this.space.ready;
    await this.paneLayout.hydrate();
    runInAction(() => {
      this._paneHydrated = true;
    });
    this._seedInitialConversationIfEmpty();
  }

  private _reconcileConversationTabViews(): void {
    if (!this._paneHydrated) return;
    const mismatches: Array<{
      paneId: string;
      tabId: string;
      conversationId: string;
      targetType: 'acp' | 'pty';
      expectedKind: 'acp-chat' | 'conversation';
    }> = [];

    for (const group of this.paneLayout.groups) {
      for (const tabId of [...group.pane.tabOrder]) {
        const entry = group.pane.entries.get(tabId);
        if (!entry || (entry.kind !== 'acp-chat' && entry.kind !== 'conversation')) continue;
        const conversationId = (entry.state as { conversationId?: string } | undefined)
          ?.conversationId;
        if (!conversationId) continue;
        const convType = this._conversations.conversations.get(conversationId)?.data.type;
        if (convType !== 'acp' && convType !== 'pty') continue;
        const expectedKind = convType === 'acp' ? 'acp-chat' : 'conversation';
        if (entry.kind !== expectedKind) {
          mismatches.push({
            paneId: group.paneId,
            tabId,
            conversationId,
            targetType: convType,
            expectedKind,
          });
        }
      }
    }

    if (mismatches.length === 0) return;

    runInAction(() => {
      for (const item of mismatches) {
        const group = this.paneLayout.groups.find((g) => g.paneId === item.paneId);
        if (!group) continue;
        // Tek sekmeli (hideTabBar) panel dahil son sekme kapanırken panelin kapanmaması için önce yenisini aç.
        this.paneLayout.open(
          item.expectedKind,
          { conversationId: item.conversationId },
          { target: { paneId: item.paneId }, preview: false }
        );
        group.pane.closeTab(item.tabId);
        if (item.targetType === 'pty') {
          retryConversationPtyHydration(this.taskId, item.conversationId);
        }
      }
    });
  }

  private _seedInitialConversationIfEmpty(): void {
    if (!this._paneHydrated || this._seededEmptyPane) return;
    if (!this.paneLayout.groups.every((group) => group.pane.tabOrder.length === 0)) {
      this._seededEmptyPane = true;
      return;
    }
    const candidates = Array.from(this._conversations.conversations.entries()).filter(
      ([id]) => !isSupersededConversation(id)
    );
    const preferred =
      candidates.find(([, store]) => store.isInitialConversation) ??
      candidates[candidates.length - 1];
    if (!preferred) return;
    this._seededEmptyPane = true;
    const [id, store] = preferred;
    runInAction(() => {
      if (store.data.type === 'acp') {
        this.paneLayout.open('acp-chat', { conversationId: id }, { preview: false });
      } else {
        this.paneLayout.open('conversation', { conversationId: id }, { preview: false });
      }
    });
  }

  activate(): void {
    this._activated = true;
    if (this._acquiredWorkspaceId) workspaceRegistry.activate(this._acquiredWorkspaceId);
  }

  private syncWorkspace(): void {
    const {
      workspaceId,
      workspacePath: path,
      workspaceSshConnectionId: sshConnectionId,
    } = this._taskStore;
    if (this._taskStore.state !== 'provisioned' || workspaceId !== this.workspaceId || !path) {
      this.suspend();
      this.releaseWorkspace();
      return;
    }
    if (
      this._acquiredWorkspaceId === workspaceId &&
      this._workspace !== null &&
      nativePathIdentityKey(this._workspace.path) === nativePathIdentityKey(path) &&
      this._workspace.sshConnectionId === sshConnectionId
    ) {
      return;
    }

    this.suspend();
    this.releaseWorkspace();
    this._workspace = workspaceRegistry.acquire({
      projectId: this.projectId,
      workspaceId,
      path,
      gitRepository: this._gitRepository,
      sshConnectionId,
    });
    this._acquiredWorkspaceId = workspaceId;
    if (this._activated) workspaceRegistry.activate(workspaceId);
    this.initialize();
  }

  private releaseWorkspace(): void {
    if (this._acquiredWorkspaceId) {
      workspaceRegistry.release(this._acquiredWorkspaceId, this._workspace ?? undefined);
    }
    this._acquiredWorkspaceId = null;
    this._workspace = null;
  }

  private initialize(): void {
    if (
      this.previewServers ||
      this._initializing ||
      !this._workspace ||
      !this._acquiredWorkspaceId
    ) {
      return;
    }
    const workspace = this._workspace;
    const workspaceId = this._acquiredWorkspaceId;
    this._initializing = true;
    void this.initializeReadyWorkspace(workspace, workspaceId);
  }

  private async initializeReadyWorkspace(
    workspace: WorkspaceStore,
    workspaceId: string
  ): Promise<void> {
    this.previewServers = new PreviewServerStore({
      projectId: this.projectId,
      workspaceId,
      connectionId: workspace.sshConnectionId,
      hostAccess: this._terminals.hostAccess,
    });
    this.previewServers.start();

    try {
      await this.hydrateAndSeedPaneLayout();
    } catch (error) {
      log.error('Failed to hydrate task pane layout:', error);
    }
    if (this._workspace !== workspace || this._acquiredWorkspaceId !== workspaceId) {
      this._initializing = false;
      return;
    }
    const gitCheckout = workspace.get(gitCheckoutStoreToken);
    this.prStore = new PrStore(
      this.projectId,
      workspaceId,
      this._gitRepository,
      gitCheckout,
      getTaskPrAssociationStore(this._taskStore)
    );

    const diffSelectionHandle = sanitizedMemento(this._diffSelectionHandle, {
      deps: () =>
        gitCheckout.hasData
          ? new Set([
              ...gitCheckout.unstagedFileChanges.map((file) => file.path),
              ...gitCheckout.stagedFileChanges.map((file) => file.path),
            ])
          : undefined,
      sanitize: sanitizeDiffSelection,
    });
    this.diffView = new DiffViewStore(
      gitCheckout,
      this.prStore,
      this._diffPreferencesHandle,
      diffSelectionHandle
    );
    // Otomatik düzelt açıkken panel kapalı olsa da canlı PR ayrıntısı (kontroller + yorumlar)
    // izlenir; yenileme yine motorun mevcut akışından gelir, yeni yoklama eklenmez.
    this.prAutomation = createPrAutomationStore({
      projectId: this.projectId,
      taskId: this.taskId,
      handle: this._prAutomationHandle,
      prStore: this.prStore,
      conversations: this._conversations,
    });
    this.prStore.bindDetails(() => {
      const automated = this.prAutomation?.autoFix === true;
      return {
        visible: this.isPrPanelVisible || automated,
        comments: this.diffView?.effectivePrTab === 'checks' || automated,
      };
    });
    this.prAutomation.start();
    workspace.get(diffTabManagerStoreToken).bindSession({
      gitCheckout,
      pr: this.prStore,
      diffView: this.diffView,
    });

    this.paneLayout.startPersistence();
    this.editorView.startFiles(workspace.path, workspace.sshConnectionId);
    this._sessionDisposers.push(
      reaction(
        () => {
          const files = this.editorView.files;
          if (!files) return '';
          const expanded = [...this.editorView.expandedPaths].sort().join('\0');
          const loaded = [...files.loadedPaths].sort().join('\0');
          const pending = [...files.pendingPaths].sort().join('\0');
          return `${expanded}::${loaded}::${pending}::${files.nodes.size}`;
        },
        () => {
          const files = this.editorView.files;
          if (files) files.reconcileVisibleScopes(this.editorView.expandedPaths);
        },
        { fireImmediately: true }
      )
    );
    this._initializing = false;
  }

  suspend(): void {
    this.diffView?.dispose();
    this.diffView = null;
    this._workspace?.get(diffTabManagerStoreToken).unbindSession();
    this.prAutomation?.dispose();
    this.prAutomation = null;
    this.prStore?.dispose();
    this.prStore = null;
    this.previewServers?.dispose();
    this.previewServers = null;
    this.paneLayout.stopPersistence();
    for (const dispose of this._sessionDisposers) dispose();
    this._sessionDisposers = [];
    this.editorView.disposeFiles();
  }

  dispose(): void {
    this._conversations.setInitialSizeResolver(null);
    this.suspend();
    this.releaseWorkspace();
    for (const dispose of this._disposers) dispose();
    this.paneLayout.dispose();
    this.terminalTabs.dispose();
    this.editorView.dispose();
    void this.space.release().catch((error: unknown) => getMementoClient().reportError(error));
  }

  activateLastTabOfKind(kind: 'conversation' | 'file' | 'diff' | 'browser' | 'terminal'): void {
    const tabId = [...this.activePane.tabOrder]
      .reverse()
      .find((id) => this.activePane.entries.get(id)?.kind === kind);
    if (!tabId) return;
    const panelView =
      kind === 'conversation'
        ? 'agents'
        : kind === 'file'
          ? 'editor'
          : kind === 'diff'
            ? 'diff'
            : kind === 'browser'
              ? 'browser'
              : 'terminal';
    focusTracker.transition({ mainPanel: panelView }, 'panel_switch');
    this.activePane.setActiveTab(tabId);
  }

  revealWorkspaceFile(path: string): void {
    if (
      typeof this.editorView.canRevealFile === 'function' &&
      !this.editorView.canRevealFile(path)
    ) {
      return;
    }
    this.chrome.commands.openSidebarTab('files');
    void this.editorView.revealFile(path);
  }

  setFocusedRegion(region: TaskFocusedRegion): void {
    this.chrome.commands.focusRegion(region);
  }

  setTerminalDrawerActiveItem(item: TerminalDrawerActiveItem): void {
    this._terminalSelectionHandle.update((current) => ({ ...current, activeItem: item }));
  }

  async openNewTerminal(shell?: TerminalShellId): Promise<string | undefined> {
    this.chrome.commands.openTerminalDrawer();
    const terminalId = await this.createDefaultTerminal(shell);
    if (!terminalId) return undefined;
    runInAction(() => {
      this.terminalTabs.setActiveTab(terminalId);
      this.setTerminalDrawerActiveItem({ kind: 'terminal', id: terminalId });
    });
    return terminalId;
  }

  /**
   * Sağ panel terminalini açar; açık bir terminal yoksa anında yeni bir aktif terminal oluşturur.
   */
  async ensureTerminalAndOpen(shell?: TerminalShellId): Promise<string | undefined> {
    this.chrome.commands.openTerminalDrawer();
    await this._terminals.list.load().catch(() => {});
    const availableIds = this.drawerTerminalIds;
    if (availableIds.length === 0) {
      return this.openNewTerminal(shell);
    }
    const targetId =
      this.terminalTabs.activeTabId && availableIds.includes(this.terminalTabs.activeTabId)
        ? this.terminalTabs.activeTabId
        : availableIds[0]!;
    runInAction(() => {
      this.terminalTabs.setActiveTab(targetId);
      this.setTerminalDrawerActiveItem({ kind: 'terminal', id: targetId });
    });
    return targetId;
  }

  /**
   * Sağ paneldeki terminal alanını aç/kapat. Açılırken hazır terminal yoksa hemen oluşturur.
   */
  async toggleTerminalDrawer(): Promise<void> {
    if (this.isTerminalDrawerVisible) {
      this.chrome.commands.closeTerminalDrawer();
      return;
    }
    await this.ensureTerminalAndOpen();
  }

  /**
   * Verilen shell komutunu sağ paneldeki canlı PTY terminalinde açıp koşturur.
   */
  async runCommandInTerminal(
    command: string,
    options?: { shell?: TerminalShellId; newTab?: boolean; cwd?: string }
  ): Promise<string | undefined> {
    const trimmed = command.trim();
    if (!trimmed) return this.ensureTerminalAndOpen(options?.shell);

    const createdFresh = options?.newTab || this.drawerTerminalIds.length === 0;
    const terminalId = createdFresh
      ? await this.openNewTerminal(options?.shell)
      : await this.ensureTerminalAndOpen(options?.shell);
    if (!terminalId) return undefined;

    const session = this._terminals.sessions.get(terminalId);
    if (!session) return terminalId;
    await session.connect().catch(() => {});

    const fullCommand = options?.cwd?.trim()
      ? `cd ${posixSingleQuote(options.cwd.trim())} && ${trimmed}`
      : trimmed;
    const rawCmd = fullCommand.replace(/\r\n/g, '\n');
    // Interactive zsh has BANG_HIST enabled by default, which corrupts `!` inside double quotes
    // (e.g. `echo "Merhaba!"` → `dquote>`). Wrapping with `eval '...'` keeps single-quoted literal
    // semantics so `!` and newlines execute cleanly in the current shell with env & aliases intact.
    const safeCmd =
      rawCmd.includes('!') || rawCmd.includes('\n')
        ? `eval ${posixSingleQuote(rawCmd)}`
        : rawCmd;
    const normalized = `${safeCmd}\r`;
    const dispatch = () => {
      if (session.status === 'ready' && session.pty) {
        session.pty.sendInput(normalized);
      }
    };
    if (createdFresh) {
      // Yeni başlatılan shell'in ilk prompt'a oturması için kısa bekleme.
      window.setTimeout(dispatch, 260);
    } else {
      dispatch();
    }
    return terminalId;
  }

  private async createDefaultTerminal(shell?: TerminalShellId): Promise<string | undefined> {
    if (this._isCreatingTerminal) return undefined;
    this._isCreatingTerminal = true;
    try {
      return (await this._terminals.createDefaultTerminal(shell))?.id;
    } catch (error) {
      log.error('Failed to create terminal:', error);
      return undefined;
    } finally {
      runInAction(() => {
        this._isCreatingTerminal = false;
      });
    }
  }
}

const INITIAL_SIZE_MEASUREMENT_TIMEOUT_MS = 150;

/**
 * Waits briefly for the pane hosting the conversation tab (or the focused
 * pane) to report its first pixel measurement, then converts it to cols/rows
 * so the PTY can spawn at the pane's real size. Resolves null — leaving the
 * spawn on the backend's default size — when no measurement lands in time.
 */
async function resolveConversationInitialSize(
  paneLayout: TaskComposition['paneLayout'],
  conversationId?: string
): Promise<{ cols: number; rows: number } | null> {
  // Yield one microtask: hydrate fires from inside the tab's initialize(),
  // before the entry is registered on its pane, so an immediate scan would
  // miss the tab and fall back to the focused pane.
  await Promise.resolve();
  const pane =
    (conversationId
      ? paneLayout.groups.find((group) => group.pane.hasOpenKey('conversation', conversationId))
          ?.pane
      : undefined) ?? paneLayout.focusedPane;
  try {
    await when(() => pane.dimensions !== null, { timeout: INITIAL_SIZE_MEASUREMENT_TIMEOUT_MS });
  } catch {
    return null;
  }
  const dimensions = pane.dimensions;
  if (!dimensions) return null;
  return computeSeededGridDimensions(dimensions.width, dimensions.height);
}

function sanitizeTerminalSelection(
  value: TaskTerminalSelectionState,
  terminalIds: ReadonlySet<string>
): TaskTerminalSelectionState {
  const tabOrder = value.tabOrder.filter((id) => terminalIds.has(id));
  const activeTabId =
    value.activeTabId && terminalIds.has(value.activeTabId) ? value.activeTabId : tabOrder[0];
  const activeItem =
    value.activeItem?.kind === 'terminal' && !terminalIds.has(value.activeItem.id)
      ? undefined
      : value.activeItem;
  return { ...value, tabOrder, activeTabId, activeItem };
}

function sanitizePaneLayoutConversations(
  value: TaskPaneLayoutState,
  conversationIds: ReadonlySet<string>
): TaskPaneLayoutState {
  const groups = value.groups.map((group) => {
    const tabs = group.tabManager.tabs.filter(
      (tab) =>
        (tab.kind !== 'conversation' && tab.kind !== 'acp-chat') ||
        conversationIds.has(tab.conversationId)
    );
    const activeTabId =
      group.tabManager.activeTabId && tabs.some((tab) => tab.tabId === group.tabManager.activeTabId)
        ? group.tabManager.activeTabId
        : tabs[0]?.tabId;
    return {
      ...group,
      tabManager: {
        ...group.tabManager,
        tabs,
        activeTabId,
      },
    };
  });
  const activeGroupId = groups.some((group) => group.groupId === value.activeGroupId)
    ? value.activeGroupId
    : groups[0]?.groupId;
  return {
    ...value,
    groups,
    activeGroupId: activeGroupId ?? value.activeGroupId,
  };
}

function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
