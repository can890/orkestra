import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  parseLaunchTarget,
  type AgentNotificationTarget,
} from '@/core/agent-notifications/launch-target';
import {
  configureAgentNotifications,
  consumeLaunchTarget,
  isAgentNotificationBridgeAvailable,
  setVisibleConversation,
} from '@/core/agent-notifications/native';
import { agentNotificationPrefs } from '@/core/agent-notifications/preferences';
import { AgentNotificationSync } from '@/core/agent-notifications/sync';
import {
  DEFAULT_REMOTE_CATALOG,
  buildOrchestraSettings,
  mapRemoteAgentCatalog,
  type RemoteCatalogAgent,
} from '@/core/agent-team';
import { AppSession } from '@/core/app-session';
import { openConversation } from '@/core/conversation-session';
import { isHeySovraNativeAvailable, syncHeySovraNativeHosts } from '@/core/hey-sovra';
import {
  getCachedWorkbenchSync,
  loadCachedWorkbench,
  saveCachedChat,
  saveCachedWorkbench,
  type CachedWorkbench,
} from '@/core/local-cache';
import {
  buildActiveWorkList,
  mapAccounts,
  mapAgentNames,
  mapConversations,
  mapHandoffList,
  mapHandoffSuperseded,
  mapHistoryPage,
  mapNotifications,
  mapProjects,
  mapRemoteSkills,
  mapSessionSummaries,
  mapTasks,
  mapUsage,
  resolveConversationTitle,
  type AccountView,
  type ConversationView,
  type HandoffRecordView,
  type NotificationView,
  type ProjectView,
  type ProviderUsageView,
  type RemoteSkillView,
  type SessionSummaryView,
  type TaskView,
} from '@/core/mappers';
import { pendingChats } from '@/core/mobile-outbox';
import { showNativeNotification, triggerHaptic } from '@/core/native-bridge';
import { createPairingRepository } from '@/core/pairing-store';
import { phoneControl, watchPhoneControl } from '@/core/phone-control';
import { createDeviceSecureStore } from '@/core/secure-store';
import { getSnooze, useTaskSnoozes } from '@/core/task-snoozes';
import { initTheme } from '@/core/theme';
import { TranscriptStore } from '@/core/transcript-store';
import { voiceSpeech } from '@/core/voice-speech';
import {
  FREE_CHAT_PROJECT_ID,
  LOCAL_HOST,
  MAC_UPDATE_REQUIRED_NOTE,
  REMOTE_TOPICS,
  RemoteCallError,
  describeCallError,
  isUnsupportedProcedureError,
  topicOf,
  unwrapResult,
  type LiveSubscription,
  type RemoteApi,
} from '@/core/wire-client';
import { ConnectionBanner, GlobalPermissionBanner, Loading, SovraMark } from './ui/components';
import { CreateModal, type CreateMode } from './ui/CreateModal';
import { HeySovraAssistant } from './ui/HeySovraAssistant';
import { useConnectionStatus, useLive, useQuery } from './ui/hooks';
import { FolderIcon, GaugeIcon, LayoutGridIcon, MessageSquareIcon, SettingsIcon } from './ui/icons';
import { TabBar, type TabId } from './ui/kit';
import { NewChatSheet, type NewChatRequest } from './ui/NewChatSheet';
import { NotificationsSheet } from './ui/NotificationsSheet';
import { closeTopOverlay } from './ui/overlay-back';
import { CORE_USAGE_PROVIDERS, primaryRemainingPercent } from './ui/ProviderBrand';
import { QuickHostSheet } from './ui/QuickHostSheet';
import './styles/hey-sovra.css';
import { useRouter } from './ui/router';
import { AccountsScreen } from './ui/screens/AccountsScreen';
import { ConversationsScreen, TasksScreen } from './ui/screens/BrowseScreens';
import { ChatScreen } from './ui/screens/ChatScreen';
import { HomeScreen } from './ui/screens/HomeScreen';
import { PairingScreen } from './ui/screens/PairingScreen';
import { PanoScreen } from './ui/screens/PanoScreen';
import { ProjectsScreen } from './ui/screens/ProjectsScreen';
import { SettingsScreen } from './ui/screens/SettingsScreen';

declare global {
  interface Window {
    __orkestraHandleBack?: () => 'handled' | 'exit';
  }
}

/** Arka plandan bu süreden uzun süre sonra dönünce soket canlılığı ping ile doğrulanır (kesilmez). */
const BACKGROUND_PROBE_MS = 2_000;
const ROOT_BACK_EXIT_WINDOW_MS = 2_000;
const MOBILE_LAST_AGENT_KEY = 'orkestra:mobile:last-agent';
const QUICK_CHAT_PROVIDERS = [
  'antigravity',
  'claude',
  'codex',
  'kimi',
  'glm',
  'grok',
  'qwen-colab',
] as const;

/** İlk mesajdan kısa görev başlığı: ilk satır, en çok 48 karakter. */
function titleFromPrompt(prompt: string): string {
  const firstLine = prompt.trim().split(/\r?\n/, 1)[0]!.trim();
  return firstLine.length > 48 ? `${firstLine.slice(0, 47).trimEnd()}…` : firstLine;
}

function newMobileUuid(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  const bytes = c.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
const EMPTY_PROJECTS: ProjectView[] = [];
const EMPTY_CONVERSATIONS: ConversationView[] = [];
const EMPTY_SESSIONS: Record<string, SessionSummaryView> = {};
const EMPTY_NAMES: Record<string, string> = {};
const EMPTY_ACCOUNTS: AccountView[] = [];
const EMPTY_HANDOFFS: Record<string, HandoffRecordView> = {};
const EMPTY_SUPERSEDED: Record<string, string> = {};
const EMPTY_NOTIFICATIONS: NotificationView[] = [];
const EMPTY_TASKS_BY_ID: Record<string, TaskView> = {};

function useAllProjectTasks(
  api: RemoteApi,
  projects: readonly ProjectView[],
  connected: boolean
): Record<string, TaskView> {
  const [tasksById, setTasksById] = useState<Record<string, TaskView>>(EMPTY_TASKS_BY_ID);

  const projectIdsKey = useMemo(() => {
    const ids = new Set<string>([FREE_CHAT_PROJECT_ID]);
    for (const p of projects) {
      if (p.id) ids.add(p.id);
    }
    return [...ids].sort().join(',');
  }, [projects]);

  useEffect(() => {
    if (!connected || !projectIdsKey) return;
    const ids = projectIdsKey.split(',').filter(Boolean);
    const byProject = new Map<string, TaskView[]>();
    const subs: LiveSubscription<unknown>[] = [];
    let active = true;

    const emitMerged = () => {
      if (!active) return;
      const merged: Record<string, TaskView> = {};
      for (const list of byProject.values()) {
        for (const task of list) {
          merged[task.id] = task;
        }
      }
      setTasksById(merged);
    };

    for (const projectId of ids) {
      const sub = api.live<unknown>(topicOf(REMOTE_TOPICS.tasks, { projectId }), (raw) => {
        byProject.set(projectId, mapTasks(raw, projectId));
        emitMerged();
      });
      sub.ready.catch(() => {});
      subs.push(sub);
    }

    return () => {
      active = false;
      for (const sub of subs) sub.dispose();
    };
  }, [api, connected, projectIdsKey]);

  return tasksById;
}

export function App() {
  useEffect(() => {
    initTheme();
  }, []);

  const session = useMemo(
    () =>
      new AppSession({
        repository: createPairingRepository(createDeviceSecureStore()),
        clientName: 'Android telefon',
        platform: 'android',
      }),
    []
  );
  const state = useSyncExternalStore(session.subscribe, session.getState, session.getState);

  useEffect(() => {
    void session.init();
    let hiddenAt: number | null = null;
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
      } else {
        const awayMs = hiddenAt !== null ? Date.now() - hiddenAt : BACKGROUND_PROBE_MS + 1;
        hiddenAt = null;
        if (awayMs > BACKGROUND_PROBE_MS) {
          session.verifyConnection();
        }
      }
    };
    const onOnline = (): void => {
      session.verifyConnection();
    };
    const onNativeResume = (): void => {
      session.verifyConnection();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onOnline);
    window.addEventListener('sovra:resume', onNativeResume);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('sovra:resume', onNativeResume);
    };
  }, [session]);

  useEffect(() => {
    if (state.phase === 'unpaired' && isHeySovraNativeAvailable()) {
      syncHeySovraNativeHosts([]);
    }
  }, [state.phase]);

  if (state.phase === 'loading') {
    return (
      <div className="splash-boot">
        <div className="splash-boot-halo">
          <SovraMark size={54} />
        </div>
        <Loading label="Sovra hazırlanıyor…" />
      </div>
    );
  }
  if (state.phase === 'unpaired') return <PairingScreen session={session} />;
  return <PairedWorkbench session={session} state={state} />;
}

/**
 * Masaüstünün `conversations.acp.sessions.list` canlı konusu `{ host, projectId }` anahtarı ister.
 * Her benzersiz host (yerel Mac + bağlı her SSH makinesi) için bir temsili proje üzerinden
 * abone olur ve tüm canlı ACP oturum özetlerini tek sözlükte birleştirir.
 */
function useAllHostSessions(
  api: RemoteApi,
  projects: readonly ProjectView[],
  connected: boolean
): Record<string, SessionSummaryView> {
  const [sessions, setSessions] = useState<Record<string, SessionSummaryView>>(EMPTY_SESSIONS);

  const hostKey = useMemo(() => {
    const seen = new Map<string, string>();
    for (const p of projects) {
      if (!seen.has(p.hostRef)) seen.set(p.hostRef, p.id);
    }
    return [...seen.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([host, projectId]) => `${host}\0${projectId}`)
      .join('\n');
  }, [projects]);

  useEffect(() => {
    if (!hostKey) {
      setSessions(EMPTY_SESSIONS);
      return;
    }
    // Kısa 5G/Wi-Fi geçiş kopmalarında mevcut canlı oturum halkalarını silip titretme;
    // bağlantı geri gelince sessizce güncellensin.
    if (!connected) return;

    const targets = hostKey.split('\n').map((entry) => {
      const [host, projectId] = entry.split('\0');
      return { host: host!, projectId: projectId! };
    });

    const byHost = new Map<string, Record<string, SessionSummaryView>>();
    const subs: LiveSubscription<unknown>[] = [];
    let active = true;

    const emitMerged = () => {
      if (!active) return;
      const merged: Record<string, SessionSummaryView> = {};
      for (const map of byHost.values()) {
        for (const [id, summary] of Object.entries(map)) {
          const prev = merged[id];
          if (!prev || summary.updatedAt >= prev.updatedAt) {
            merged[id] = summary;
          }
        }
      }
      setSessions(merged);
    };

    for (const target of targets) {
      const topic = topicOf(REMOTE_TOPICS.sessionsList, {
        host: target.host,
        projectId: target.projectId,
      });
      const sub = api.live<unknown>(topic, (raw) => {
        byHost.set(target.host, mapSessionSummaries(raw));
        emitMerged();
      });
      sub.ready.catch(() => {
        // SSH makinesi o an bağlı değilse sessizce atla; diğer host'lar çalışmaya devam eder.
      });
      subs.push(sub);
    }

    return () => {
      active = false;
      for (const sub of subs) sub.dispose();
    };
  }, [api, connected, hostKey]);

  return sessions;
}

function PairedWorkbench(props: {
  session: AppSession;
  state: Extract<ReturnType<AppSession['getState']>, { phase: 'paired' }>;
}) {
  const { session, state } = props;
  const { api, manager, record } = state;
  const status = useConnectionStatus(manager);
  const snoozes = useTaskSnoozes(api, status.kind === 'connected');
  const { route, push, replace, back, goBack, navigateTab } = useRouter(
    JSON.stringify([record.deviceId, record.hostId])
  );
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [hostSwitcherOpen, setHostSwitcherOpen] = useState(false);
  const [addingHost, setAddingHost] = useState(false);
  const [backExitPrompt, setBackExitPrompt] = useState(false);
  const lastRootBackAt = useRef(0);
  const childBackHandlerRef = useRef<(() => boolean) | null>(null);
  const registerChildBackHandler = useCallback((handler: (() => boolean) | null) => {
    childBackHandlerRef.current = handler;
  }, []);
  const [selectedAgentId, setSelectedAgentId] = useState<string>(() => {
    try {
      const stored = localStorage.getItem(MOBILE_LAST_AGENT_KEY);
      if (
        stored &&
        QUICK_CHAT_PROVIDERS.includes(stored as (typeof QUICK_CHAT_PROVIDERS)[number])
      ) {
        return stored;
      }
    } catch {
      // yoksay
    }
    return 'antigravity';
  });
  const handleSelectAgent = useCallback((providerId: string) => {
    setSelectedAgentId(providerId);
    try {
      localStorage.setItem(MOBILE_LAST_AGENT_KEY, providerId);
    } catch {
      // yoksay
    }
  }, []);
  const [createSheet, setCreateSheet] = useState<{
    open: boolean;
    mode: CreateMode;
    projectId?: string;
  }>({ open: false, mode: 'task' });

  // Yeni bilgisayar eklendiğinde ekleme ekranını otomatik kapat.
  const activeHostIdRef = useRef(record.hostId);
  useEffect(() => {
    if (record.hostId !== activeHostIdRef.current) {
      activeHostIdRef.current = record.hostId;
      setAddingHost(false);
      setHostSwitcherOpen(false);
    }
  }, [record.hostId]);

  const [newChat, setNewChat] = useState<{
    open: boolean;
    projectId: string | null;
    mode: 'single' | 'team';
  }>({
    open: false,
    projectId: null,
    mode: 'single',
  });
  const [newChatBusy, setNewChatBusy] = useState(false);
  const [newChatError, setNewChatError] = useState<string | null>(null);
  const [catalogAgents, setCatalogAgents] = useState<RemoteCatalogAgent[]>([
    ...DEFAULT_REMOTE_CATALOG,
  ]);
  const [remoteSkills, setRemoteSkills] = useState<RemoteSkillView[]>([]);

  // Android native geri tuşu/hareketi: önce açık katman/alt sayfa, sonra aktif ekran modalı, sonra önceki ekran
  useEffect(() => {
    let toastTimer: ReturnType<typeof setTimeout> | null = null;
    window.__orkestraHandleBack = () => {
      if (closeTopOverlay()) return 'handled';
      if (addingHost) {
        setAddingHost(false);
        return 'handled';
      }
      if (hostSwitcherOpen) {
        setHostSwitcherOpen(false);
        return 'handled';
      }
      if (notificationsOpen) {
        setNotificationsOpen(false);
        return 'handled';
      }
      if (createSheet.open) {
        setCreateSheet((prev) => ({ ...prev, open: false }));
        return 'handled';
      }
      if (childBackHandlerRef.current?.()) {
        return 'handled';
      }
      if (goBack()) {
        lastRootBackAt.current = 0;
        setBackExitPrompt(false);
        return 'handled';
      }
      const now = Date.now();
      if (now - lastRootBackAt.current <= ROOT_BACK_EXIT_WINDOW_MS) {
        lastRootBackAt.current = 0;
        setBackExitPrompt(false);
        return 'exit';
      }
      lastRootBackAt.current = now;
      setBackExitPrompt(true);
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => setBackExitPrompt(false), ROOT_BACK_EXIT_WINDOW_MS);
      return 'handled';
    };
    return () => {
      if (toastTimer) clearTimeout(toastTimer);
      delete window.__orkestraHandleBack;
    };
  }, [addingHost, hostSwitcherOpen, notificationsOpen, createSheet.open, goBack]);

  const [cachedWb, setCachedWb] = useState<CachedWorkbench | null>(() =>
    getCachedWorkbenchSync(record.hostId)
  );
  useEffect(() => {
    let active = true;
    const sync = getCachedWorkbenchSync(record.hostId);
    setCachedWb(sync);
    void loadCachedWorkbench(record.hostId).then((loaded) => {
      if (active && loaded) setCachedWb(loaded);
    });
    return () => {
      active = false;
    };
  }, [record.hostId]);

  const projects = useLive(api, REMOTE_TOPICS.projects, mapProjects);
  const projectList = projects.data ?? cachedWb?.projects ?? EMPTY_PROJECTS;
  const sessions = useAllHostSessions(api, projectList, status.kind === 'connected');
  const liveTasksById = useAllProjectTasks(api, projectList, status.kind === 'connected');
  const accounts = useLive(api, topicOf(REMOTE_TOPICS.authList, { host: LOCAL_HOST }), mapAccounts);
  const notificationsLive = useLive(api, REMOTE_TOPICS.notificationsList, mapNotifications);
  const notificationList = notificationsLive.data ?? EMPTY_NOTIFICATIONS;
  const unreadNotificationCount = useMemo(
    () => notificationList.reduce((sum, n) => sum + (n.readAt === null ? 1 : 0), 0),
    [notificationList]
  );
  const allConversations = useQuery<ConversationView[]>(
    manager,
    async () =>
      mapConversations(unwrapResult(await api.call('conversations.getConversations', undefined))),
    'all-conversations',
    8_000
  );
  const agentMeta = useQuery<Record<string, string>>(
    manager,
    async () => mapAgentNames(unwrapResult(await api.call('agents.listMetadata', undefined))),
    'agent-metadata',
    0
  );
  const handoffQuery = useQuery<{
    records: Record<string, HandoffRecordView>;
    superseded: Record<string, string>;
  }>(
    manager,
    async () => {
      const raw = unwrapResult(await api.call('conversations.handoff.listAll', undefined));
      return {
        records: mapHandoffList(raw),
        superseded: mapHandoffSuperseded(raw),
      };
    },
    'handoff-list',
    15_000
  );

  // Canlı oturum kümesi değiştiğinde (yeni iş başladığında/bittiğinde) sohbet listesini anında yenile
  const liveSessionSignal = useMemo(
    () =>
      Object.values(sessions)
        .map(
          (s) =>
            `${s.conversationId}:${s.lifecycle}:${s.isGenerating ? 1 : 0}:${s.pendingPermissionCount}`
        )
        .sort()
        .join('|'),
    [sessions]
  );
  const lastSignalRef = useRef('');
  useEffect(() => {
    if (!liveSessionSignal || liveSessionSignal === lastSignalRef.current) return;
    lastSignalRef.current = liveSessionSignal;
    allConversations.reload();
  }, [liveSessionSignal, allConversations]);

  // Canlı sohbet olayları: yeni sohbet veya otomatik başlık değişince anında yenile
  useEffect(() => {
    if (status.kind !== 'connected') return;
    const sub = api.live<unknown>(REMOTE_TOPICS.conversationEvents, (_val, meta) => {
      if (!meta.seed) {
        allConversations.reload();
      }
    });
    sub.ready.catch(() => {});
    return () => sub.dispose();
  }, [api, status.kind, allConversations]);

  // Arka plan ajan bildirimleri: tercih ya da eşleşmiş bilgisayar listesi değişince yerel servisi
  // yapılandır (kapalıyken servise sır gönderilmez ve servis kendi kopyasını siler).
  const agentNotifyPrefs = useSyncExternalStore(
    agentNotificationPrefs.subscribe,
    agentNotificationPrefs.get,
    agentNotificationPrefs.get
  );
  // Telefon kontrolü aynı yerel bağlantıyı kullanır: açıkken bildirimler kapalı olsa da bilgisayar
  // listesi servise verilir. Durum uygulama öne gelince tazelenir (bildirimdeki "Durdur").
  const phoneControlStatus = useSyncExternalStore(
    phoneControl.subscribe,
    phoneControl.get,
    phoneControl.get
  );
  useEffect(() => watchPhoneControl(), []);
  const agentNotifySyncRef = useRef<AgentNotificationSync | null>(null);
  useEffect(() => {
    if (!isAgentNotificationBridgeAvailable()) return;
    agentNotifySyncRef.current ??= new AgentNotificationSync((json) => {
      configureAgentNotifications(json);
    });
    agentNotifySyncRef.current.sync(agentNotifyPrefs, state.hosts, phoneControlStatus.enabled);
  }, [agentNotifyPrefs, state.hosts, phoneControlStatus.enabled]);
  const nativeAgentAlerts = agentNotifyPrefs.enabled && isAgentNotificationBridgeAvailable();

  // Bağlantı kurulduğunda Mac'teki sesli özet (Pocket TTS), ajan kataloğu ve becerileri eşitle.
  useEffect(() => {
    if (status.kind !== 'connected') return;
    void voiceSpeech.syncFromHost(api);
    let active = true;
    void api
      .call('agents.listRemoteCatalog', undefined)
      .then((raw) => {
        if (!active) return;
        const mapped = mapRemoteAgentCatalog(unwrapResult(raw));
        if (mapped.length > 0) setCatalogAgents(mapped);
      })
      .catch(() => {
        // Eski Mac'lerde varsayılan katalog kullanılır.
      });
    void api
      .call('skills.listRemoteInstalled', undefined)
      .then((raw) => {
        if (!active) return;
        setRemoteSkills(mapRemoteSkills(unwrapResult(raw)));
      })
      .catch(() => {
        // Eski Mac'lerde sessizce boş bırak.
      });
    return () => {
      active = false;
    };
  }, [api, record.hostId, status.kind]);

  // Ön planda açık sohbet: yerel servis o sohbetin uyarısını göstermez.
  useEffect(() => {
    setVisibleConversation(
      route.name === 'chat' ? { hostId: record.hostId, conversationId: route.conversationId } : null
    );
  }, [route, record.hostId]);

  // Ajan bildirimine dokunma: gerekirse o bilgisayara geç, sonra sohbeti aç.
  const [launchTarget, setLaunchTarget] = useState<AgentNotificationTarget | null>(null);
  useEffect(() => {
    const take = (): void => {
      const target = parseLaunchTarget(consumeLaunchTarget());
      if (target) setLaunchTarget(target);
    };
    take();
    window.addEventListener('sovra:open-conversation', take);
    return () => window.removeEventListener('sovra:open-conversation', take);
  }, []);
  useEffect(() => {
    if (!launchTarget) return;
    if (launchTarget.hostId !== record.hostId) {
      if (state.hosts.some((host) => host.hostId === launchTarget.hostId)) {
        void session.switchHost(launchTarget.hostId);
      } else {
        setLaunchTarget(null);
      }
      return;
    }
    const conversation = (allConversations.data ?? []).find(
      (item) => item.id === launchTarget.conversationId
    );
    if (!conversation) {
      // Liste yüklendi ve bağlantı kuruluysa ama sohbet yok (silinmiş/terminal oturumu): hedefi bırak.
      if (status.kind === 'connected' && allConversations.data && !allConversations.loading) {
        setLaunchTarget(null);
      }
      return;
    }
    setLaunchTarget(null);
    setNotificationsOpen(false);
    if (!conversation.chatCapable) return;
    push({
      name: 'chat',
      conversationId: conversation.id,
      title: conversation.title,
      providerId: conversation.providerId,
      projectId: conversation.projectId,
      projectName: projectList.find((p) => p.id === conversation.projectId)?.name,
      taskId: conversation.taskId,
    });
  }, [
    launchTarget,
    record.hostId,
    state.hosts,
    session,
    status.kind,
    allConversations.data,
    allConversations.loading,
    projectList,
    push,
  ]);

  // Yeni gelen bildirimlerde Android sistem bildirimi ve titreşim ver
  const seenNotifIdsRef = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (seenNotifIdsRef.current === null) {
      if (notificationList.length > 0 || !notificationsLive.loading) {
        seenNotifIdsRef.current = new Set(notificationList.map((n) => n.id));
      }
      return;
    }
    for (const item of notificationList) {
      if (seenNotifIdsRef.current.has(item.id)) continue;
      seenNotifIdsRef.current.add(item.id);
      if (item.readAt === null) {
        const urgent = /onay|izin|permission|hata|error/i.test(`${item.kind} ${item.title}`);
        triggerHaptic(urgent ? 'warning' : 'light');
        // Arka plan ajan bildirimleri açıksa ajan uyarılarını yerel servis (ayrı kanallar, sohbete
        // dokunarak geçiş) gösterir; burada ikinci kez gösterilmez.
        if (nativeAgentAlerts && item.kind.startsWith('agent-')) continue;
        showNativeNotification(item.title, item.body || `${record.hostName || 'Sovra'} bildirimi`, {
          urgent,
        });
      }
    }
  }, [notificationList, notificationsLive.loading, record.hostName, nativeAgentAlerts]);

  // Yapay zeka limitlerini tüm çekirdek sağlayıcılar + bağlı hesaplar için canlı sorgula
  const [usage, setUsage] = useState<Record<string, ProviderUsageView>>(
    () => cachedWb?.usage ?? {}
  );
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [usageTick, setUsageTick] = useState(0);

  const accountList = accounts.data ?? cachedWb?.accounts ?? EMPTY_ACCOUNTS;
  const usageProviderKey = useMemo(() => {
    const ids = new Set<string>(CORE_USAGE_PROVIDERS);
    for (const acc of accountList) {
      if (acc.auth === 'authenticated') ids.add(acc.providerId);
    }
    return [...ids].slice(0, 12).join(',');
  }, [accountList]);

  useEffect(() => {
    if (status.kind !== 'connected' || !usageProviderKey) return;
    let active = true;
    setUsageLoading(true);
    api
      .call('usageLimits.get', {
        host: LOCAL_HOST,
        providerIds: usageProviderKey.split(','),
        ...(usageTick > 0 ? { force: true } : {}),
      })
      .then(
        (data) => {
          if (!active) return;
          const mapped = Object.fromEntries(
            mapUsage(data).map((entry) => [entry.providerId, entry])
          );
          setUsage(mapped);
          saveCachedWorkbench(record.hostId, { usage: mapped });
          setUsageError(null);
        },
        (error: unknown) => {
          if (active) setUsageError(describeCallError(error));
        }
      )
      .finally(() => {
        if (active) setUsageLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, record.hostId, status.kind, usageProviderKey, usageTick]);

  const rawConversations = allConversations.data ?? cachedWb?.conversations ?? EMPTY_CONVERSATIONS;
  const conversations = useMemo(() => {
    const hasTasks = Object.keys(liveTasksById).length > 0;
    if (!hasTasks) return rawConversations;
    return rawConversations.map((conv) => {
      const task = conv.taskId ? liveTasksById[conv.taskId] : undefined;
      if (!task) return conv;
      const resolvedTitle = resolveConversationTitle(conv, task.name);
      if (resolvedTitle === conv.title && task.name === conv.taskName) return conv;
      return {
        ...conv,
        title: resolvedTitle,
        taskName: task.name,
      };
    });
  }, [rawConversations, liveTasksById]);
  const agentNames = agentMeta.data ?? cachedWb?.agentNames ?? EMPTY_NAMES;
  const handoffs = handoffQuery.data?.records ?? EMPTY_HANDOFFS;
  const superseded = handoffQuery.data?.superseded ?? EMPTY_SUPERSEDED;

  // Canlı verileri WhatsApp misali yerel önbelleğe sessizce yaz (sonraki açılış 0 ms!)
  useEffect(() => {
    if (projects.data) saveCachedWorkbench(record.hostId, { projects: projects.data });
  }, [record.hostId, projects.data]);
  useEffect(() => {
    if (allConversations.data) {
      saveCachedWorkbench(record.hostId, { conversations });
    }
  }, [record.hostId, allConversations.data, conversations]);
  useEffect(() => {
    if (agentMeta.data) saveCachedWorkbench(record.hostId, { agentNames: agentMeta.data });
  }, [record.hostId, agentMeta.data]);
  useEffect(() => {
    if (accounts.data) saveCachedWorkbench(record.hostId, { accounts: accounts.data });
  }, [record.hostId, accounts.data]);

  // Arka planda en son 5 sohbetin geçmişini sessizce ısıt (tıklayınca anında açılsın!)
  const prefetchedKeyRef = useRef('');
  useEffect(() => {
    if (status.kind !== 'connected' || !allConversations.data) return;
    const topIds = allConversations.data
      .filter((c) => c.chatCapable)
      .slice(0, 5)
      .map((c) => c.id);
    const sig = `${record.hostId}:${topIds.join(',')}`;
    if (!topIds.length || sig === prefetchedKeyRef.current) return;
    prefetchedKeyRef.current = sig;

    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        for (const id of topIds) {
          if (cancelled) break;
          try {
            const raw = unwrapResult(
              await api.call('conversations.acp.loadHistory', { conversationId: id, limit: 30 })
            );
            if (cancelled) break;
            const page = mapHistoryPage(raw);
            const store = new TranscriptStore();
            store.applyPage(page, true);
            const entries = store.entries();
            if (entries.length > 0) {
              saveCachedChat(record.hostId, id, { entries, hasOlder: store.hasOlder });
            }
          } catch {
            // Oturum henüz bağlı değilse sessizce geç; açılınca canlı yüklenir.
          }
        }
      })();
    }, 1200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, record.hostId, status.kind, allConversations.data]);

  const openNewChat = useCallback(
    (projectId?: string | null, mode: 'single' | 'team' = 'single') => {
      setNewChatError(null);
      setNewChat({ open: true, projectId: projectId ?? null, mode });
    },
    []
  );

  /** Projeler ekranlarının "yeni" düğmeleri: görev → yeni sohbet sayfası, proje → proje formu. */
  const openCreate = useCallback(
    (mode: CreateMode, projectId?: string) => {
      if (mode === 'task') {
        openNewChat(projectId ?? null);
        return;
      }
      setCreateSheet({ open: true, mode, projectId });
    },
    [openNewChat]
  );

  const quickCreateInFlight = useRef(false);
  /**
   * Yeni sohbet: proje (ya da serbest sohbet alanı) içinde görev açar; ilk mesaj varsa görevle
   * birlikte gönderilir. Mesaj boşsa aynı yer + ajandaki dokunulmamış "Yeni sohbet" yeniden kullanılır.
   */
  const startChat = useCallback(
    async (request: NewChatRequest): Promise<boolean> => {
      if (quickCreateInFlight.current) return false;
      quickCreateInFlight.current = true;
      setNewChatBusy(true);
      setNewChatError(null);
      const { providerId } = request;
      const prompt = request.prompt.trim();
      try {
        let target: { id: string; name?: string; repositoryWorkspaceId: string | null } | null =
          null;
        if (request.projectId) {
          const project = projectList.find((p) => p.id === request.projectId);
          if (!project) throw new RemoteCallError('Seçilen proje artık yok.', 'NOT_FOUND');
          target = {
            id: project.id,
            name: project.name,
            repositoryWorkspaceId: project.repositoryWorkspaceId,
          };
        } else {
          try {
            const ensured = unwrapResult(
              await api.call('projects.ensureFreeChatProject', undefined)
            ) as { id?: string; repositoryWorkspaceId?: string | null } | null;
            if (ensured?.id) {
              target = {
                id: ensured.id,
                repositoryWorkspaceId: ensured.repositoryWorkspaceId ?? null,
              };
            }
          } catch {
            // Eski masaüstü: listedeki serbest sohbet projesine düş.
            const existing = projectList.find((p) => p.id === FREE_CHAT_PROJECT_ID);
            if (existing) {
              target = { id: existing.id, repositoryWorkspaceId: existing.repositoryWorkspaceId };
            }
          }
          if (!target) {
            throw new RemoteCallError(
              'Bu bilgisayarda serbest sohbet alanı açılamadı; bir proje seç.',
              'NO_FREE_CHAT'
            );
          }
        }

        const projectName = target.name;
        const workspaceId = target.repositoryWorkspaceId ?? undefined;
        if (!prompt && !request.team) {
          const untouched = conversations.find(
            (c) =>
              c.projectId === target.id &&
              c.providerId === providerId &&
              c.chatCapable &&
              !c.hasSession &&
              /^yeni\s+sohbet(?:\s*\(\d+\))?$/i.test(c.title.trim())
          );
          if (untouched) {
            handleSelectAgent(providerId);
            push({
              name: 'chat',
              conversationId: untouched.id,
              title: untouched.title,
              providerId: untouched.providerId,
              projectId: target.id,
              projectName,
              taskId: untouched.taskId,
              taskName: untouched.title,
              workspaceId,
            });
            return true;
          }
        }

        const taskId = newMobileUuid();
        const conversationId = newMobileUuid();
        const title = prompt
          ? titleFromPrompt(prompt)
          : request.team
            ? request.team.blueprint.presetName
            : 'Yeni sohbet';
        unwrapResult(
          await api.call('tasks.createTask', {
            id: taskId,
            projectId: target.id,
            taskConfig: {
              version: '1',
              name: title,
              initialConversation: {
                id: conversationId,
                provider: providerId,
                title,
                type: 'acp',
                // Ajan Takımı modunda ilk istemi orkestra kaydından SONRA gönder ki şef bağlamı eklensin.
                ...(!request.team && prompt ? { initialPrompt: prompt } : {}),
              },
            },
            workspaceConfig: {
              version: '2',
              git: { kind: 'none' },
              workspace: target.repositoryWorkspaceId
                ? { kind: 'repository-instance', workspaceId: target.repositoryWorkspaceId }
                : { kind: 'new-worktree' },
            },
          })
        );
        if (request.team) {
          const settings = buildOrchestraSettings(request.team.blueprint, catalogAgents, {
            maxParallel: request.team.maxParallel,
            isolateWorktrees: request.team.isolateWorktrees,
            autoApproveWorkers: request.team.autoApproveWorkers,
          });
          try {
            unwrapResult(
              await api.call('conversations.orchestra.register', {
                conversationId,
                projectId: target.id,
                taskId,
                settings,
              })
            );
          } catch (regErr) {
            if (isUnsupportedProcedureError(regErr)) {
              throw new RemoteCallError(MAC_UPDATE_REQUIRED_NOTE, 'NOT_ALLOWED');
            }
            throw regErr;
          }
          if (prompt) {
            try {
              unwrapResult(await api.call('conversations.acp.attach', { conversationId }));
              unwrapResult(
                await api.call('conversations.acp.sendPrompt', {
                  conversationId,
                  promptId: newMobileUuid(),
                  prompt: { text: prompt, mobileDelivery: true },
                  placement: 'auto',
                })
              );
            } catch {
              // Sohbet açılınca kullanıcı yeniden gönderebilir.
            }
          }
        }
        handleSelectAgent(providerId);
        allConversations.reload();
        push({
          name: 'chat',
          conversationId,
          title,
          providerId,
          projectId: target.id,
          projectName,
          taskId,
          taskName: title,
          workspaceId,
        });
        return true;
      } catch (error) {
        setNewChatError(describeCallError(error));
        return false;
      } finally {
        quickCreateInFlight.current = false;
        setNewChatBusy(false);
      }
    },
    [api, projectList, conversations, catalogAgents, handleSelectAgent, allConversations, push]
  );

  const activeChatRoute = useMemo(() => {
    if (route.name !== 'chat') return null;
    const conv = conversations.find((c) => c.id === route.conversationId);
    const projectId = route.projectId ?? conv?.projectId;
    const taskId = route.taskId ?? conv?.taskId;
    const task = taskId ? liveTasksById[taskId] : undefined;
    const project = projectId ? projectList.find((p) => p.id === projectId) : undefined;
    const projectName = route.projectName ?? project?.name;
    const workspaceId =
      task?.workspaceId ?? route.workspaceId ?? project?.repositoryWorkspaceId ?? undefined;
    const liveTitle = conv
      ? resolveConversationTitle(conv, task?.name)
      : task?.name?.trim() || route.title;
    const taskName = task?.name ?? conv?.taskName ?? route.taskName;
    return {
      ...route,
      title: liveTitle,
      projectId,
      projectName,
      taskId,
      taskName,
      workspaceId,
    };
  }, [route, conversations, liveTasksById, projectList]);

  const activeConversationId = activeChatRoute?.conversationId;
  useEffect(() => {
    if (status.kind !== 'connected') return;
    const activeIds = new Set<string>();
    const disposers = new Map<string, () => void>();
    const disposeAll = () => {
      for (const dispose of disposers.values()) dispose();
      disposers.clear();
      activeIds.clear();
    };
    const reconcile = () => {
      if (document.visibilityState === 'hidden') {
        disposeAll();
        return;
      }
      for (const id of pendingChats(record.deviceId, record.hostId)) {
        if (id === activeConversationId || activeIds.has(id)) continue;
        activeIds.add(id);
        const handle = openConversation(api, id, {
          hostId: record.hostId,
          deviceId: record.deviceId,
          background: true,
        });
        let cleaned = false;
        let unsubscribe: (() => void) | null = null;
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          activeIds.delete(id);
          disposers.delete(id);
          unsubscribe?.();
          handle.dispose();
        };
        disposers.set(id, cleanup);
        const checkDone = () => {
          if (
            handle
              .getState()
              .pending.every(({ state }) => state !== 'waiting' && state !== 'sending')
          ) {
            cleanup();
          }
        };
        unsubscribe = handle.subscribe(checkDone);
        checkDone();
      }
    };
    reconcile();
    document.addEventListener('visibilitychange', reconcile);
    return () => {
      document.removeEventListener('visibilitychange', reconcile);
      disposeAll();
    };
  }, [api, record.deviceId, record.hostId, status.kind, activeConversationId]);

  const activeHostName = (record.hostName || 'Bilgisayar').replace(/\.local$/i, '');

  const pendingPermissionItems = useMemo(() => {
    const active = buildActiveWorkList(conversations, sessions);
    return active.filter(
      (item) =>
        item.awaitingInput &&
        item.chatCapable &&
        !(item.projectId && item.taskId && getSnooze(snoozes.items, item.projectId, item.taskId)) &&
        (route.name !== 'chat' || route.conversationId !== item.conversationId)
    );
  }, [conversations, sessions, route, snoozes.items]);

  const lowQuotaAlert = useMemo(() => {
    return CORE_USAGE_PROVIDERS.some((id) => {
      const rem = primaryRemainingPercent(usage[id]);
      return rem !== null && rem <= 15;
    });
  }, [usage]);

  const handleOpenNotification = useCallback(
    (item: NotificationView) => {
      if (item.readAt === null) {
        void api
          .call('notifications.feed.markRead', { ids: [item.id], at: Date.now() })
          .catch(() => {});
      }
      setNotificationsOpen(false);
      const target = item.target;
      if (target.kind !== 'task') return;
      const project = projectList.find((p) => p.id === target.projectId);
      if (target.conversationId) {
        const conv = conversations.find((c) => c.id === target.conversationId);
        if (conv && conv.chatCapable) {
          push({
            name: 'chat',
            conversationId: conv.id,
            title: conv.title,
            providerId: conv.providerId,
            projectId: conv.projectId,
            projectName: project?.name,
            taskId: conv.taskId,
          });
          return;
        }
      }
      const taskConvs = conversations.filter((c) => c.taskId === target.taskId && c.chatCapable);
      if (taskConvs.length > 0) {
        const preferred = taskConvs[0]!;
        push({
          name: 'chat',
          conversationId: preferred.id,
          title: preferred.title,
          providerId: preferred.providerId,
          projectId: preferred.projectId,
          projectName: project?.name,
          taskId: preferred.taskId,
        });
      } else if (project) {
        push({
          name: 'tasks',
          projectId: project.id,
          projectName: project.name,
        });
      }
    },
    [api, projectList, conversations, push]
  );

  const handleMarkAllNotificationsRead = useCallback(() => {
    void api.call('notifications.feed.markAllRead', { at: Date.now() }).catch(() => {});
  }, [api]);

  const handleDismissNotification = useCallback(
    (id: string) => {
      void api.call('notifications.feed.dismiss', { ids: [id] }).catch(() => {});
    },
    [api]
  );

  const siblingConversations = useMemo(() => {
    if (!activeChatRoute?.taskId) return [];
    return conversations.filter(
      (c) =>
        c.taskId === activeChatRoute.taskId &&
        (c.id === activeChatRoute.conversationId || !superseded[c.id])
    );
  }, [activeChatRoute, conversations, superseded]);

  const refreshHandoffsAndConversations = useCallback(() => {
    handoffQuery.reload();
    allConversations.reload();
  }, [handoffQuery, allConversations]);

  const activeWorkingCount = useMemo(
    () =>
      buildActiveWorkList(conversations, sessions).filter(
        (item) => item.working && item.chatCapable
      ).length,
    [conversations, sessions]
  );

  const handleOpenHeySovraConversation = useCallback(
    (conversationId: string, projectId?: string, hostId?: string) => {
      if (!conversationId) return;
      if (
        hostId &&
        hostId !== record.hostId &&
        state.hosts.some((host) => host.hostId === hostId)
      ) {
        setLaunchTarget({ hostId, conversationId });
        return;
      }
      allConversations.reload();
      const conv = conversations.find((c) => c.id === conversationId);
      const resolvedProjectId = projectId ?? conv?.projectId;
      const project = resolvedProjectId
        ? projectList.find((p) => p.id === resolvedProjectId)
        : undefined;
      push({
        name: 'chat',
        conversationId,
        title: conv?.title ?? 'Hey Sovra görevi',
        providerId: conv?.providerId ?? selectedAgentId,
        projectId: resolvedProjectId,
        projectName: project?.name,
        taskId: conv?.taskId,
        workspaceId: project?.repositoryWorkspaceId ?? undefined,
      });
    },
    [
      allConversations,
      conversations,
      projectList,
      push,
      record.hostId,
      selectedAgentId,
      state.hosts,
    ]
  );

  const handleOpenTaskFromPano = useCallback(
    (projectId: string, taskId: string) => {
      allConversations.reload();
      const project = projectList.find((p) => p.id === projectId);
      const task = liveTasksById[taskId];
      const existing = conversations.find((c) => c.taskId === taskId && c.chatCapable);
      if (existing) {
        push({
          name: 'chat',
          conversationId: existing.id,
          title: resolveConversationTitle(existing, task?.name),
          providerId: existing.providerId,
          projectId,
          projectName: project?.name,
          taskId,
          taskName: task?.name ?? existing.taskName,
          workspaceId: task?.workspaceId ?? project?.repositoryWorkspaceId ?? undefined,
        });
        return;
      }
      if (taskId) {
        push({
          name: 'conversations',
          projectId,
          projectName: project?.name,
          taskId,
          taskName: task?.name ?? 'Görev',
        });
        return;
      }
      if (project) {
        push({
          name: 'tasks',
          projectId: project.id,
          projectName: project.name,
        });
      }
    },
    [allConversations, conversations, liveTasksById, projectList, push]
  );

  const activeTab: TabId | null =
    route.name === 'home'
      ? 'home'
      : route.name === 'pano'
        ? 'pano'
        : route.name === 'projects' || route.name === 'tasks' || route.name === 'conversations'
          ? 'projects'
          : route.name === 'accounts'
            ? 'accounts'
            : route.name === 'settings'
              ? 'settings'
              : null;

  const firstPermItem = pendingPermissionItems[0];

  return (
    <div className="app">
      <ConnectionBanner status={status} session={session} />
      {firstPermItem && route.name !== 'home' ? (
        <GlobalPermissionBanner
          count={pendingPermissionItems.length}
          title={firstPermItem.title}
          onOpen={() => {
            triggerHaptic('medium');
            const proj = firstPermItem.projectId
              ? projectList.find((p) => p.id === firstPermItem.projectId)
              : undefined;
            push({
              name: 'chat',
              conversationId: firstPermItem.conversationId,
              title: firstPermItem.title,
              providerId: firstPermItem.providerId,
              projectId: firstPermItem.projectId,
              projectName: proj?.name,
              taskId: firstPermItem.taskId,
              workspaceId: proj?.repositoryWorkspaceId ?? undefined,
            });
          }}
        />
      ) : null}
      <div className="content">
        {route.name === 'home' ? (
          <HomeScreen
            api={api}
            projects={projectList}
            projectsLoading={projects.loading && projectList.length === 0}
            projectsError={projects.error}
            conversations={conversations}
            conversationsLoading={allConversations.loading && conversations.length === 0}
            sessions={sessions}
            snoozes={snoozes.items}
            snoozeError={snoozes.error}
            onUpdateSnooze={snoozes.update}
            agentNames={agentNames}
            hostName={activeHostName}
            status={status}
            unreadNotificationCount={unreadNotificationCount}
            selectedAgentId={selectedAgentId}
            onOpenHostSwitcher={() => setHostSwitcherOpen(true)}
            onOpenNotifications={() => setNotificationsOpen(true)}
            onOpenNewChat={() => openNewChat(null, 'single')}
            onOpenNewTeam={() => openNewChat(null, 'team')}
            onOpenConversation={(target) =>
              push({
                name: 'chat',
                conversationId: target.conversation.id,
                title: target.conversation.title,
                providerId: target.conversation.providerId,
                projectId: target.projectId,
                projectName: target.projectName ?? undefined,
                taskId: target.taskId,
                taskName: target.taskName,
                workspaceId: target.workspaceId ?? undefined,
              })
            }
            onOpenProject={(projectId, projectName) =>
              push({ name: 'tasks', projectId, projectName })
            }
          />
        ) : null}

        {route.name === 'pano' ? (
          <PanoScreen
            api={api}
            connected={status.kind === 'connected'}
            hostName={activeHostName}
            projects={projectList}
            conversations={conversations}
            sessions={sessions}
            snoozes={snoozes.items}
            agentNames={agentNames}
            onOpenConversation={(target) =>
              push({
                name: 'chat',
                conversationId: target.conversation.id,
                title: target.conversation.title,
                providerId: target.conversation.providerId,
                projectId: target.projectId,
                projectName: target.projectName ?? undefined,
                taskId: target.taskId,
                taskName: target.taskName,
                workspaceId: target.workspaceId ?? undefined,
              })
            }
            onOpenTask={handleOpenTaskFromPano}
          />
        ) : null}

        {route.name === 'projects' ? (
          <ProjectsScreen
            api={api}
            projects={projectList}
            loading={projects.loading}
            error={projects.error}
            conversations={conversations}
            sessions={sessions}
            onOpenCreate={openCreate}
            onQuickStartChat={(projectId) => openNewChat(projectId)}
            push={push}
          />
        ) : null}

        {route.name === 'tasks' ? (
          <TasksScreen
            api={api}
            projectId={route.projectId}
            projectName={route.projectName}
            projectPath={projectList.find((p) => p.id === route.projectId)?.path}
            conversations={conversations}
            snoozes={snoozes.items}
            snoozeError={snoozes.error}
            onUpdateSnooze={snoozes.update}
            sessions={sessions}
            onOpenCreate={openCreate}
            onQuickStartChat={(projectId) => openNewChat(projectId)}
            push={push}
            back={back}
          />
        ) : null}

        {route.name === 'conversations' ? (
          <ConversationsScreen
            api={api}
            manager={manager}
            projectId={route.projectId}
            projectName={route.projectName}
            taskId={route.taskId}
            taskName={route.taskName}
            sessions={sessions}
            agentNames={agentNames}
            push={push}
            back={back}
          />
        ) : null}

        {activeChatRoute ? (
          <ChatScreen
            key={JSON.stringify([record.deviceId, record.hostId, activeChatRoute.conversationId])}
            api={api}
            hostId={record.hostId}
            deviceId={record.deviceId}
            conversationId={activeChatRoute.conversationId}
            title={activeChatRoute.title}
            providerId={activeChatRoute.providerId}
            projectId={activeChatRoute.projectId}
            projectName={activeChatRoute.projectName}
            taskId={activeChatRoute.taskId}
            taskName={activeChatRoute.taskName}
            workspaceId={activeChatRoute.workspaceId}
            siblingConversations={siblingConversations}
            allConversations={conversations}
            projects={projectList}
            allProjects={projectList}
            hostAddresses={record.addresses}
            sessions={sessions}
            catalogAgents={catalogAgents}
            remoteSkills={remoteSkills}
            agentNames={agentNames}
            accounts={accountList}
            providerUsage={usage}
            usageLoading={usageLoading}
            hostName={activeHostName}
            handoffs={handoffs}
            handoffRecord={handoffs[activeChatRoute.conversationId]}
            onRefreshHandoffs={refreshHandoffsAndConversations}
            onConversationsChanged={() => allConversations.reload()}
            onRefreshUsage={() => setUsageTick((v) => v + 1)}
            onRegisterBackHandler={registerChildBackHandler}
            onOpenVoiceSettings={() => push({ name: 'settings', section: 'voice' })}
            onSwitchConversation={replace}
            onNavigateConversation={push}
            back={back}
          />
        ) : null}

        {route.name === 'accounts' ? (
          <AccountsScreen
            api={api}
            connected={status.kind === 'connected'}
            accounts={accountList}
            accountsLoading={accounts.loading}
            accountsError={accounts.error}
            usage={usage}
            usageLoading={usageLoading}
            usageError={usageError}
            agentNames={agentNames}
            hostName={activeHostName}
            onRefreshUsage={() => setUsageTick((v) => v + 1)}
          />
        ) : null}

        {route.name === 'settings' ? (
          <SettingsScreen
            session={session}
            api={api}
            record={record}
            hosts={state.hosts}
            manager={manager}
            focusSection={route.section}
            onAddHost={() => setAddingHost(true)}
          />
        ) : null}
      </div>

      {addingHost ? (
        <div className="add-host-overlay">
          <PairingScreen
            session={session}
            onCancel={() => setAddingHost(false)}
            onPaired={() => setAddingHost(false)}
          />
        </div>
      ) : null}

      {backExitPrompt ? (
        <div className="back-exit-toast" role="status" aria-live="polite">
          Çıkmak için tekrar geri basın
        </div>
      ) : null}

      {activeTab ? (
        <TabBar
          active={activeTab}
          onSelect={(id) => {
            if (id === activeTab && id !== 'projects') return;
            navigateTab({ name: id });
          }}
          items={[
            {
              id: 'home',
              label: 'Sohbetler',
              icon: <MessageSquareIcon size={22} />,
              dot: activeTab !== 'home' && pendingPermissionItems.length > 0 ? 'warn' : null,
            },
            {
              id: 'pano',
              label: 'Pano',
              icon: <LayoutGridIcon size={22} />,
              dot: pendingPermissionItems.length > 0 || activeWorkingCount > 0 ? 'warn' : null,
            },
            { id: 'projects', label: 'Projeler', icon: <FolderIcon size={22} /> },
            {
              id: 'accounts',
              label: 'Limitler',
              icon: <GaugeIcon size={22} />,
              dot: lowQuotaAlert ? 'danger' : null,
            },
            { id: 'settings', label: 'Ayarlar', icon: <SettingsIcon size={22} /> },
          ]}
        />
      ) : null}

      <CreateModal
        open={createSheet.open}
        initialMode={createSheet.mode}
        initialProjectId={createSheet.projectId}
        projects={projectList}
        usage={usage}
        agentNames={agentNames}
        api={api}
        onClose={() => setCreateSheet((prev) => ({ ...prev, open: false }))}
        onCreated={(nextRoute) => {
          setCreateSheet((prev) => ({ ...prev, open: false }));
          allConversations.reload();
          push(nextRoute);
        }}
      />

      <NewChatSheet
        open={newChat.open}
        api={api}
        providers={QUICK_CHAT_PROVIDERS}
        selectedProviderId={selectedAgentId}
        projects={projectList}
        conversations={conversations}
        usage={usage}
        agentNames={agentNames}
        catalogAgents={catalogAgents}
        initialProjectId={newChat.projectId}
        initialMode={newChat.mode}
        busy={newChatBusy}
        error={newChatError}
        onClose={() => setNewChat((prev) => ({ ...prev, open: false }))}
        onSubmit={(request) => {
          void startChat(request).then((started) => {
            if (started) setNewChat((prev) => ({ ...prev, open: false }));
          });
        }}
      />

      <NotificationsSheet
        open={notificationsOpen}
        hostName={activeHostName}
        notifications={notificationList}
        onOpenNotification={handleOpenNotification}
        onMarkAllRead={handleMarkAllNotificationsRead}
        onDismiss={handleDismissNotification}
        onClose={() => setNotificationsOpen(false)}
      />

      <QuickHostSheet
        open={hostSwitcherOpen}
        session={session}
        activeRecord={record}
        hosts={state.hosts}
        status={status}
        onAddHost={() => setAddingHost(true)}
        onClose={() => setHostSwitcherOpen(false)}
      />

      <HeySovraAssistant
        connection={manager.connection}
        hosts={state.hosts}
        activeHostId={record.hostId}
        activeHostName={activeHostName}
        connected={status.kind === 'connected'}
        inChat={route.name === 'chat'}
        onOpenConversation={handleOpenHeySovraConversation}
      />
    </div>
  );
}
