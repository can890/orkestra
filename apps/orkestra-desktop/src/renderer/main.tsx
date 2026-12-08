import {
  connectSession,
  createChatContext,
  createChatState,
  createChatView,
  pinTopMode,
} from '@orkestra/chat-ui';
import ReactDOM from 'react-dom/client';
import { wireBrowserAgentRequests } from '@core/features/browser/browser/browser-agent-requests';
import { installChatUiRuntime } from '@core/features/conversations/api/browser/chat/chat-ui-runtime';
import { initHandoffPersistence } from '@core/features/conversations/api/browser/handoff-visibility';
import { configureDevPerfClient } from '@core/features/dev-perf/api/browser/client';
import { installMonacoFacetBinder } from '@core/features/editor/browser/monaco/install-monaco-facet-binder';
import { monacoBootstrap } from '@core/features/editor/browser/monaco/monaco-bootstrap';
import { getProjectManagerStore } from '@core/features/projects/api/browser/stores/project-selectors';
import { prefetchAppSettingsKey } from '@core/features/settings/api/browser/use-app-settings-key';
import { initSoundPlayer, soundPlayer } from '@core/features/settings/browser/sound-player';
import { getTasksWireClient } from '@core/features/tasks/api/browser/client';
import { scheduleGhostFreeChatCleanup } from '@core/features/tasks/api/browser/ghost-free-chat-cleanup';
import { getSidebarStore } from '@core/features/workbench/contributions/browser/app-stores';
import { workbenchSidebarMemento } from '@core/features/workbench/contributions/mementos';
import { appStoreContributions } from '@core/manifests/browser/app-scoped-stores';
import { featureViewRuntimes } from '@core/manifests/browser/browser-contributions';
import { viewCatalog } from '@core/manifests/browser/view-catalog';
import { mementoCatalog } from '@core/manifests/shared/memento-catalog';
import { log } from '@core/primitives/logging/browser/logger';
import { getMementosWireClient } from '@core/primitives/mementos/api/client';
import { configureMementos, initMementos } from '@core/primitives/mementos/browser';
import '@fontsource-variable/inter/index.css';
import '@orkestra/ui/style.css';
import '@orkestra/chat-ui/style.css';
import './index.css';
import 'devicon/devicon.min.css';
import 'katex/dist/katex.min.css';
import { MementoClientProvider, SubjectProvider } from '@core/primitives/mementos/react';
import {
  workbenchHistoryMemento,
  workbenchNavigationMemento,
} from '@core/primitives/navigation/api/mementos';
import { getNavigation } from '@core/primitives/navigation/browser/navigation-selectors';
import { createAppScope } from '@core/primitives/scoped-stores/browser';
import { appSubject } from '@core/primitives/subjects/api';
import { assertViewRuntimesComplete, registerViewRuntime } from '@core/primitives/views/react';
import { ErrorBoundary } from '@renderer/error-boundary';
import {
  dismissBootSplash,
  initBootSplash,
  showBootSplashEscapeHatch,
} from '@renderer/lib/boot/boot-splash';
import { migrateLegacySidebarSectionOpen } from '@renderer/lib/boot/legacy-sidebar-section-open';
import {
  appQueriesSettled,
  raceSplashGate,
  SPLASH_GATE_TIMEOUT_MS,
  waitForActiveProjectContext,
} from '@renderer/lib/boot/splash-gate';
import { wireDeepLinkRequests } from '@renderer/lib/deep-link-requests';
import { wireExternalLinkRequests } from '@renderer/lib/external-link-requests';
import { getDesktopWireClient } from '@renderer/lib/runtime/desktop-wire-client';
import { seedDesktopWire } from '@renderer/lib/runtime/seed-desktop-wire';
import { seedRendererNavigationHost } from '@renderer/lib/runtime/seed-navigation-host';
import { initRendererPerfVitals } from '@renderer/utils/perf-vitals';
import { initNotificationDeliveryListener } from '@root/src/core/services/notifications/browser';
import { HeySovraOverlayApp } from '@core/features/hey-sovra-ui/browser/hey-sovra-overlay';
import { App } from './App';
import { wireNavigationTelemetry } from './lib/stores/navigation-telemetry';

const bootstrapStartedAt = performance.now();
let lastBootMarkAt = bootstrapStartedAt;
function bootMark(mark: string, extra?: Record<string, unknown>): void {
  const now = performance.now();
  log.info('boot-timeline renderer', {
    mark,
    sincePageStartMs: Math.round(now),
    sinceBootstrapMs: Math.round(now - bootstrapStartedAt),
    sincePreviousMarkMs: Math.round(now - lastBootMarkAt),
    ...extra,
  });
  lastBootMarkAt = now;
}

function isHeySovraOverlaySurface(): boolean {
  try {
    return new URLSearchParams(window.location.search).get('surface') === 'hey-sovra-overlay';
  } catch {
    return false;
  }
}

async function bootstrapHeySovraOverlay() {
  document.documentElement.classList.add('hey-sovra-overlay-surface');
  seedDesktopWire();
  dismissBootSplash();
  ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
    <ErrorBoundary>
      <HeySovraOverlayApp />
    </ErrorBoundary>
  );
}

async function bootstrap() {
  if (isHeySovraOverlaySurface()) {
    await bootstrapHeySovraOverlay();
    return;
  }
  bootMark('bootstrap-start');
  // The static splash from index.html is already painted; wire its watchdog
  // escape hatch before anything that could block.
  initBootSplash();
  // Core owns wire access through the seeded-connection seam; seed it before
  // React mounts so any slice can reach the wire without host imports.
  seedDesktopWire();
  void initHandoffPersistence().catch(() => {});

  // Navigation lives in core behind a seeded host seam; the bootstrap hands it
  // the aggregated view catalog before the app scope creates the stores.
  seedRendererNavigationHost();

  installChatUiRuntime({
    connectSession,
    createChatContext,
    createChatState,
    createChatView,
    pinTopMode,
  });
  wireExternalLinkRequests();

  // Builds and activates all app-scoped stores (projects, machines, sidebar,
  // updates) before React mounts.
  createAppScope([...appStoreContributions]);
  // Agents open, select and close browser tabs through main; the handler reads
  // task compositions from the app scope, so it is wired after the scope exists.
  wireBrowserAgentRequests();
  // Give the app-global OpenFileStore its Monaco implementation before any
  // file tab can acquire facets (handle creation awaits Monaco internally).
  installMonacoFacetBinder();
  // Monaco starts first but is never awaited before render: facet handles
  // resolve it internally, so editors opened in the first second still work.
  void monacoBootstrap
    .init()
    .catch((error: unknown) => {
      log.warn('[monaco-bootstrap] init failed:', error);
    })
    .then(() => bootMark('monaco-ready'));
  initSoundPlayer();
  initNotificationDeliveryListener((sound, dedupeKey) => soundPlayer.play(sound, dedupeKey));
  initRendererPerfVitals();
  configureDevPerfClient(async () => (await getDesktopWireClient()).devPerf);

  // Stores may acquire memento spaces while project data loads, so initialize
  // the singleton before starting any store construction.
  configureMementos({
    getWireClient: getMementosWireClient,
    catalog: mementoCatalog,
    onError: (error) => log.error('Memento operation failed:', error),
  });
  const mementoClient = await initMementos();
  bootMark('mementos-initialized');

  void prefetchAppSettingsKey('interface');
  void prefetchAppSettingsKey('browser');

  for (const contribution of featureViewRuntimes) registerViewRuntime(contribution);
  assertViewRuntimesComplete(viewCatalog);

  const appSpace = mementoClient.subject(appSubject({}));
  const historyHandle = appSpace.handle(workbenchHistoryMemento);
  const legacyNavigationHandle = appSpace.handle(workbenchNavigationMemento);
  const sidebarHandle = appSpace.handle(workbenchSidebarMemento);
  const projectsLoaded = getProjectManagerStore()
    .load()
    .then(() => bootMark('projects-loaded'));
  // Memento reads queue behind the wire until the backend registers its
  // controllers, so navigation restore is a gate condition rather than a
  // render prerequisite. On the timeout path the restore lands after render;
  // the stores are observable, so the last-active view snaps in when ready.
  const navigationRestored = appSpace.ready.then(() => {
    bootMark('memento-handles-ready');
    getNavigation().attachMemento(historyHandle, legacyNavigationHandle);
    getSidebarStore().attachMemento(sidebarHandle);
    void migrateLegacySidebarSectionOpen(getSidebarStore(), window.localStorage, () =>
      sidebarHandle.flush()
    )
      .then((adopted) => {
        if (adopted.length > 0) log.info('Adopted legacy sidebar section open state', { adopted });
      })
      .catch((error: unknown) => log.warn('Legacy sidebar section migration failed', { error }));
    wireNavigationTelemetry(getNavigation());
  });
  wireDeepLinkRequests(navigationRestored);
  const sidebarInitialized = Promise.all([navigationRestored, projectsLoaded]).then(() => {
    if (!sidebarHandle.hasStoredValue) getSidebarStore().expandAllProjects();
  });

  // The gate below awaits only desktop context for the Project required by the restored view.
  const activeProjectReady = waitForActiveProjectContext({
    navigationRestored,
    projectsLoaded,
    activeProjectId: () => {
      const ref = getNavigation().currentRef;
      return ref.viewId === 'project' || ref.viewId === 'task'
        ? (ref.params as { projectId?: string }).projectId
        : undefined;
    },
    hydrateProjectContext: (projectId) => getProjectManagerStore().hydrateProjectContext(projectId),
  });

  const gate = raceSplashGate(
    [sidebarInitialized, activeProjectReady, appQueriesSettled()],
    SPLASH_GATE_TIMEOUT_MS
  );

  // Render immediately behind the splash; the gate only decides when the
  // splash lifts. Avoid double-mount in dev which can duplicate PTY sessions.
  ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
    <ErrorBoundary>
      <MementoClientProvider client={mementoClient}>
        <SubjectProvider subject={appSubject({})}>
          <App />
        </SubjectProvider>
      </MementoClientProvider>
    </ErrorBoundary>
  );
  bootMark('react-render-called');

  const outcome = await gate;
  dismissBootSplash();
  void scheduleGhostFreeChatCleanup({
    getClient: getTasksWireClient,
    openTaskIds: () => {
      const ref = getNavigation().currentRef;
      const taskId = ref.viewId === 'task' ? (ref.params as { taskId?: string }).taskId : undefined;
      return taskId ? [taskId] : [];
    },
    onResult: (result) => {
      if (result.removedCount > 0 || result.status === 'deferred') {
        log.info('Ghost free chat cleanup', result);
      }
    },
    onError: (error) => log.warn('Ghost free chat cleanup failed', { error }),
  });
  bootMark('app-content-ready', { gate: outcome });
  window.electronAPI.reportBootUsable();
}

bootstrap().catch((error: unknown) => {
  log.error('Renderer bootstrap failed:', error);
  // A fatal bootstrap error leaves nothing behind the splash; surface the
  // escape hatch so the user can restart or reach recovery.
  showBootSplashEscapeHatch();
});
