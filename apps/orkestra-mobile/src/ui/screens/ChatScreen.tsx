import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  buildOrchestraSettings,
  isWorkerActive,
  mapOrchestraSession,
  stageLabel,
  verifierStatusLabel,
  type OrchestraSessionView,
  type RemoteCatalogAgent,
} from '@/core/agent-team';
import {
  artifactKind,
  extractArtifactsFromText,
  extractInlineMarkdownArtifacts,
  uniqueArtifacts,
  type MediaArtifact,
} from '@/core/artifacts';
import {
  MAX_PROMPT_CHARS,
  openConversation,
  workingPlacement,
  type ConversationHandle,
  type PromptPlacement,
} from '@/core/conversation-session';
import { conversationStatus, inboxStatusLabel, isAttentionStatus } from '@/core/inbox';
import { getCachedChatSync, saveCachedChat } from '@/core/local-cache';
import { MobileColabQwenBar } from './ColabQwenBar';
import {
  buildMobileHandoffContext,
  describeHandoffLineage,
  formatTranscriptMarkdown,
  mapConversationLoops,
  mapConversationUsageStats,
  mapConversations,
  mapSessionAgents,
  mapSessionConfig,
  mapSessionPlan,
  mapSessionUsage,
  mapTasks,
  mapTaskStats,
  queueReasonText,
  type AccountView,
  type AgentActivityView,
  type ArtifactView,
  type ConversationUsageStatsView,
  type ConversationView,
  type HandoffRecordView,
  type PermissionView,
  type PlanEntryView,
  type ProjectView,
  type ProviderUsageView,
  type RemoteSkillView,
  type SessionConfigView,
  type SessionSummaryView,
  type SessionUsageView,
  type SubagentView,
  type TaskStatView,
  type TaskView,
  type ToolDiffPreview,
  type TranscriptEntry,
} from '@/core/mappers';
import {
  MAX_MOBILE_FILES,
  MAX_MOBILE_IMAGES,
  MOBILE_FILE_MIME_TYPES,
  formatMobileFileSize,
  readMobileFile,
  readMobileImage,
  readOutbox,
  updateOutbox,
  type ComposerDraft,
} from '@/core/mobile-outbox';
import {
  listDraftStashes,
  removeDraftStash,
  saveDraftStash,
  type DraftStashItem,
} from '@/core/mobile-preferences';
import {
  hasNativeSpeechRecognition,
  onNativeDictationEvent,
  startNativeDictation,
  stopNativeDictation,
  syncNativeWidgetSnapshot,
  triggerHaptic,
} from '@/core/native-bridge';
import { foldMobileEntries, formatCompactElapsed } from '@/core/turn-fold';
import {
  AUTO_SPEAK_SETTLE_DELAY_MS,
  formatPlaybackRate,
  latestSpeakableAssistantText,
  voiceSpeech,
} from '@/core/voice-speech';
import {
  MAC_UPDATE_REQUIRED_NOTE,
  REMOTE_TOPICS,
  describeCallError,
  isFreeChatProjectId,
  isUnsupportedProcedureError,
  topicOf,
  unwrapResult,
  type RemoteApi,
} from '@/core/wire-client';
import { AgentTeamSheet, type AgentTeamDraftState } from '../AgentTeamSheet';
import { AtlasSheet } from '../AtlasSheet';
import {
  extractActiveTurnStartedAt,
  extractMobilePromptSuggestionContext,
  isElicitationAnswerEntry,
  positionActivePlanRows,
  shouldShowMobileWorkingIndicator,
  stopReasonBannerText,
} from '../chat-helpers';
import { ChatWidgetCard, extractMobileWidgetFromTool, type MobileChatWidget } from '../ChatWidgetCard';
import { CheckpointsSheet } from '../CheckpointsSheet';
import { CodeReviewSheet } from '../CodeReviewSheet';
import { ErrorNote, Loading, formatTokens, providerDisplayName } from '../components';
import { ElicitationCard } from '../ElicitationCard';
import { useLive } from '../hooks';
import {
  AgentTeamIcon,
  AlertCircleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  BookOpenIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  ClockIcon,
  CopyIcon,
  EyeOffIcon,
  FileCodeIcon,
  FolderIcon,
  GaugeIcon,
  GitBranchIcon,
  GlobeIcon,
  HeadphonesIcon,
  HistoryIcon,
  ListChecksIcon,
  MessageSquareIcon,
  MicIcon,
  PaperclipIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  RepeatIcon,
  RotateCcwIcon,
  SearchIcon,
  ServerIcon,
  SettingsIcon,
  ShareIcon,
  ShieldAlertIcon,
  SparklesIcon,
  SquareStopIcon,
  TerminalIcon,
  TrashIcon,
  VolumeIcon,
  WrenchIcon,
  XIcon,
} from '../icons';
import { IssuesSheet } from '../IssuesSheet';
import { Button, Chip, IconButton, Option, Row, Section, Sheet, StatusDot, TopBar } from '../kit';
import { LoopsSheet } from '../LoopsSheet';
import { MarkdownView } from '../MarkdownView';
import { MediaArtifactStrip } from '../MediaPreview';
import { MobileDiffSheet } from '../MobileDiffSheet';
import { ModelPickerSheet, type ConfigOptionKey } from '../ModelPickerSheet';
import {
  PromptLibrarySheet,
  fetchPromptLibrary,
  type MobilePromptTemplate,
} from '../PromptLibrarySheet';
import {
  CORE_USAGE_PROVIDERS,
  ProviderAvatar,
  QuotaRing,
  formatResetCountdown,
  primaryRemainingPercent,
  quotaTone,
} from '../ProviderBrand';
import type { Route } from '../router';
import {
  ArtifactSharesSheet,
  PreviewServersSheet,
  type QuickShareArtifact,
} from '../SystemExtrasSheets';

type ActiveModal =
  | 'options'
  | 'switcher'
  | 'team'
  | 'checkpoints'
  | 'loops'
  | 'attach'
  | 'prompt-library'
  | 'link-chat'
  | 'issues'
  | 'draft-stash'
  | 'side-chat'
  | 'subagents'
  | 'media'
  | 'config'
  | 'handoff'
  | 'quota'
  | 'diff'
  | 'add-tab'
  | 'code-review'
  | 'atlas'
  | 'preview-servers'
  | 'artifact-shares'
  | 'move-project'
  | null;

type LinkedChatContext = {
  id: string;
  title: string;
  providerId: string;
};

type LinkedIssueContext = {
  key: string;
  title: string;
  provider: string;
  contextText: string;
};

const FILE_INPUT_ACCEPT = [
  ...MOBILE_FILE_MIME_TYPES,
  '.pdf',
  '.txt',
  '.md',
  '.csv',
  '.json',
  '.html',
  '.xml',
  '.js',
  '.jsx',
  '.ts',
  '.tsx',
  '.css',
  '.mp3',
  '.wav',
  '.m4a',
  '.ogg',
  '.webm',
].join(',');

function formatUsdCost(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '$0.00';
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(2)}`;
}

function slugifyTemplateCmd(title: string): string {
  const slug = title
    .toLocaleLowerCase('tr')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ı/g, 'i')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  return `/${slug || 'sablon'}`;
}

function collectWidgetsFromEntry(entry: TranscriptEntry): MobileChatWidget[] {
  if (entry.kind !== 'tool') return [];
  const direct = extractMobileWidgetFromTool(entry);
  if (direct) return [direct];
  const nested: MobileChatWidget[] = [];
  for (const child of entry.children) {
    nested.push(...collectWidgetsFromEntry(child));
  }
  return nested;
}

type SlashCommandItem = {
  cmd: string;
  label: string;
  text: string;
  action?: 'speak' | 'zen' | 'team' | 'loops' | 'checkpoints';
};

const SLASH_COMMANDS: readonly SlashCommandItem[] = [
  {
    cmd: '/takim',
    label: 'Ajan Takımı panelini aç',
    text: '/takim',
    action: 'team',
  },
  {
    cmd: '/dongu',
    label: 'Otomatik döngüleri aç',
    text: '/dongu',
    action: 'loops',
  },
  {
    cmd: '/gerisar',
    label: 'Zaman yolculuğu (geri sarma) aç',
    text: '/gerisar',
    action: 'checkpoints',
  },
  {
    cmd: '/dinle',
    label: 'Son asistan özetini sesli dinle',
    text: '/dinle',
    action: 'speak',
  },
  {
    cmd: '/zen',
    label: 'Odak kipini aç/kapat (araçları gizle)',
    text: '/zen',
    action: 'zen',
  },
  {
    cmd: '/plan',
    label: 'Önce adım adım plan çıkar',
    text: 'Önce uygulama adımlarını kısa ve net bir plan olarak çıkar, sonra başla: ',
  },
  {
    cmd: '/ozet',
    label: 'Mevcut durumu özetle',
    text: 'Şu ana kadar yapılanları ve kalan adımları maddeler halinde kısaca özetle.',
  },
  {
    cmd: '/diff',
    label: 'Son değişiklikleri incele',
    text: 'Çalışma alanındaki son kod değişikliklerini incele, olası hata veya eksikleri belirt.',
  },
  {
    cmd: '/test',
    label: 'Test ve tip denetimi çalıştır',
    text: 'İlgili testleri ve tip/lint kontrollerini çalıştır, sonucu raporla.',
  },
  {
    cmd: '/hata',
    label: 'Kök nedeni bul ve düzelt',
    text: 'Bu hatanın kök nedenini bul, en temiz düzeltmeyi uygula ve doğrula: ',
  },
  {
    cmd: '/devam',
    label: 'Kaldığın yerden devam et',
    text: 'Kaldığın yerden devam et ve işi tamamla.',
  },
];

const EMPTY_STARTERS: readonly { label: string; prompt: string }[] = [
  { label: 'Kod tabanını incele', prompt: 'Bu projenin yapısını ve aktif durumunu kısaca özetle.' },
  {
    label: 'Değişiklikleri gözden geçir',
    prompt: 'Çalışma alanındaki son değişiklikleri kontrol et ve özetle.',
  },
  {
    label: 'Testleri çalıştır',
    prompt: 'Projedeki test ve tip kontrollerini çalıştırıp sonucu bildir.',
  },
  { label: 'Hata ayıkla', prompt: 'Son karşılaşılan hatayı inceleyip kök nedenini bulalım: ' },
];

type SpeechRecResult = ArrayLike<{ transcript: string }> & { isFinal?: boolean };

type SpeechRecInstance = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((event: { resultIndex?: number; results: ArrayLike<SpeechRecResult> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
};

function getSpeechRecognitionCtor(): (new () => SpeechRecInstance) | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecInstance;
    webkitSpeechRecognition?: new () => SpeechRecInstance;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function formatMessageTime(epochMs?: number): string | null {
  if (!epochMs || !Number.isFinite(epochMs)) return null;
  try {
    return new Date(epochMs).toLocaleTimeString('tr-TR', {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return null;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTINUE_HANDOFF_PROMPT =
  'Önceki sohbette yarım kalan işe kaldığın yerden devam et; önce durumu kısaca özetle.';

function newUuid(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  const bytes = c.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function formatEffortLabel(effort: string | null): string | null {
  if (!effort) return null;
  switch (effort.trim().toLowerCase()) {
    case 'low':
      return 'Düşük';
    case 'medium':
      return 'Orta';
    case 'high':
      return 'Yüksek';
    case 'xhigh':
      return 'Çok yüksek';
    case 'max':
    case 'ultra':
      return 'En yüksek';
    case 'persistent':
      return 'Sürekli';
    default:
      return effort;
  }
}

function formatElapsed(startedAt: number, completedAt: number | null, now: number): string {
  if (!startedAt) return '0s';
  const end = completedAt ?? now;
  const totalSec = Math.max(0, Math.floor((end - startedAt) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `${mins}:${String(secs).padStart(2, '0')}` : `${secs}s`;
}

function defaultHandoffTitle(sourceTitle: string, mode: 'handoff' | 'fork'): string {
  const suffix = mode === 'fork' ? ' (çatal)' : ' (devir)';
  const base = sourceTitle.trim() || 'Sohbet';
  return base.slice(0, Math.max(0, 200 - suffix.length)) + suffix;
}

function toStrictPutRecord(record: HandoffRecordView, contextDelivered: boolean) {
  return {
    version: 1 as const,
    mode: record.mode,
    sourceConversationId: record.sourceConversationId,
    sourceTitle: record.sourceTitle.slice(0, 300) || 'Sohbet',
    ...(record.sourceItemId ? { sourceItemId: record.sourceItemId } : {}),
    context: record.context.slice(0, 50_000),
    contextDelivered,
    createdAt: record.createdAt,
    ...(record.targetEffort ? { targetEffort: record.targetEffort } : {}),
    ...(record.chain.length > 0 ? { chain: record.chain.slice(0, 32) } : {}),
  };
}

function MediaIcon(props: { size?: number }) {
  const s = props.size ?? 16;
  return (
    <svg
      width={s}
      height={s}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <circle cx="9" cy="10" r="1.5" />
      <path d="m21 15-4.5-4.5a1.5 1.5 0 0 0-2.1 0L6 19" />
    </svg>
  );
}

function LayersIcon(props: { size?: number }) {
  const size = props.size ?? 14;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z" />
      <path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65" />
      <path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65" />
    </svg>
  );
}

function SlidersIcon(props: { size?: number }) {
  const size = props.size ?? 13;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <line x1="21" x2="14" y1="4" y2="4" />
      <line x1="10" x2="3" y1="4" y2="4" />
      <line x1="21" x2="12" y1="12" y2="12" />
      <line x1="8" x2="3" y1="12" y2="12" />
      <line x1="21" x2="16" y1="20" y2="20" />
      <line x1="12" x2="3" y1="20" y2="20" />
      <line x1="14" x2="14" y1="2" y2="6" />
      <line x1="8" x2="8" y1="10" y2="14" />
      <line x1="16" x2="16" y1="18" y2="22" />
    </svg>
  );
}

/** Yatay "⋯" simgesi (ortak ikon setinde yalnızca dikey sürüm var). */
function MoreHorizontalIcon(props: { size?: number }) {
  const size = props.size ?? 20;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="1.9" />
      <circle cx="12" cy="12" r="1.9" />
      <circle cx="19" cy="12" r="1.9" />
    </svg>
  );
}

export function ChatScreen(props: {
  api: RemoteApi;
  hostId: string;
  deviceId: string;
  conversationId: string;
  title: string;
  providerId: string;
  projectId?: string;
  projectName?: string;
  taskId?: string;
  taskName?: string;
  workspaceId?: string;
  siblingConversations: ConversationView[];
  allConversations?: ConversationView[];
  projects?: ProjectView[];
  allProjects?: ProjectView[];
  hostAddresses?: readonly string[];
  sessions?: Record<string, SessionSummaryView>;
  catalogAgents?: RemoteCatalogAgent[];
  remoteSkills?: RemoteSkillView[];
  agentNames: Record<string, string>;
  accounts: AccountView[];
  providerUsage: Record<string, ProviderUsageView>;
  usageLoading?: boolean;
  hostName?: string;
  handoffs?: Record<string, HandoffRecordView>;
  handoffRecord?: HandoffRecordView;
  onRefreshHandoffs?: () => void;
  onConversationsChanged?: () => void;
  onRefreshUsage?: () => void;
  onRegisterBackHandler?: (handler: (() => boolean) | null) => void;
  onOpenVoiceSettings?: () => void;
  /** @deprecated Çekmece kaldırıldı; yok sayılır. */
  onOpenMenu?: () => void;
  onSwitchConversation: (route: Route) => void;
  onNavigateConversation?: (route: Route) => void;
  back: () => void;
}) {
  const [handle, setHandle] = useState<ConversationHandle | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  useEffect(() => {
    const opened = openConversation(props.api, props.conversationId, {
      hostId: props.hostId,
      deviceId: props.deviceId,
    });
    setHandle(opened);
    return () => opened.dispose();
  }, [props.api, props.conversationId, props.hostId, props.deviceId, retryKey]);

  const config = useLive<SessionConfigView>(
    props.api,
    topicOf(REMOTE_TOPICS.sessionConfig, { conversationId: props.conversationId }),
    mapSessionConfig
  );
  useEffect(() => {
    if (props.hostId && config.data) {
      saveCachedChat(props.hostId, props.conversationId, { config: config.data });
    }
  }, [props.hostId, props.conversationId, config.data]);
  const cachedConfig = props.hostId
    ? (getCachedChatSync(props.hostId, props.conversationId)?.config ?? null)
    : null;
  const effectiveConfig = config.data ?? cachedConfig;
  const usage = useLive<SessionUsageView | null>(
    props.api,
    topicOf(REMOTE_TOPICS.sessionUsage, { conversationId: props.conversationId }),
    mapSessionUsage
  );
  const plan = useLive<PlanEntryView[]>(
    props.api,
    topicOf(REMOTE_TOPICS.sessionPlan, { conversationId: props.conversationId }),
    mapSessionPlan
  );
  const agents = useLive<SubagentView[]>(
    props.api,
    topicOf(REMOTE_TOPICS.sessionAgents, { conversationId: props.conversationId }),
    mapSessionAgents
  );
  const projectTasks = useLive<TaskView[]>(
    props.api,
    !props.workspaceId && props.projectId && props.taskId
      ? topicOf(REMOTE_TOPICS.tasks, { projectId: props.projectId })
      : null,
    (data) => mapTasks(data, props.projectId ?? '')
  );
  const resolvedWorkspaceId =
    props.workspaceId ??
    (props.taskId ? projectTasks.data?.find((t) => t.id === props.taskId)?.workspaceId : null) ??
    undefined;
  const taskStats = useLive<Record<string, TaskStatView>>(
    props.api,
    props.projectId && resolvedWorkspaceId
      ? topicOf(REMOTE_TOPICS.taskStats, { projectId: props.projectId })
      : null,
    mapTaskStats
  );
  const workspaceStat = resolvedWorkspaceId
    ? (taskStats.data?.[resolvedWorkspaceId] ?? null)
    : null;

  const providerLabel = providerDisplayName(props.providerId, props.agentNames);

  if (!handle) {
    return (
      <main className="sv-screen cv-screen">
        <TopBar
          title={props.title}
          subtitle={[providerLabel, props.projectName].filter(Boolean).join(' · ')}
          onBack={props.back}
        />
        <div className="cv-loading">
          <Loading label="Oturum açılıyor…" />
        </div>
      </main>
    );
  }

  return (
    <ChatView
      api={props.api}
      handle={handle}
      hostId={props.hostId}
      deviceId={props.deviceId}
      conversationId={props.conversationId}
      title={props.title}
      providerId={props.providerId}
      providerLabel={providerLabel}
      projectId={props.projectId}
      projectName={props.projectName}
      taskId={props.taskId}
      taskName={props.taskName}
      workspaceId={resolvedWorkspaceId}
      siblingConversations={props.siblingConversations}
      allConversations={props.allConversations ?? props.siblingConversations}
      projects={props.allProjects ?? props.projects ?? []}
      hostAddresses={props.hostAddresses}
      sessions={props.sessions ?? {}}
      catalogAgents={props.catalogAgents ?? []}
      remoteSkills={props.remoteSkills ?? []}
      agentNames={props.agentNames}
      accounts={props.accounts}
      providerUsage={props.providerUsage}
      usageLoading={props.usageLoading}
      hostName={props.hostName}
      handoffs={props.handoffs}
      handoffRecord={props.handoffRecord}
      config={effectiveConfig}
      usage={usage.data}
      plan={plan.data ?? []}
      agents={agents.data ?? []}
      workspaceStat={workspaceStat}
      onRefreshHandoffs={props.onRefreshHandoffs}
      onConversationsChanged={props.onConversationsChanged}
      onRefreshUsage={props.onRefreshUsage}
      onRegisterBackHandler={props.onRegisterBackHandler}
      onOpenVoiceSettings={props.onOpenVoiceSettings}
      onSwitchConversation={props.onNavigateConversation ?? props.onSwitchConversation}
      onRetry={() => setRetryKey((k) => k + 1)}
      back={props.back}
    />
  );
}

function ChatView(props: {
  api: RemoteApi;
  handle: ConversationHandle;
  hostId: string;
  deviceId: string;
  conversationId: string;
  title: string;
  providerId: string;
  providerLabel: string;
  projectId?: string;
  projectName?: string;
  taskId?: string;
  taskName?: string;
  workspaceId?: string;
  siblingConversations: ConversationView[];
  allConversations: ConversationView[];
  projects: ProjectView[];
  hostAddresses?: readonly string[];
  sessions: Record<string, SessionSummaryView>;
  catalogAgents: RemoteCatalogAgent[];
  remoteSkills: RemoteSkillView[];
  agentNames: Record<string, string>;
  accounts: AccountView[];
  providerUsage: Record<string, ProviderUsageView>;
  usageLoading?: boolean;
  hostName?: string;
  handoffs?: Record<string, HandoffRecordView>;
  handoffRecord?: HandoffRecordView;
  config: SessionConfigView | null;
  usage: SessionUsageView | null;
  plan: PlanEntryView[];
  agents: SubagentView[];
  workspaceStat: TaskStatView | null;
  onRefreshHandoffs?: () => void;
  onConversationsChanged?: () => void;
  onRefreshUsage?: () => void;
  onRegisterBackHandler?: (handler: (() => boolean) | null) => void;
  onOpenVoiceSettings?: () => void;
  onSwitchConversation: (route: Route) => void;
  onRetry: () => void;
  back: () => void;
}) {
  const { handle } = props;
  const view = useSyncExternalStore(handle.subscribe, handle.getState, handle.getState);

  const scope = {
    hostId: props.hostId,
    deviceId: props.deviceId,
    conversationId: props.conversationId,
  };
  const [composer, setComposer] = useState(() => readOutbox(scope).draft);
  const composerRef = useRef(composer);
  const draft = composer.text;
  const sendingDraft = useRef(false);
  const imageInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  function updateComposer(next: ComposerDraft): void {
    composerRef.current = next;
    setComposer(next);
    try {
      updateOutbox(scope, (value) => ({ ...value, draft: next }));
    } catch {
      setToastMsg({
        tone: 'err',
        text: 'Taslak cihaza kaydedilemedi. Cihazda yer açıp tekrar deneyin.',
      });
    }
  }

  function setDraft(update: string | ((text: string) => string)): void {
    const current = composerRef.current;
    updateComposer({
      ...current,
      text: typeof update === 'function' ? update(current.text) : update,
    });
  }

  async function addImages(files: File[]): Promise<void> {
    try {
      if (composerRef.current.attachments.length + files.length > MAX_MOBILE_IMAGES)
        throw new Error(`En fazla ${MAX_MOBILE_IMAGES} görsel eklenebilir.`);
      const images = await Promise.all(files.map(readMobileImage));
      const current = composerRef.current;
      if (current.attachments.length + images.length > MAX_MOBILE_IMAGES)
        throw new Error(`En fazla ${MAX_MOBILE_IMAGES} görsel eklenebilir.`);
      updateComposer({ ...current, attachments: [...current.attachments, ...images] });
    } catch (error) {
      setToastMsg({
        tone: 'err',
        text: error instanceof Error ? error.message : 'Görsel eklenemedi.',
      });
    }
  }

  async function addFiles(files: File[]): Promise<void> {
    try {
      const existingCount = composerRef.current.files?.length ?? 0;
      if (existingCount + files.length > MAX_MOBILE_FILES)
        throw new Error(`En fazla ${MAX_MOBILE_FILES} dosya eklenebilir.`);
      const prepared = await Promise.all(files.map(readMobileFile));
      const current = composerRef.current;
      const curFiles = current.files ?? [];
      if (curFiles.length + prepared.length > MAX_MOBILE_FILES)
        throw new Error(`En fazla ${MAX_MOBILE_FILES} dosya eklenebilir.`);
      updateComposer({ ...current, files: [...curFiles, ...prepared] });
    } catch (error) {
      setToastMsg({
        tone: 'err',
        text: error instanceof Error ? error.message : 'Dosya eklenemedi.',
      });
    }
  }

  const [localTitleOverride, setLocalTitleOverride] = useState<string | null>(null);
  const displayTitle = localTitleOverride ?? props.title;
  const [linkedChats, setLinkedChats] = useState<LinkedChatContext[]>([]);
  const [linkedIssues, setLinkedIssues] = useState<LinkedIssueContext[]>([]);
  const [promptTemplates, setPromptTemplates] = useState<MobilePromptTemplate[]>([]);
  const [lazyConversations, setLazyConversations] = useState<ConversationView[] | null>(null);
  const [loadingLazyConvs, setLoadingLazyConvs] = useState(false);
  const [linkChatFilter, setLinkChatFilter] = useState('');
  const [draftStashes, setDraftStashes] = useState<DraftStashItem[]>([]);
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [editingQueueText, setEditingQueueText] = useState('');
  const [savingQueueEdit, setSavingQueueEdit] = useState(false);
  const [convStats, setConvStats] = useState<ConversationUsageStatsView | null>(null);
  const [loadingConvStats, setLoadingConvStats] = useState(false);
  const [compactingContext, setCompactingContext] = useState(false);
  const [renamingOpen, setRenamingOpen] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [renamingBusy, setRenamingBusy] = useState(false);
  const [movingProjectId, setMovingProjectId] = useState<string | null>(null);

  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const [headerScrolled, setHeaderScrolled] = useState(false);
  const [planOpen, setPlanOpen] = useState(false);
  const [activeModal, setActiveModal] = useState<ActiveModal>(null);
  const [configInitialTab, setConfigInitialTab] = useState<'model' | 'team'>('model');
  const [orchestraSession, setOrchestraSession] = useState<OrchestraSessionView | null>(null);
  const [orchestraTick, setOrchestraTick] = useState(0);
  const [activeLoopsCount, setActiveLoopsCount] = useState(0);
  const [forkOriginItemId, setForkOriginItemId] = useState<string | undefined>(undefined);
  const [handoffTargetProvider, setHandoffTargetProvider] = useState<string | undefined>(undefined);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [matchIdx, setMatchIdx] = useState(0);
  const [zenMode, setZenMode] = useState(false);
  const [slashMenuOpen, setSlashMenuOpen] = useState(false);
  const [slashDismissedDraft, setSlashDismissedDraft] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const [interimDictation, setInterimDictation] = useState('');
  const [cancellingStripAgentIds, setCancellingStripAgentIds] = useState<Record<string, boolean>>(
    {}
  );
  const [stripNow, setStripNow] = useState(() => Date.now());
  const [optimisticConfig, setOptimisticConfig] = useState<
    Partial<Record<ConfigOptionKey, string>>
  >({});
  const [toastMsg, setToastMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [continuingHandoff, setContinuingHandoff] = useState(false);
  const [busyRemoteQueueIds, setBusyRemoteQueueIds] = useState<Record<string, boolean>>({});
  const [dismissedStopReasonKey, setDismissedStopReasonKey] = useState<string | null>(null);
  const [ghostState, setGhostState] = useState<{
    signature: string | null;
    suggestion: string | null;
  }>({ signature: null, suggestion: null });
  const [consumedSignature, setConsumedSignature] = useState<string | null>(null);

  const voiceState = useSyncExternalStore(
    voiceSpeech.subscribe,
    voiceSpeech.getState,
    voiceSpeech.getState
  );

  const scroller = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const speechRef = useRef<SpeechRecInstance | null>(null);
  const nativeSttUnsubRef = useRef<(() => void) | null>(null);
  const stick = useRef(true);
  const pendingScrollAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const fallbackTurnStartRef = useRef<number | null>(null);
  const fetchedSignatureRef = useRef<string | null>(null);
  const prevWorkingForSpeechRef = useRef(false);
  const seededSpeechConvRef = useRef<string | null>(null);
  const speechAvailable = useMemo(
    () => hasNativeSpeechRecognition() || getSpeechRecognitionCtor() !== null,
    []
  );

  const stopVoiceDictation = useCallback(() => {
    if (nativeSttUnsubRef.current) {
      nativeSttUnsubRef.current();
      nativeSttUnsubRef.current = null;
      stopNativeDictation();
    }
    if (speechRef.current) {
      try {
        speechRef.current.stop();
      } catch {
        // yoksay
      }
      speechRef.current = null;
    }
    setListening(false);
    setInterimDictation('');
  }, []);

  useEffect(() => {
    setLocalTitleOverride(null);
    setActiveModal(null);
    setForkOriginItemId(undefined);
    setHandoffTargetProvider(undefined);
    setSearchOpen(false);
    setSearchQuery('');
    setMatchIdx(0);
    setSlashMenuOpen(false);
    setSlashDismissedDraft(null);
    setOptimisticConfig({});
    setContinuingHandoff(false);
    setBusyRemoteQueueIds({});
    setDismissedStopReasonKey(null);
    setGhostState({ signature: null, suggestion: null });
    setConsumedSignature(null);
    setCancellingStripAgentIds({});
    setLinkedChats([]);
    setLinkedIssues([]);
    setEditingQueueId(null);
    setEditingQueueText('');
    setSavingQueueEdit(false);
    setConvStats(null);
    setRenamingOpen(false);
    setRenameDraft('');
    setRenamingBusy(false);
    setMovingProjectId(null);
    fetchedSignatureRef.current = null;
    pendingScrollAnchorRef.current = null;
    fallbackTurnStartRef.current = null;
    prevWorkingForSpeechRef.current = false;
    seededSpeechConvRef.current = null;
    stopVoiceDictation();
  }, [props.conversationId, stopVoiceDictation]);

  useEffect(() => {
    setLocalTitleOverride(null);
  }, [props.title]);

  // Hazır istem şablonlarını `/` menüsü için sessizce yükle.
  useEffect(() => {
    let active = true;
    void fetchPromptLibrary(props.api)
      .then((list) => {
        if (active) setPromptTemplates(list);
      })
      .catch(() => {
        // Eski masaüstünde sessizce atla.
      });
    return () => {
      active = false;
    };
  }, [props.api, props.conversationId]);

  // Seçenekler açıldığında gerçek kümülatif token/maliyet istatistiklerini çek.
  useEffect(() => {
    if (activeModal !== 'options') return;
    let active = true;
    setLoadingConvStats(true);
    void props.api
      .call('usageLimits.getConversationStats', { conversationId: props.conversationId })
      .then((raw) => {
        if (active) setConvStats(mapConversationUsageStats(unwrapResult(raw)));
      })
      .catch(() => {
        // Eski masaüstünde sessizce atla.
      })
      .finally(() => {
        if (active) setLoadingConvStats(false);
      });
    return () => {
      active = false;
    };
  }, [activeModal, props.api, props.conversationId]);

  // Başka Sohbet Bağla açıldığında prop boşsa sohbetleri tembel yükle.
  useEffect(() => {
    if (activeModal !== 'link-chat') return;
    setLinkChatFilter('');
    const hasOthers = props.allConversations.some(
      (c) => c.chatCapable && c.id !== props.conversationId
    );
    if (hasOthers || lazyConversations !== null) return;
    let active = true;
    setLoadingLazyConvs(true);
    void props.api
      .call('conversations.getConversations', undefined)
      .then((raw) => {
        if (active) setLazyConversations(mapConversations(unwrapResult(raw)));
      })
      .catch(() => {
        if (active) setLazyConversations([]);
      })
      .finally(() => {
        if (active) setLoadingLazyConvs(false);
      });
    return () => {
      active = false;
    };
  }, [activeModal, props.api, props.allConversations, props.conversationId, lazyConversations]);

  // Taslak Zulası açıldığında güncel listeyi oku.
  useEffect(() => {
    if (activeModal !== 'draft-stash') return;
    setDraftStashes(listDraftStashes());
  }, [activeModal]);

  useEffect(() => {
    return () => {
      stopVoiceDictation();
    };
  }, [stopVoiceDictation]);

  // Android geri tuşu: açık modal / arama / slash menüsü varsa önce onu kapat.
  const registerBack = props.onRegisterBackHandler;
  useEffect(() => {
    if (!registerBack) return;
    registerBack(() => {
      if (activeModal) {
        setActiveModal(null);
        setForkOriginItemId(undefined);
        return true;
      }
      if (slashMenuOpen) {
        setSlashMenuOpen(false);
        return true;
      }
      if (searchOpen) {
        setSearchOpen(false);
        setSearchQuery('');
        return true;
      }
      return false;
    });
    return () => registerBack(null);
  }, [registerBack, activeModal, slashMenuOpen, searchOpen]);

  useEffect(() => {
    if (!toastMsg) return;
    const timer = setTimeout(() => setToastMsg(null), 3200);
    return () => clearTimeout(timer);
  }, [toastMsg]);

  useEffect(() => {
    if (!activeModal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setActiveModal(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeModal]);

  // Sohbetteki tüm görsel, video, ses ve PDF çıktılarını tek galeride topla.
  const conversationMedia = useMemo<MediaArtifact[]>(() => {
    const collected: MediaArtifact[] = [];
    for (const entry of view.entries) {
      if (entry.kind === 'message') {
        if (entry.artifacts?.length) collected.push(...entry.artifacts);
        if (entry.role === 'assistant' && entry.text) {
          collected.push(...extractArtifactsFromText(entry.text));
        }
      } else if (entry.kind === 'tool') {
        collected.push(...collectToolArtifacts(entry));
        if (entry.output) collected.push(...extractArtifactsFromText(entry.output));
      }
    }
    return uniqueArtifacts(collected)
      .filter((a) => {
        const k = artifactKind(a);
        return k === 'image' || k === 'video' || k === 'audio' || k === 'pdf';
      })
      .reverse();
  }, [view.entries]);

  // Canlı oturum yapılandırması güncel değeri yansıttığında iyimser seçimi temizle.
  useEffect(() => {
    if (!props.config) return;
    setOptimisticConfig((prev) => {
      let changed = false;
      const next = { ...prev };
      if (prev.model && props.config?.currentModel === prev.model) {
        delete next.model;
        changed = true;
      }
      if (prev.effort && props.config?.currentEffort === prev.effort) {
        delete next.effort;
        changed = true;
      }
      if (prev.mode && props.config?.currentModeId === prev.mode) {
        delete next.mode;
        changed = true;
      }
      if (
        prev.collaborationMode &&
        props.config?.currentCollaborationMode === prev.collaborationMode
      ) {
        delete next.collaborationMode;
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [props.config]);

  const session = view.session;
  const isWorking = session?.lifecycle === 'working' || session?.isGenerating === true;
  const isCancelling = session?.lifecycle === 'cancelling';
  const isClosed = session?.lifecycle === 'closed';
  const canCancel = session?.canCancel === true || session?.isGenerating === true;
  const hasBlockingCard =
    (session?.elicitations.length ?? 0) > 0 || (session?.permissions.length ?? 0) > 0;

  const pendingIds = useMemo(() => new Set(view.pending.map((p) => p.promptId)), [view.pending]);
  const remoteQueuedPrompts = useMemo(
    () => (session?.queuedPrompts ?? []).filter((q) => !pendingIds.has(q.id)),
    [session?.queuedPrompts, pendingIds]
  );

  // Eski mesajlar yüklendiğinde kaydırma konumunu koru; aksi halde en altta kal.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const anchor = pendingScrollAnchorRef.current;
    if (anchor) {
      const delta = element.scrollHeight - anchor.scrollHeight;
      if (delta !== 0) {
        element.scrollTop = anchor.scrollTop + delta;
      }
      if (!view.loadingOlder) {
        pendingScrollAnchorRef.current = null;
      }
      return;
    }
    if (stick.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [
    view.entries,
    view.pending,
    remoteQueuedPrompts.length,
    view.loadingOlder,
    session?.permissions.length,
    session?.elicitations.length,
    isWorking,
    props.plan.length,
  ]);

  // Android yumuşak klavye açılıp kapandığında en alttaysa mesaj listesini yumuşakça hizala.
  useEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (!vv) return;
    const onResize = () => {
      const el = scroller.current;
      if (!el || !stick.current) return;
      requestAnimationFrame(() => {
        if (scroller.current && stick.current) {
          scroller.current.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' });
        }
      });
    };
    vv.addEventListener('resize', onResize);
    return () => vv.removeEventListener('resize', onResize);
  }, []);

  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(144, Math.max(40, ta.scrollHeight))}px`;
  }, [draft]);

  const liveWorkingActive =
    isWorking ||
    (view.entries.length === 0 &&
      view.pending.some((p) => p.state === 'sending' || p.state === 'delivered'));

  useEffect(() => {
    if (liveWorkingActive) {
      if (fallbackTurnStartRef.current === null) {
        fallbackTurnStartRef.current = Date.now();
      }
    } else {
      fallbackTurnStartRef.current = null;
    }
  }, [liveWorkingActive]);

  // Tur tamamlandığında metin kutusu içi silik sonraki mesaj önerisi üret.
  const suggestionCtx = useMemo(
    () =>
      extractMobilePromptSuggestionContext(
        view.entries,
        props.conversationId,
        session?.lastTurnErrored ?? false
      ),
    [view.entries, props.conversationId, session?.lastTurnErrored]
  );
  const latestSuggestionCtxRef = useRef(suggestionCtx);
  latestSuggestionCtxRef.current = suggestionCtx;
  const suggestionSignature = suggestionCtx?.signature ?? null;

  useEffect(() => {
    const activeCtx = latestSuggestionCtxRef.current;
    if (
      isWorking ||
      isClosed ||
      hasBlockingCard ||
      view.entries.length === 0 ||
      !suggestionSignature ||
      !activeCtx
    ) {
      return;
    }
    if (fetchedSignatureRef.current === suggestionSignature) {
      return;
    }
    fetchedSignatureRef.current = suggestionSignature;
    let cancelled = false;

    void handle
      .generatePromptSuggestions({
        ...activeCtx.input,
        ...(props.projectName ? { projectName: props.projectName } : {}),
        ...(props.taskName ? { taskName: props.taskName } : {}),
      })
      .then((suggestions) => {
        if (cancelled) return;
        const first = suggestions[0]?.trim() || null;
        setGhostState({ signature: suggestionSignature, suggestion: first });
      })
      .catch(() => {
        // Öneri alınamazsa sessizce boş bırak.
      });

    return () => {
      cancelled = true;
    };
  }, [
    handle,
    isWorking,
    isClosed,
    hasBlockingCard,
    view.entries.length,
    suggestionSignature,
    props.projectName,
    props.taskName,
  ]);

  const activeGhostSuggestion =
    !isWorking &&
    !isClosed &&
    !hasBlockingCard &&
    view.entries.length > 0 &&
    draft === '' &&
    suggestionSignature !== null &&
    consumedSignature !== suggestionSignature &&
    ghostState.signature === suggestionSignature
      ? ghostState.suggestion
      : null;

  const acceptGhostSuggestion = useCallback(() => {
    if (!activeGhostSuggestion || !suggestionSignature) return;
    triggerHaptic('light');
    setConsumedSignature(suggestionSignature);
    const current = composerRef.current;
    const nextDraft = { ...current, text: activeGhostSuggestion };
    composerRef.current = nextDraft;
    setComposer(nextDraft);
    try {
      updateOutbox(
        { hostId: props.hostId, deviceId: props.deviceId, conversationId: props.conversationId },
        (value) => ({ ...value, draft: nextDraft })
      );
    } catch {
      // yoksay
    }
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      const end = activeGhostSuggestion.length;
      try {
        ta.setSelectionRange(end, end);
      } catch {
        // yoksay
      }
    });
  }, [
    activeGhostSuggestion,
    suggestionSignature,
    props.hostId,
    props.deviceId,
    props.conversationId,
  ]);

  const latestSummary = useMemo(() => latestSpeakableAssistantText(view.entries), [view.entries]);
  const latestSummaryRef = useRef(latestSummary);
  latestSummaryRef.current = latestSummary;

  const activePlayback =
    voiceState.playback &&
    voiceState.playback.conversationId === props.conversationId &&
    !voiceState.playback.isPreview
      ? voiceState.playback
      : null;

  const toggleSpeakLatest = useCallback(() => {
    triggerHaptic('light');
    if (activePlayback) {
      if (activePlayback.status === 'loading') voiceSpeech.stop();
      else voiceSpeech.togglePause();
      return;
    }
    const summary = latestSummaryRef.current;
    if (!summary) {
      setToastMsg({ tone: 'ok', text: 'Bu sohbette henüz seslendirilecek bir özet yok.' });
      return;
    }
    voiceSpeech.markMessageSpoken(props.conversationId, summary.id);
    void voiceSpeech.speak(props.api, props.conversationId, summary.text, {
      messageId: summary.id,
    });
  }, [activePlayback, props.api, props.conversationId]);

  const toggleSpeakMessage = useCallback(
    (messageId: string, text: string) => {
      triggerHaptic('light');
      if (activePlayback && activePlayback.messageId === messageId) {
        if (activePlayback.status === 'loading') voiceSpeech.stop();
        else voiceSpeech.togglePause();
        return;
      }
      voiceSpeech.markMessageSpoken(props.conversationId, messageId);
      void voiceSpeech.speak(props.api, props.conversationId, text, { messageId });
    },
    [activePlayback, props.api, props.conversationId]
  );

  // Otomatik sesli özet: ilk geçmiş yüklemesinde sessiz kalır; etkin tur bitince 350 ms sonra okur.
  useEffect(() => {
    if (
      view.phase === 'ready' &&
      !isWorking &&
      seededSpeechConvRef.current !== props.conversationId
    ) {
      seededSpeechConvRef.current = props.conversationId;
      if (latestSummaryRef.current) {
        voiceSpeech.markMessageSpoken(props.conversationId, latestSummaryRef.current.id);
      }
    }
  }, [view.phase, isWorking, props.conversationId, latestSummary?.id]);

  useEffect(() => {
    const wasWorking = prevWorkingForSpeechRef.current;
    prevWorkingForSpeechRef.current = isWorking;
    if (!wasWorking || isWorking) return;
    if (!voiceState.preferences.autoSpeakReplies || session?.lastTurnErrored) return;

    const timer = setTimeout(() => {
      const summary = latestSummaryRef.current;
      if (!summary) return;
      if (voiceSpeech.hasSpokenMessage(props.conversationId, summary.id)) return;
      voiceSpeech.markMessageSpoken(props.conversationId, summary.id);
      void voiceSpeech.speak(props.api, props.conversationId, summary.text, {
        messageId: summary.id,
      });
    }, AUTO_SPEAK_SETTLE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [
    isWorking,
    voiceState.preferences.autoSpeakReplies,
    session?.lastTurnErrored,
    props.api,
    props.conversationId,
  ]);

  function toggleVoiceDictation(): void {
    if (listening) {
      stopVoiceDictation();
      return;
    }

    // 1. Öncelik: Android yerel SpeechRecognizer köprüsü
    if (hasNativeSpeechRecognition()) {
      nativeSttUnsubRef.current?.();
      nativeSttUnsubRef.current = onNativeDictationEvent((event) => {
        if (event.type === 'ready') {
          setListening(true);
        } else if (event.type === 'partial') {
          setInterimDictation(event.text);
        } else if (event.type === 'final') {
          const spoken = event.text.trim();
          setInterimDictation('');
          if (spoken) {
            setDraft((prev) => (prev.trim() ? `${prev.trim()} ${spoken}` : spoken));
            triggerHaptic('success');
          }
        } else if (event.type === 'end') {
          stopVoiceDictation();
        } else if (event.type === 'error') {
          stopVoiceDictation();
          if (event.message) {
            setToastMsg({ tone: 'err', text: event.message });
          }
        }
      });
      if (startNativeDictation('tr-TR')) {
        setListening(true);
        setInterimDictation('');
        triggerHaptic('light');
        return;
      }
      nativeSttUnsubRef.current();
      nativeSttUnsubRef.current = null;
    }

    // 2. Öncelik: Web SpeechRecognition
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) return;
    try {
      const rec = new Ctor();
      rec.lang = 'tr-TR';
      rec.interimResults = true;
      rec.continuous = false;
      rec.onresult = (event) => {
        const finals: string[] = [];
        const interims: string[] = [];
        const start = event.resultIndex ?? 0;
        for (let i = start; i < event.results.length; i += 1) {
          const res = event.results[i];
          const t = res?.[0]?.transcript?.trim();
          if (!t) continue;
          if (res?.isFinal === false) interims.push(t);
          else finals.push(t);
        }
        setInterimDictation(interims.join(' '));
        const spoken = finals.join(' ').trim();
        if (spoken) {
          setDraft((prev) => (prev.trim() ? `${prev.trim()} ${spoken}` : spoken));
          triggerHaptic('success');
        }
      };
      rec.onerror = () => stopVoiceDictation();
      rec.onend = () => stopVoiceDictation();
      speechRef.current = rec;
      setListening(true);
      setInterimDictation('');
      triggerHaptic('light');
      rec.start();
    } catch {
      stopVoiceDictation();
    }
  }

  function applySlashCommand(item: SlashCommandItem): void {
    triggerHaptic('light');
    setSlashMenuOpen(false);
    setSlashDismissedDraft(null);
    if (item.action === 'speak') {
      setDraft('');
      toggleSpeakLatest();
      return;
    }
    if (item.action === 'zen') {
      setDraft('');
      setZenMode((prev) => !prev);
      return;
    }
    if (item.action === 'team') {
      setDraft('');
      if (orchestraSession) {
        setActiveModal('team');
      } else {
        setConfigInitialTab('team');
        setActiveModal('config');
      }
      return;
    }
    if (item.action === 'loops') {
      setDraft('');
      setActiveModal('loops');
      return;
    }
    if (item.action === 'checkpoints') {
      setDraft('');
      setActiveModal('checkpoints');
      return;
    }
    setDraft(item.text);
    requestAnimationFrame(() => textareaRef.current?.focus());
  }

  async function stopStripAgent(agent: SubagentView): Promise<void> {
    if (!UUID_RE.test(agent.agentId) || cancellingStripAgentIds[agent.agentId]) return;
    triggerHaptic('warning');
    setCancellingStripAgentIds((prev) => ({ ...prev, [agent.agentId]: true }));
    try {
      unwrapResult(
        await props.api.call('conversations.acp.cancelSubagent', {
          conversationId: props.conversationId,
          runId: agent.agentId,
        })
      );
    } catch (cause) {
      setToastMsg({ tone: 'err', text: describeCallError(cause) });
    } finally {
      setCancellingStripAgentIds((prev) => {
        const next = { ...prev };
        delete next[agent.agentId];
        return next;
      });
    }
  }

  async function shareTranscriptMarkdown(): Promise<void> {
    const md = formatTranscriptMarkdown(view.entries, props.title, props.providerLabel);
    if (!md) {
      setToastMsg({ tone: 'err', text: 'Paylaşılacak mesaj bulunamadı.' });
      return;
    }
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({ title: props.title || 'Sovra Sohbeti', text: md });
        return;
      } catch {
        // İptal edildiyse veya desteklenmiyorsa panoya düş.
      }
    }
    await copyTranscriptMarkdown();
  }
  const runningSubagents = useMemo(
    () => props.agents.filter((a) => a.status === 'running'),
    [props.agents]
  );

  useEffect(() => {
    if (runningSubagents.length === 0) return;
    setStripNow(Date.now());
    const timer = setInterval(() => setStripNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [runningSubagents.length]);

  const [expandedFoldIds, setExpandedFoldIds] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    setExpandedFoldIds(new Set());
  }, [props.conversationId]);

  const activeProviderUsage = props.providerUsage[props.providerId];
  const providerRemaining = primaryRemainingPercent(activeProviderUsage);

  // Android ana ekran widget'larını (Ajan Durumu + Kullanım Limitleri) canlı senkronla.
  useEffect(() => {
    const usedPct =
      providerRemaining !== null
        ? Math.max(0, Math.min(100, 100 - Math.round(providerRemaining)))
        : 0;
    syncNativeWidgetSnapshot({
      runningCount: (isWorking ? 1 : 0) + runningSubagents.length,
      waitingApprovalCount: session?.permissions.length ?? 0,
      activeTitle: props.title || props.providerLabel,
      usageSummary:
        providerRemaining !== null
          ? `${props.providerLabel}: %${Math.round(providerRemaining)} kaldı`
          : `${props.providerLabel} aktif`,
      usagePercent: usedPct,
      updatedAt: Date.now(),
    });
  }, [
    isWorking,
    runningSubagents.length,
    session?.permissions.length,
    props.title,
    props.providerLabel,
    providerRemaining,
  ]);

  // Başlık altı canlı durum: yalnızca dikkat gerektiğinde ya da ajan çalışırken görünür.
  const permissionCount = session?.permissions.length ?? 0;
  const elicitationCount = session?.elicitations.length ?? 0;
  const headerStatus = useMemo((): {
    dot: 'working' | 'warn' | 'danger' | null;
    text: string;
  } | null => {
    if (permissionCount > 0) return { dot: 'warn', text: 'Onay bekliyor' };
    if (elicitationCount > 0) return { dot: 'warn', text: 'Yanıt bekliyor' };
    if (isCancelling) return { dot: 'warn', text: 'Durduruluyor…' };
    if (isWorking) return { dot: 'working', text: 'Çalışıyor' };
    if (isClosed) return { dot: 'danger', text: 'Oturum kapalı' };
    if (session?.suspended) return { dot: null, text: 'Askıda' };
    return null;
  }, [permissionCount, elicitationCount, isCancelling, isWorking, isClosed, session?.suspended]);

  const effectiveModelLabel = useMemo(() => {
    if (optimisticConfig.model) {
      return (
        props.config?.modelOptions.find((o) => o.id === optimisticConfig.model)?.name ??
        optimisticConfig.model
      );
    }
    return props.config?.modelLabel ?? null;
  }, [optimisticConfig.model, props.config]);

  const effectiveEffortLabel = useMemo(() => {
    if (optimisticConfig.effort) {
      const matched = props.config?.efforts.find((o) => o.id === optimisticConfig.effort)?.name;
      return formatEffortLabel(matched ?? optimisticConfig.effort);
    }
    return props.config?.effortLabel ? formatEffortLabel(props.config.effortLabel) : null;
  }, [optimisticConfig.effort, props.config]);

  const effectivePermissionModeLabel = useMemo(() => {
    if (optimisticConfig.mode) {
      return (
        props.config?.modeOptions.find((o) => o.id === optimisticConfig.mode)?.name ??
        optimisticConfig.mode
      );
    }
    return props.config?.modeLabel ?? null;
  }, [optimisticConfig.mode, props.config]);

  const effectiveCollaborationModeLabel = useMemo(() => {
    if (optimisticConfig.collaborationMode) {
      return (
        props.config?.collaborationModeOptions.find(
          (o) => o.id === optimisticConfig.collaborationMode
        )?.name ?? optimisticConfig.collaborationMode
      );
    }
    return props.config?.collaborationModeLabel ?? null;
  }, [optimisticConfig.collaborationMode, props.config]);

  const pendingHandoffContext =
    props.handoffRecord &&
    !props.handoffRecord.contextDelivered &&
    props.handoffRecord.context.trim() !== '' &&
    view.entries.length === 0
      ? props.handoffRecord
      : null;

  async function sendWithOptionalHandoff(
    rawText: string,
    clearDraft: boolean,
    placement: PromptPlacement = 'auto'
  ): Promise<boolean> {
    const trimmed = rawText.trim();
    const submittedDraft = clearDraft ? composerRef.current : undefined;
    const submittedFiles = submittedDraft?.files;
    const activeLinkedChats = clearDraft ? linkedChats : [];
    const activeLinkedIssues = clearDraft ? linkedIssues : [];

    const contextBlocks: string[] = [];
    for (const chat of activeLinkedChats) {
      const safeTitle = chat.title.replace(/"/g, "'").slice(0, 160);
      contextBlocks.push(`<referenced_chat conversation_id="${chat.id}" title="${safeTitle}" />`);
    }
    for (const issue of activeLinkedIssues) {
      contextBlocks.push(`[Issue ${issue.key} (${issue.provider})]\n${issue.contextText}`);
    }
    const baseText =
      contextBlocks.length > 0
        ? [contextBlocks.join('\n\n'), trimmed].filter(Boolean).join('\n\n')
        : trimmed;

    if (
      (!baseText && !submittedDraft?.attachments.length && !submittedFiles?.length) ||
      (clearDraft && sendingDraft.current)
    ) {
      return false;
    }
    stick.current = true;
    setShowScrollBtn(false);

    let payloadText = baseText;
    if (pendingHandoffContext) {
      const separator = '\n\n';
      const maxCtx = Math.max(0, MAX_PROMPT_CHARS - baseText.length - separator.length);
      const ctx = pendingHandoffContext.context.slice(0, maxCtx);
      payloadText = ctx ? `${ctx}${separator}${baseText}` : baseText;
    }

    if (clearDraft) sendingDraft.current = true;
    const accepted = await handle.send(
      payloadText,
      placement,
      submittedDraft?.attachments,
      submittedDraft,
      submittedFiles
    );
    if (clearDraft) sendingDraft.current = false;
    if (!accepted) return false;
    if (submittedDraft && composerRef.current === submittedDraft) {
      const empty: ComposerDraft = { text: '', attachments: [] };
      composerRef.current = empty;
      setComposer(empty);
    }
    if (clearDraft) {
      if (activeLinkedChats.length > 0) setLinkedChats([]);
      if (activeLinkedIssues.length > 0) setLinkedIssues([]);
    }

    if (pendingHandoffContext) {
      void props.api
        .call('conversations.handoff.put', {
          conversationId: props.conversationId,
          record: toStrictPutRecord(pendingHandoffContext, true),
        })
        .then(() => props.onRefreshHandoffs?.())
        .catch(() => {});
    }
    return true;
  }

  async function send(): Promise<void> {
    if (isClosed) return;
    // Gönderim anında aktif sesli dikteyi otomatik durdur (Mac v1.2.138 paritesi).
    if (listening) {
      stopVoiceDictation();
    }
    const trimmed = draft.trim().toLowerCase();
    if (trimmed === '/dinle' && composer.attachments.length === 0) {
      setSlashMenuOpen(false);
      setSlashDismissedDraft(null);
      setDraft('');
      toggleSpeakLatest();
      return;
    }
    if (trimmed === '/zen' && composer.attachments.length === 0) {
      setSlashMenuOpen(false);
      setSlashDismissedDraft(null);
      setDraft('');
      setZenMode((prev) => !prev);
      return;
    }
    if (trimmed === '/takim' && composer.attachments.length === 0) {
      setSlashMenuOpen(false);
      setSlashDismissedDraft(null);
      setDraft('');
      if (orchestraSession) {
        setActiveModal('team');
      } else {
        setConfigInitialTab('team');
        setActiveModal('config');
      }
      return;
    }
    if (trimmed === '/dongu' && composer.attachments.length === 0) {
      setSlashMenuOpen(false);
      setSlashDismissedDraft(null);
      setDraft('');
      setActiveModal('loops');
      return;
    }
    if (trimmed === '/gerisar' && composer.attachments.length === 0) {
      setSlashMenuOpen(false);
      setSlashDismissedDraft(null);
      setDraft('');
      setActiveModal('checkpoints');
      return;
    }
    // Ajan çalışırken mesaj ya çalışan tura girer (yönlendirebilen ajan) ya da sıraya; tur asla
    // durdurulmaz ve onay sorulmaz.
    const placement: PromptPlacement = workingPlacement(session);
    triggerHaptic('medium');
    setSlashMenuOpen(false);
    setSlashDismissedDraft(null);
    await sendWithOptionalHandoff(draft, true, placement);
  }

  function handleLoadOlder(): void {
    const el = scroller.current;
    if (el) {
      pendingScrollAnchorRef.current = {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      };
      stick.current = false;
    }
    void handle.loadOlder();
  }

  async function removeRemoteQueued(promptId: string): Promise<void> {
    if (busyRemoteQueueIds[promptId]) return;
    setBusyRemoteQueueIds((prev) => ({ ...prev, [promptId]: true }));
    try {
      unwrapResult(
        await props.api.call('conversations.acp.deleteQueuedPrompt', {
          conversationId: props.conversationId,
          id: promptId,
        })
      );
    } catch (cause) {
      setToastMsg({ tone: 'err', text: describeCallError(cause) });
    } finally {
      setBusyRemoteQueueIds((prev) => {
        const next = { ...prev };
        delete next[promptId];
        return next;
      });
    }
  }

  async function sendRemoteQueuedNow(promptId: string): Promise<void> {
    if (busyRemoteQueueIds[promptId]) return;
    setBusyRemoteQueueIds((prev) => ({ ...prev, [promptId]: true }));
    try {
      await handle.sendQueuedNow(promptId);
    } finally {
      setBusyRemoteQueueIds((prev) => {
        const next = { ...prev };
        delete next[promptId];
        return next;
      });
    }
  }

  function startInlineQueueEdit(id: string, text: string): void {
    triggerHaptic('light');
    setEditingQueueId(id);
    setEditingQueueText(text);
  }

  async function saveInlineQueueEdit(id: string): Promise<void> {
    const clean = editingQueueText.trim();
    if (!clean || savingQueueEdit) return;
    triggerHaptic('medium');
    setSavingQueueEdit(true);
    let fellBackToDraft = false;
    try {
      const ok = await handle.editQueuedPrompt(id, clean, {
        onFallbackToDraft: (fallbackText) => {
          fellBackToDraft = true;
          setDraft((prev) => (prev.trim() ? `${prev}\n\n${fallbackText}` : fallbackText));
          requestAnimationFrame(() => textareaRef.current?.focus());
        },
      });
      if (ok) {
        setEditingQueueId(null);
        setEditingQueueText('');
        setToastMsg({ tone: 'ok', text: 'Sıradaki mesaj güncellendi.' });
      } else if (fellBackToDraft) {
        setEditingQueueId(null);
        setEditingQueueText('');
        setToastMsg({
          tone: 'ok',
          text: 'Eski masaüstü yerinde düzenlemeyi desteklemiyor; mesaj taslağa aktarıldı.',
        });
      }
    } finally {
      setSavingQueueEdit(false);
    }
  }

  async function handleCompactContext(): Promise<void> {
    if (isClosed || compactingContext) return;
    triggerHaptic('medium');
    setCompactingContext(true);
    try {
      const hasCompactCmd = (props.config?.availableCommands ?? []).some(
        (cmd) => cmd.name.replace(/^\//, '').toLowerCase() === 'compact'
      );
      const compactText = hasCompactCmd
        ? '/compact'
        : 'Bağlamı sıkıştır: şu ana kadar yaptığımız işi, alınan kararları, değişen dosyaları ve kalan adımları kısa ve net maddelerle özetle.';
      const sent = await sendWithOptionalHandoff(compactText, false, workingPlacement(session));
      if (sent) {
        setActiveModal(null);
        setToastMsg({
          tone: 'ok',
          text: hasCompactCmd ? 'Bağlam sıkıştırma komutu gönderildi.' : 'Bağlam özetleme istendi.',
        });
      }
    } finally {
      setCompactingContext(false);
    }
  }

  async function handleRenameConversation(): Promise<void> {
    const clean = renameDraft.trim().slice(0, 200);
    if (!clean || renamingBusy) return;
    triggerHaptic('medium');
    setRenamingBusy(true);
    try {
      unwrapResult(
        await props.api.call('conversations.renameConversation', {
          conversationId: props.conversationId,
          name: clean,
        })
      );
      setLocalTitleOverride(clean);
      setRenamingOpen(false);
      props.onConversationsChanged?.();
      props.onRefreshHandoffs?.();
      setToastMsg({ tone: 'ok', text: 'Sohbet adı güncellendi.' });
    } catch (cause) {
      setToastMsg({
        tone: 'err',
        text: isUnsupportedProcedureError(cause)
          ? MAC_UPDATE_REQUIRED_NOTE
          : describeCallError(cause),
      });
    } finally {
      setRenamingBusy(false);
    }
  }

  async function handleMoveToProject(targetProject: ProjectView): Promise<void> {
    if (!props.taskId || movingProjectId) return;
    triggerHaptic('medium');
    setMovingProjectId(targetProject.id);
    try {
      unwrapResult(
        await props.api.call('tasks.moveTaskToProject', {
          taskId: props.taskId,
          toProjectId: targetProject.id,
          ...(displayTitle.trim() ? { chatTitle: displayTitle.trim().slice(0, 200) } : {}),
        })
      );
      setActiveModal(null);
      props.onConversationsChanged?.();
      props.onRefreshHandoffs?.();
      setToastMsg({ tone: 'ok', text: `Sohbet "${targetProject.name}" projesine taşındı.` });
      props.onSwitchConversation({
        name: 'chat',
        conversationId: props.conversationId,
        title: displayTitle,
        providerId: props.providerId,
        projectId: targetProject.id,
        projectName: targetProject.name,
        taskId: props.taskId,
        taskName: props.taskName ?? displayTitle,
        workspaceId: targetProject.repositoryWorkspaceId ?? undefined,
      });
    } catch (cause) {
      setToastMsg({
        tone: 'err',
        text: isUnsupportedProcedureError(cause)
          ? MAC_UPDATE_REQUIRED_NOTE
          : describeCallError(cause),
      });
    } finally {
      setMovingProjectId(null);
    }
  }

  function handleComposerKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key === 'Tab' && !event.shiftKey && activeGhostSuggestion && draft === '') {
      event.preventDefault();
      acceptGhostSuggestion();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      if (
        !isClosed &&
        (draft.trim() !== '' ||
          composer.attachments.length > 0 ||
          (composer.files?.length ?? 0) > 0 ||
          linkedChats.length > 0 ||
          linkedIssues.length > 0)
      ) {
        void send();
      }
      return;
    }
    if (event.key === 'Escape') {
      if (showSlashPopover) {
        event.preventDefault();
        setSlashMenuOpen(false);
        setSlashDismissedDraft(draft);
      } else if (canCancel && !isCancelling) {
        event.preventDefault();
        triggerHaptic('warning');
        void handle.cancel();
      }
    }
  }

  function handleTextareaFocus(): void {
    if (!stick.current) return;
    const align = () => {
      if (scroller.current && stick.current) {
        scroller.current.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' });
      }
    };
    requestAnimationFrame(align);
    setTimeout(align, 180);
  }

  async function copyTranscriptMarkdown(): Promise<void> {
    const md = formatTranscriptMarkdown(view.entries, props.title, props.providerLabel);
    if (!md) {
      setToastMsg({ tone: 'err', text: 'Kopyalanacak mesaj bulunamadı.' });
      return;
    }
    try {
      await navigator.clipboard.writeText(md);
      setToastMsg({ tone: 'ok', text: 'Sohbet Markdown olarak kopyalandı.' });
    } catch {
      setToastMsg({ tone: 'err', text: 'Panoya kopyalama izin verilmedi.' });
    }
  }

  async function continueHandoff(): Promise<void> {
    if (continuingHandoff) return;
    setContinuingHandoff(true);
    try {
      await sendWithOptionalHandoff(CONTINUE_HANDOFF_PROMPT, false);
    } finally {
      setContinuingHandoff(false);
    }
  }

  function scrollToBottom(): void {
    const el = scroller.current;
    if (!el) return;
    stick.current = true;
    setShowScrollBtn(false);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }

  async function handleOptionChange(key: ConfigOptionKey, value: string): Promise<boolean> {
    const prevValue = optimisticConfig[key];
    setOptimisticConfig((prev) => ({ ...prev, [key]: value }));
    try {
      unwrapResult(
        await props.api.call('conversations.acp.setOption', {
          conversationId: props.conversationId,
          key,
          value,
        })
      );
      setToastMsg({ tone: 'ok', text: 'Oturum seçeneği güncellendi.' });
      return true;
    } catch (cause) {
      setOptimisticConfig((prev) => {
        const next = { ...prev };
        if (prevValue !== undefined) next[key] = prevValue;
        else delete next[key];
        return next;
      });
      setToastMsg({ tone: 'err', text: describeCallError(cause) });
      return false;
    }
  }

  const chatTabs = props.siblingConversations.filter((c) => c.chatCapable);
  const sourceSibling = props.handoffRecord
    ? props.siblingConversations.find(
        (c) => c.id === props.handoffRecord?.sourceConversationId && c.chatCapable
      )
    : undefined;
  const cleanSearch = searchQuery.trim().toLocaleLowerCase('tr');
  const visibleEntries = useMemo(() => {
    if (!zenMode) return view.entries;
    return view.entries.filter(
      (entry) =>
        entry.kind === 'message' ||
        entry.kind === 'notice' ||
        collectWidgetsFromEntry(entry).length > 0
    );
  }, [view.entries, zenMode]);

  const searchMatchIds = useMemo(() => {
    if (!cleanSearch) return [];
    const ids: string[] = [];
    for (const entry of visibleEntries) {
      let matched = false;
      if (entry.kind === 'message') {
        matched = entry.text.toLocaleLowerCase('tr').includes(cleanSearch);
      } else if (entry.kind === 'thinking') {
        matched = entry.text.toLocaleLowerCase('tr').includes(cleanSearch);
      } else if (entry.kind === 'plan') {
        matched = entry.text.toLocaleLowerCase('tr').includes(cleanSearch);
      } else if (entry.kind === 'tool') {
        matched =
          entry.title.toLocaleLowerCase('tr').includes(cleanSearch) ||
          (entry.detail?.toLocaleLowerCase('tr').includes(cleanSearch) ?? false) ||
          (entry.output?.toLocaleLowerCase('tr').includes(cleanSearch) ?? false);
      } else {
        matched = entry.text.toLocaleLowerCase('tr').includes(cleanSearch);
      }
      if (matched) ids.push(entry.id);
    }
    return ids;
  }, [visibleEntries, cleanSearch]);

  const searchMatchSet = useMemo(() => new Set(searchMatchIds), [searchMatchIds]);
  const safeMatchIdx =
    searchMatchIds.length > 0 ? Math.min(matchIdx, searchMatchIds.length - 1) : 0;
  const activeMatchId = searchMatchIds[safeMatchIdx] ?? null;

  useEffect(() => {
    if (!activeMatchId || !scroller.current) return;
    const escaped = activeMatchId.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const node = scroller.current.querySelector<HTMLElement>(`[data-entry-id="${escaped}"]`);
    if (node) {
      stick.current = false;
      node.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [activeMatchId]);

  const jumpSearchMatch = useCallback(
    (delta: number) => {
      if (searchMatchIds.length === 0) return;
      triggerHaptic('light');
      setMatchIdx((prev) => {
        const len = searchMatchIds.length;
        const base = Math.min(prev, len - 1);
        return (base + delta + len) % len;
      });
    },
    [searchMatchIds.length]
  );

  const foldedRows = useMemo(() => {
    const folded = foldMobileEntries(visibleEntries, {
      isWorking,
      searchActive: Boolean(cleanSearch),
      expandedFoldIds,
    });
    return positionActivePlanRows(folded, isWorking && !cleanSearch);
  }, [visibleEntries, isWorking, cleanSearch, expandedFoldIds]);

  const hasInlinePlan = useMemo(
    () => view.entries.some((entry) => entry.kind === 'plan' && entry.entries.length > 0),
    [view.entries]
  );

  const showLiveWorkingRow = useMemo(
    () => liveWorkingActive && shouldShowMobileWorkingIndicator(visibleEntries, true),
    [liveWorkingActive, visibleEntries]
  );

  const resolvedTurnStartedAt = useMemo(
    () => extractActiveTurnStartedAt(visibleEntries, session?.activity),
    [visibleEntries, session?.activity]
  );
  const liveTurnStartedAt = resolvedTurnStartedAt ?? fallbackTurnStartRef.current;

  const stopReasonText = !isWorking ? stopReasonBannerText(session?.lastStopReason) : null;
  const stopReasonKey = stopReasonText
    ? `${session?.historyRevision ?? 0}:${view.entries.length}:${session?.lastStopReason}`
    : null;

  // Aktif Ajan Takımı (Orkestra) oturumunu sorgula ve çalışırken/panel açıkken 4 sn'de bir yenile.
  const orchestraSupportedRef = useRef(true);
  useEffect(() => {
    orchestraSupportedRef.current = true;
    setOrchestraSession(null);
  }, [props.conversationId]);

  useEffect(() => {
    if (!orchestraSupportedRef.current) return;
    let active = true;
    const fetchOrchestra = () => {
      void props.api
        .call('conversations.orchestra.get', { conversationId: props.conversationId })
        .then((raw) => {
          if (!active) return;
          setOrchestraSession(mapOrchestraSession(unwrapResult(raw)));
        })
        .catch((cause) => {
          if (isUnsupportedProcedureError(cause)) {
            orchestraSupportedRef.current = false;
          }
        });
    };
    fetchOrchestra();
    if (!isWorking && activeModal !== 'team') {
      return () => {
        active = false;
      };
    }
    const timer = setInterval(fetchOrchestra, 4_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [props.api, props.conversationId, isWorking, activeModal, orchestraTick]);

  // Açılışta bu sohbetteki aktif döngü sayısını sessizce al.
  useEffect(() => {
    let active = true;
    setActiveLoopsCount(0);
    void props.api
      .call('conversations.loops.list', { conversationId: props.conversationId })
      .then((raw) => {
        if (!active) return;
        const list = mapConversationLoops(unwrapResult(raw));
        setActiveLoopsCount(list.filter((l) => l.status === 'active').length);
      })
      .catch(() => {
        // Eski Mac'te sessizce yoksay.
      });
    return () => {
      active = false;
    };
  }, [props.api, props.conversationId]);

  const activateTeamInPlace = useCallback(
    async (draftCfg: AgentTeamDraftState): Promise<boolean> => {
      if (!props.projectId || !props.taskId) return false;
      try {
        const settings = buildOrchestraSettings(draftCfg.blueprint, props.catalogAgents, {
          maxParallel: draftCfg.maxParallel,
          isolateWorktrees: draftCfg.isolateWorktrees,
          autoApproveWorkers: draftCfg.autoApproveWorkers,
        });
        unwrapResult(
          await props.api.call('conversations.orchestra.register', {
            conversationId: props.conversationId,
            projectId: props.projectId,
            taskId: props.taskId,
            settings,
          })
        );
        setOrchestraTick((v) => v + 1);
        setToastMsg({ tone: 'ok', text: `${draftCfg.blueprint.presetName} etkinleştirildi.` });
        return true;
      } catch (cause) {
        setToastMsg({
          tone: 'err',
          text: isUnsupportedProcedureError(cause)
            ? MAC_UPDATE_REQUIRED_NOTE
            : describeCallError(cause),
        });
        return false;
      }
    },
    [props.api, props.conversationId, props.projectId, props.taskId, props.catalogAgents]
  );

  const openNewTabWithTeam = useCallback(
    async (draftCfg: AgentTeamDraftState): Promise<boolean> => {
      if (!props.projectId || !props.taskId) return false;
      const newId = newUuid();
      const leadProvider = draftCfg.blueprint.lead.providerId;
      const title = `${draftCfg.blueprint.presetName}`;
      try {
        unwrapResult(
          await props.api.call('conversations.createConversation', {
            id: newId,
            projectId: props.projectId,
            taskId: props.taskId,
            provider: leadProvider,
            title,
            type: 'acp',
          })
        );
        const settings = buildOrchestraSettings(draftCfg.blueprint, props.catalogAgents, {
          maxParallel: draftCfg.maxParallel,
          isolateWorktrees: draftCfg.isolateWorktrees,
          autoApproveWorkers: draftCfg.autoApproveWorkers,
        });
        unwrapResult(
          await props.api.call('conversations.orchestra.register', {
            conversationId: newId,
            projectId: props.projectId,
            taskId: props.taskId,
            settings,
          })
        );
        props.onRefreshHandoffs?.();
        props.onSwitchConversation({
          name: 'chat',
          conversationId: newId,
          title,
          providerId: leadProvider,
          projectId: props.projectId,
          projectName: props.projectName,
          taskId: props.taskId,
          taskName: props.taskName,
          workspaceId: props.workspaceId,
        });
        return true;
      } catch (cause) {
        setToastMsg({
          tone: 'err',
          text: isUnsupportedProcedureError(cause)
            ? MAC_UPDATE_REQUIRED_NOTE
            : describeCallError(cause),
        });
        return false;
      }
    },
    [props]
  );

  function cyclePermissionMode(): void {
    const opts = props.config?.modeOptions ?? [];
    if (opts.length <= 1) {
      setConfigInitialTab('model');
      setActiveModal('config');
      return;
    }
    const currentId = optimisticConfig.mode ?? props.config?.currentModeId ?? opts[0]?.id;
    const idx = opts.findIndex((o) => o.id === currentId);
    const next = opts[(idx + 1) % opts.length];
    if (next) {
      triggerHaptic('light');
      void handleOptionChange('mode', next.id);
    }
  }

  const allSlashCommands = useMemo(() => {
    const providerCmds: SlashCommandItem[] = (props.config?.availableCommands ?? []).map((cmd) => {
      const normalized = cmd.name.startsWith('/') ? cmd.name : `/${cmd.name}`;
      return {
        cmd: normalized,
        label: cmd.description || cmd.inputHint || 'Oturum komutu',
        text: `${normalized} `,
      };
    });
    const skillCmds: SlashCommandItem[] = props.remoteSkills.map((skill) => {
      const normalized = skill.name.startsWith('/') ? skill.name : `/${skill.name}`;
      return {
        cmd: normalized,
        label: skill.description || (skill.group ? `Beceri · ${skill.group}` : 'Mac becerisi'),
        text: `${normalized} `,
      };
    });
    const templateCmds: SlashCommandItem[] = promptTemplates.map((tpl) => ({
      cmd: slugifyTemplateCmd(tpl.title),
      label: `Şablon · ${tpl.title}`,
      text: tpl.prompt,
    }));
    const seen = new Set<string>();
    const merged: SlashCommandItem[] = [];
    for (const item of [...SLASH_COMMANDS, ...providerCmds, ...skillCmds, ...templateCmds]) {
      const key = item.cmd.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
    return merged;
  }, [props.config?.availableCommands, props.remoteSkills, promptTemplates]);

  const matchingSlashCommands = useMemo(() => {
    const trimmed = draft.trim().toLowerCase();
    if (!trimmed.startsWith('/')) return allSlashCommands;
    return allSlashCommands.filter(
      (item) =>
        item.cmd.toLowerCase().startsWith(trimmed) ||
        item.label.toLowerCase().includes(trimmed.slice(1))
    );
  }, [draft, allSlashCommands]);

  const showSlashPopover =
    slashMenuOpen ||
    (draft.startsWith('/') &&
      !draft.includes(' ') &&
      slashDismissedDraft !== draft &&
      matchingSlashCommands.length > 0);

  const attachedFiles = composer.files ?? [];
  const hasDraftContent =
    draft.trim() !== '' ||
    composer.attachments.length > 0 ||
    attachedFiles.length > 0 ||
    linkedChats.length > 0 ||
    linkedIssues.length > 0;
  const movableProjects = useMemo(
    () =>
      props.projects.filter((p) => p.id !== props.projectId && !isFreeChatProjectId(p.id)),
    [props.projects, props.projectId]
  );
  const linkableConversations = useMemo(() => {
    const source =
      props.allConversations.some((c) => c.chatCapable && c.id !== props.conversationId)
        ? props.allConversations
        : (lazyConversations ?? props.allConversations);
    const q = linkChatFilter.trim().toLocaleLowerCase('tr');
    return source.filter((c) => {
      if (!c.chatCapable || c.id === props.conversationId) return false;
      if (!q) return true;
      return (
        c.title.toLocaleLowerCase('tr').includes(q) ||
        providerDisplayName(c.providerId, props.agentNames).toLocaleLowerCase('tr').includes(q)
      );
    });
  }, [props.allConversations, lazyConversations, props.conversationId, linkChatFilter, props.agentNames]);
  const latestAssistantArtifact = useMemo<QuickShareArtifact | null>(() => {
    for (let i = view.entries.length - 1; i >= 0; i -= 1) {
      const entry = view.entries[i];
      if (entry?.kind === 'message' && entry.role === 'assistant' && entry.text.trim()) {
        return {
          name: `${displayTitle || 'Sohbet'} — Son yanıt`,
          content: entry.text.trim(),
          entry: 'yanit.md',
        };
      }
    }
    return null;
  }, [view.entries, displayTitle]);
  const showStop = canCancel || isCancelling;
  const modelChipText = [effectiveModelLabel || props.providerLabel, effectiveEffortLabel]
    .filter(Boolean)
    .join(' · ');
  const configSummary = [
    effectiveModelLabel,
    effectiveEffortLabel,
    effectivePermissionModeLabel,
    effectiveCollaborationModeLabel !== effectivePermissionModeLabel
      ? effectiveCollaborationModeLabel
      : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const quotaWindow = activeProviderUsage?.windows.reduce<
    (typeof activeProviderUsage.windows)[number] | null
  >((worst, w) => (!worst || w.usedPercent > worst.usedPercent ? w : worst), null);
  const quotaReset = quotaWindow ? formatResetCountdown(quotaWindow.resetsAt) : null;
  const contextWarn = props.usage !== null && props.usage.percent >= 85;
  const canExportMarkdown = view.entries.some((e) => e.kind === 'message' && e.text.trim() !== '');
  const unauthenticated = props.accounts.some(
    (a) => a.providerId === props.providerId && a.auth === 'unauthenticated'
  );

  function closeModal(): void {
    setActiveModal(null);
  }

  function openHandoff(itemId?: string, targetProvider?: string): void {
    setForkOriginItemId(itemId);
    setHandoffTargetProvider(targetProvider);
    setActiveModal('handoff');
  }

  function switchToSibling(conv: ConversationView): void {
    triggerHaptic('light');
    setActiveModal(null);
    props.onSwitchConversation({
      name: 'chat',
      conversationId: conv.id,
      title: conv.title,
      providerId: conv.providerId,
      projectId: props.projectId,
      projectName: props.projectName,
      taskId: props.taskId,
      taskName: props.taskName,
      workspaceId: props.workspaceId,
    });
  }

  const headerSubtitle = (
    <>
      {headerStatus ? (
        <span className={`cv-head-status is-${headerStatus.dot ?? 'muted'}`}>
          {headerStatus.dot ? <StatusDot status={headerStatus.dot} /> : null}
          {headerStatus.text}
        </span>
      ) : null}
      <span className="cv-head-meta">
        {[props.providerLabel, props.projectName].filter(Boolean).join(' · ')}
      </span>
    </>
  );

  const diffBadgeText = useMemo(() => {
    const stat = props.workspaceStat;
    if (!stat) return null;
    if (stat.files > 0) return String(stat.files);
    if (stat.additions > 0 || stat.deletions > 0) return `+${stat.additions}`;
    return null;
  }, [props.workspaceStat]);

  const diffStatSummary = useMemo(() => {
    const stat = props.workspaceStat;
    if (!stat) return 'Değişen dosyalar ve diff';
    const parts: string[] = [];
    if (stat.files > 0) parts.push(`${stat.files} dosya`);
    if (stat.additions > 0 || stat.deletions > 0) {
      parts.push(`+${stat.additions} -${stat.deletions}`);
    }
    return parts.join(' · ') || 'Değişen dosyalar ve diff';
  }, [props.workspaceStat]);

  const speakerLabel = activePlayback
    ? activePlayback.status === 'loading'
      ? 'Ses hazırlanıyor (iptal et)'
      : activePlayback.status === 'paused'
        ? 'Sesli okumaya devam et'
        : 'Sesli okumayı duraklat'
    : 'Son asistan özetini sesli dinle';

  const switcherChats = useMemo(() => {
    const projectMap = new Map(props.projects.map((p) => [p.id, p]));
    const others = props.allConversations.filter(
      (c) => c.chatCapable && c.id !== props.conversationId
    );
    const live: { conv: ConversationView; status: ReturnType<typeof conversationStatus>; projectName?: string }[] = [];
    const recent: { conv: ConversationView; status: ReturnType<typeof conversationStatus>; projectName?: string }[] = [];
    for (const conv of others) {
      const st = conversationStatus(conv, props.sessions[conv.id]);
      const entry = { conv, status: st, projectName: projectMap.get(conv.projectId)?.name };
      if (isAttentionStatus(st) || st === 'working') {
        live.push(entry);
      } else {
        recent.push(entry);
      }
    }
    return { live, recent: recent.slice(0, 8) };
  }, [props.allConversations, props.projects, props.sessions, props.conversationId]);

  const activeTeamWorkerCount = useMemo(
    () => (orchestraSession ? orchestraSession.workers.filter((w) => isWorkerActive(w.status)).length : 0),
    [orchestraSession]
  );

  function switchToAnyConversation(conv: ConversationView): void {
    triggerHaptic('light');
    setActiveModal(null);
    const project = props.projects.find((p) => p.id === conv.projectId);
    props.onSwitchConversation({
      name: 'chat',
      conversationId: conv.id,
      title: conv.title,
      providerId: conv.providerId,
      projectId: conv.projectId,
      projectName: project?.name,
      taskId: conv.taskId,
      taskName: conv.taskName ?? conv.title,
      workspaceId: project?.repositoryWorkspaceId ?? undefined,
    });
  }

  return (
    <main className="sv-screen cv-screen">
      <TopBar
        title={
          <span className="cv-title-btn-inner">
            <span>{displayTitle}</span>
            <ChevronDownIcon size={15} className="cv-title-chev" />
          </span>
        }
        subtitle={headerSubtitle}
        onBack={props.back}
        onTitleClick={() => setActiveModal('switcher')}
        titleLabel="Hızlı sohbet geçişini aç"
        scrolled={headerScrolled}
        trailing={
          <>
            <IconButton
              label={speakerLabel}
              active={Boolean(activePlayback)}
              disabled={!activePlayback && !latestSummary}
              onClick={toggleSpeakLatest}
            >
              {activePlayback?.status === 'loading' ? (
                <span className="spinner xs" aria-hidden="true" />
              ) : activePlayback?.status === 'playing' ? (
                <PauseIcon size={19} />
              ) : activePlayback?.status === 'paused' ? (
                <PlayIcon size={19} />
              ) : (
                <VolumeIcon size={20} />
              )}
            </IconButton>
            {props.workspaceId ? (
              <IconButton
                label={
                  props.workspaceStat
                    ? `Değişiklikleri incele (${diffStatSummary})`
                    : 'Değişiklikleri incele'
                }
                onClick={() => setActiveModal('diff')}
              >
                <FileCodeIcon size={21} />
                {diffBadgeText ? (
                  <span className="cv-diff-badge" aria-hidden="true">
                    {diffBadgeText}
                  </span>
                ) : null}
              </IconButton>
            ) : null}
            <IconButton
              label="Sohbet seçenekleri"
              badge={runningSubagents.length > 0 ? runningSubagents.length : undefined}
              onClick={() => setActiveModal('options')}
            >
              <MoreHorizontalIcon size={22} />
            </IconButton>
          </>
        }
      />

      {searchOpen ? (
        <div className="cv-search-wrap">
          <div className="sv-search cv-search">
            <SearchIcon size={17} />
            <input
              type="search"
              value={searchQuery}
              autoFocus
              placeholder="Bu sohbette ara…"
              aria-label="Bu sohbette ara"
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setMatchIdx(0);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  jumpSearchMatch(e.shiftKey ? -1 : 1);
                }
              }}
            />
            {cleanSearch ? (
              <div className="cv-search-nav">
                <span className="cv-search-count">
                  {searchMatchIds.length > 0
                    ? `${safeMatchIdx + 1}/${searchMatchIds.length}`
                    : '0/0'}
                </span>
                <button
                  type="button"
                  className="cv-search-btn"
                  disabled={searchMatchIds.length === 0}
                  aria-label="Önceki eşleşme"
                  onClick={() => jumpSearchMatch(-1)}
                >
                  <ChevronUpIcon size={16} />
                </button>
                <button
                  type="button"
                  className="cv-search-btn"
                  disabled={searchMatchIds.length === 0}
                  aria-label="Sonraki eşleşme"
                  onClick={() => jumpSearchMatch(1)}
                >
                  <ChevronDownIcon size={16} />
                </button>
              </div>
            ) : null}
            <IconButton
              label="Aramayı kapat"
              onClick={() => {
                setSearchOpen(false);
                setSearchQuery('');
                setMatchIdx(0);
              }}
            >
              <XIcon size={18} />
            </IconButton>
          </div>
        </div>
      ) : null}

      {orchestraSession ? (
        <button
          type="button"
          className="team-bar"
          onClick={() => {
            triggerHaptic('light');
            setActiveModal('team');
          }}
        >
          <span className="team-bar-icon">
            <AgentTeamIcon size={16} />
          </span>
          <span className="team-bar-main">
            <strong>{orchestraSession.blueprint?.presetName || 'Ajan Takımı'}</strong>
            <span>
              {stageLabel(orchestraSession.teamState?.stage ?? 'planning')} ·{' '}
              {activeTeamWorkerCount > 0
                ? `${activeTeamWorkerCount} aktif işçi`
                : `${orchestraSession.workers.length} işçi`}
            </span>
          </span>
          {orchestraSession.teamState && orchestraSession.teamState.verifierStatus !== 'standby' ? (
            <span className={`team-bar-badge is-${orchestraSession.teamState.verifierStatus}`}>
              {verifierStatusLabel(orchestraSession.teamState.verifierStatus)}
            </span>
          ) : (
            <ChevronRightIcon size={16} />
          )}
        </button>
      ) : null}

      {runningSubagents.length > 0 ? (
        <div className="cv-agents-strip" role="region" aria-label="Çalışan alt ajanlar">
          {runningSubagents.map((agent) => {
            const latestAct = agent.activities[agent.activities.length - 1];
            const actText = latestAct?.title?.trim() || agent.role || 'Çalışıyor…';
            const canStop = UUID_RE.test(agent.agentId);
            const stopping = Boolean(cancellingStripAgentIds[agent.agentId]);
            return (
              <div
                key={agent.toolCallId || agent.agentId}
                className="cv-agent-chip is-running"
              >
                <button
                  type="button"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    minWidth: 0,
                    padding: 0,
                    border: 0,
                    background: 'transparent',
                    color: 'inherit',
                    font: 'inherit',
                  }}
                  onClick={() => {
                    triggerHaptic('light');
                    setActiveModal('subagents');
                  }}
                >
                  <span className="spinner xs" aria-hidden="true" />
                  <span style={{ flex: 'none' }}>{agent.name}</span>
                  <span
                    style={{
                      opacity: 0.72,
                      fontWeight: 500,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {actText}
                  </span>
                  <span style={{ flex: 'none', opacity: 0.65, fontVariantNumeric: 'tabular-nums' }}>
                    {formatElapsed(agent.startedAt, agent.completedAt, stripNow)}
                  </span>
                </button>
                {canStop ? (
                  <button
                    type="button"
                    className="cv-agent-stop"
                    disabled={stopping}
                    aria-label={`${agent.name} ajanını durdur`}
                    title="Alt ajanı durdur"
                    onClick={() => void stopStripAgent(agent)}
                  >
                    {stopping ? (
                      <span className="spinner xs" aria-hidden="true" />
                    ) : (
                      <SquareStopIcon size={12} />
                    )}
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {zenMode ? (
        <div className="cv-zen-banner" role="status">
          <EyeOffIcon size={14} />
          <span>Odak kipi açık · Araçlar ve düşünceler gizli</span>
          <button
            type="button"
            className="cv-link-btn"
            onClick={() => {
              triggerHaptic('light');
              setZenMode(false);
            }}
          >
            Kapat
          </button>
        </div>
      ) : null}

      <div className="cv-stage">
        {view.fromCache && view.syncing ? (
          <div className="cv-sync" role="status" aria-live="polite">
            <span className="spinner xs" aria-hidden="true" />
            <span>Eşitleniyor…</span>
          </div>
        ) : null}

        {toastMsg ? (
          <div
            className={`cv-toast ${toastMsg.tone === 'err' ? 'is-err' : 'is-ok'}`}
            role="status"
            aria-live="polite"
          >
            <span className="cv-toast-icon" aria-hidden="true">
              {toastMsg.tone === 'err' ? <AlertCircleIcon size={17} /> : <CheckIcon size={17} />}
            </span>
            <span className="cv-toast-text">{toastMsg.text}</span>
            <button
              type="button"
              className="cv-toast-close"
              onClick={() => setToastMsg(null)}
              aria-label="Bildirimi kapat"
            >
              <XIcon size={16} />
            </button>
          </div>
        ) : null}

        <div
          className="cv-transcript"
          ref={scroller}
          onScroll={(event) => {
            const el = event.currentTarget;
            const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
            stick.current = atBottom;
            setShowScrollBtn(!atBottom);
            const scrolledNow = el.scrollTop > 4;
            setHeaderScrolled((prev) => (prev === scrolledNow ? prev : scrolledNow));
          }}
        >
          {view.phase === 'loading' ? <Loading label="Sohbet yükleniyor…" /> : null}
          {view.phase === 'error' ? (
            <div className="cv-error-box">
              <ErrorNote message={view.error} />
              <Button
                variant="primary"
                leading={<RefreshIcon size={16} />}
                onClick={() => {
                  triggerHaptic('light');
                  props.onRetry();
                }}
              >
                Tekrar dene
              </Button>
            </div>
          ) : null}

          {view.phase === 'ready' && pendingHandoffContext ? (
            <div className="cv-handoff-card">
              <div className="cv-handoff-head">
                <GitBranchIcon size={17} />
                <strong>{describeHandoffLineage(pendingHandoffContext)}</strong>
              </div>
              <p className="cv-handoff-desc">
                Önceki konuşmanın özeti (
                {pendingHandoffContext.context.length.toLocaleString('tr-TR')} karakter) ilk
                mesajınızla birlikte gönderilecek.
              </p>
              {pendingHandoffContext.mode === 'handoff' ? (
                <Button
                  variant="primary"
                  block
                  busy={continuingHandoff}
                  leading={<SparklesIcon size={16} />}
                  onClick={() => void continueHandoff()}
                >
                  {continuingHandoff ? 'Gönderiliyor…' : 'Kaldığı yerden devam et'}
                </Button>
              ) : null}
            </div>
          ) : null}

          {view.phase === 'ready' &&
          view.entries.length === 0 &&
          view.pending.length === 0 &&
          remoteQueuedPrompts.length === 0 &&
          !isWorking &&
          !pendingHandoffContext ? (
            <div className="cv-empty">
              <ProviderAvatar providerId={props.providerId} size="lg" names={props.agentNames} />
              <h2 className="cv-empty-title">{props.providerLabel} hazır</h2>
              <p className="cv-empty-sub">
                {props.projectName
                  ? `${props.projectName} çalışma alanında doğrudan görev verebilirsin.`
                  : 'Ne üzerinde çalışmak istediğini yaz veya aşağıdan bir hızlı başlangıç seç.'}
              </p>
              <div className="sv-list cv-empty-list">
                {EMPTY_STARTERS.map((starter) => (
                  <Row
                    key={starter.label}
                    leading={
                      <span className="cv-row-icon is-accent">
                        <SparklesIcon size={17} />
                      </span>
                    }
                    title={starter.label}
                    chevron
                    onClick={() => {
                      if (starter.prompt.endsWith(': ')) {
                        setDraft(starter.prompt);
                        requestAnimationFrame(() => textareaRef.current?.focus());
                      } else {
                        void sendWithOptionalHandoff(starter.prompt, false, 'auto');
                      }
                    }}
                  />
                ))}
              </div>
            </div>
          ) : null}

          {view.hasOlder && !cleanSearch ? (
            <Button
              variant="ghost"
              size="sm"
              className="cv-load-older"
              disabled={view.loadingOlder}
              onClick={handleLoadOlder}
            >
              {view.loadingOlder ? 'Yükleniyor…' : 'Daha eski mesajları yükle'}
            </Button>
          ) : null}

          {cleanSearch && searchMatchIds.length === 0 ? (
            <p className="cv-notice is-info">"{searchQuery.trim()}" için eşleşen mesaj yok.</p>
          ) : null}

          {foldedRows.map((row) =>
            row.kind === 'turn-fold' ? (
              <div key={row.id}>
                <button
                  type="button"
                  className={`cv-fold${row.expanded ? ' is-open' : ''}`}
                  aria-expanded={row.expanded}
                  onClick={() => {
                    triggerHaptic('light');
                    setExpandedFoldIds((prev) => {
                      const next = new Set(prev);
                      if (next.has(row.id)) next.delete(row.id);
                      else next.add(row.id);
                      return next;
                    });
                  }}
                >
                  <span className="cv-fold-line" aria-hidden="true" />
                  <span className="cv-fold-label">{row.label}</span>
                  <ChevronDownIcon size={15} className="cv-fold-chev" />
                  <span className="cv-fold-line" aria-hidden="true" />
                </button>
                {!row.expanded
                  ? row.hiddenEntries
                      .flatMap((hidden) => collectWidgetsFromEntry(hidden))
                      .map((widget) => <ChatWidgetCard key={`fw:${widget.id}`} widget={widget} />)
                  : null}
              </div>
            ) : (
              <div
                key={row.entry.id}
                data-entry-id={row.entry.id}
                className={
                  searchMatchSet.has(row.entry.id)
                    ? `cv-match-highlight${activeMatchId === row.entry.id ? ' is-current' : ''}`
                    : undefined
                }
              >
                <Entry
                  api={props.api}
                  conversationId={props.conversationId}
                  entry={row.entry}
                  speakingState={
                    activePlayback && activePlayback.messageId === row.entry.id
                      ? activePlayback.status
                      : null
                  }
                  onSpeakMessage={toggleSpeakMessage}
                  onReusePrompt={(text) => {
                    triggerHaptic('light');
                    setDraft(text);
                    requestAnimationFrame(() => textareaRef.current?.focus());
                  }}
                  onForkFromHere={
                    props.projectId && props.taskId
                      ? (itemId) => {
                          triggerHaptic('light');
                          openHandoff(itemId);
                        }
                      : undefined
                  }
                />
              </div>
            )
          )}

          {view.pending.map((item) => {
            const isEditingThis = editingQueueId === item.promptId;
            return (
              <div key={item.promptId} className="cv-user is-pending">
                {item.attachments?.length || item.files?.length ? (
                  <div className="cv-user-atts">
                    {item.attachments?.map((image, index) => (
                      <img
                        key={`img-${index}`}
                        src={`data:${image.mimeType};base64,${image.data}`}
                        alt={image.name}
                        className="cv-user-thumb"
                      />
                    ))}
                    {item.files?.map((file, index) => (
                      <span key={`file-${index}`} className="cv-tag">
                        <PaperclipIcon size={12} />
                        <span>{file.name}</span>
                      </span>
                    ))}
                  </div>
                ) : null}
                {isEditingThis ? (
                  <div
                    className="cv-bubble"
                    style={{
                      width: '100%',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                    }}
                  >
                    <textarea
                      className="sv-field"
                      rows={2}
                      value={editingQueueText}
                      disabled={savingQueueEdit}
                      aria-label="Sıradaki mesajı düzenle"
                      onChange={(event) => setEditingQueueText(event.target.value)}
                    />
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={savingQueueEdit}
                        onClick={() => {
                          setEditingQueueId(null);
                          setEditingQueueText('');
                        }}
                      >
                        Vazgeç
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        busy={savingQueueEdit}
                        disabled={!editingQueueText.trim()}
                        onClick={() => void saveInlineQueueEdit(item.promptId)}
                      >
                        Kaydet
                      </Button>
                    </div>
                  </div>
                ) : item.text ? (
                  <div className="cv-bubble">
                    <p className="cv-bubble-text">{item.text}</p>
                  </div>
                ) : null}
                <div className={`cv-pending-meta${item.state === 'failed' ? ' is-failed' : ''}`}>
                  {item.state === 'failed' ? (
                    <>
                      <span className="cv-pending-state">{item.error ?? 'Gönderilemedi'}</span>
                      <button
                        type="button"
                        className="cv-link-btn"
                        onClick={() => void handle.retry(item.promptId)}
                      >
                        Tekrar dene
                      </button>
                      <button
                        type="button"
                        className="cv-link-btn"
                        onClick={() => handle.dismissPending(item.promptId)}
                      >
                        Sil
                      </button>
                    </>
                  ) : item.state === 'queued' ? (
                    <>
                      <span className="cv-pending-state">
                        <ClockIcon size={13} />
                        Sırada · tur bitince gönderilir
                      </span>
                      {(() => {
                        const reason = queueReasonText(
                          session?.queueReasons[item.promptId],
                          props.providerLabel
                        );
                        return reason ? <span className="cv-pending-reason">{reason}</span> : null;
                      })()}
                      <span className="cv-pending-actions">
                        {item.attachments?.length || item.files?.length || isEditingThis ? null : (
                          <button
                            type="button"
                            className="cv-link-btn"
                            onClick={() => startInlineQueueEdit(item.promptId, item.text)}
                          >
                            Düzenle
                          </button>
                        )}
                        <button
                          type="button"
                          className="cv-link-btn"
                          onClick={() => void handle.removeQueued(item.promptId)}
                        >
                          Sil
                        </button>
                        <button
                          type="button"
                          className="cv-link-btn is-accent"
                          title="Çalışan turu durdurur ve bu mesajı hemen gönderir"
                          onClick={() => void handle.sendQueuedNow(item.promptId)}
                        >
                          Şimdi gönder
                        </button>
                      </span>
                    </>
                  ) : item.state === 'waiting' ? (
                    <>
                      <span className="cv-pending-state">
                        Bağlantı bekleniyor · bağlanınca gönderilir
                      </span>
                      <span className="cv-pending-actions">
                        {item.attachments?.length || item.files?.length || isEditingThis ? null : (
                          <button
                            type="button"
                            className="cv-link-btn"
                            onClick={() => startInlineQueueEdit(item.promptId, item.text)}
                          >
                            Düzenle
                          </button>
                        )}
                        <button
                          type="button"
                          className="cv-link-btn"
                          onClick={() => void handle.removeQueued(item.promptId)}
                        >
                          Sil
                        </button>
                      </span>
                    </>
                  ) : (
                    <span className="cv-pending-state">
                      {item.state === 'delivered' ? 'Teslim edildi' : 'Gönderiliyor…'}
                    </span>
                  )}
                </div>
              </div>
            );
          })}

          {remoteQueuedPrompts.map((item) => {
            const busy = Boolean(busyRemoteQueueIds[item.id]);
            const isEditingThis = editingQueueId === item.id;
            const reason = queueReasonText(
              item.queueReason ?? session?.queueReasons[item.id],
              props.providerLabel
            );
            return (
              <div key={`remote-q:${item.id}`} className="cv-user is-pending">
                {isEditingThis ? (
                  <div
                    className="cv-bubble"
                    style={{
                      width: '100%',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                    }}
                  >
                    <textarea
                      className="sv-field"
                      rows={2}
                      value={editingQueueText}
                      disabled={savingQueueEdit}
                      aria-label="Sıradaki mesajı düzenle"
                      onChange={(event) => setEditingQueueText(event.target.value)}
                    />
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={savingQueueEdit}
                        onClick={() => {
                          setEditingQueueId(null);
                          setEditingQueueText('');
                        }}
                      >
                        Vazgeç
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        busy={savingQueueEdit}
                        disabled={!editingQueueText.trim()}
                        onClick={() => void saveInlineQueueEdit(item.id)}
                      >
                        Kaydet
                      </Button>
                    </div>
                  </div>
                ) : item.text ? (
                  <div className="cv-bubble">
                    <p className="cv-bubble-text">{item.text}</p>
                  </div>
                ) : null}
                <div className="cv-pending-meta">
                  <span className="cv-pending-state">
                    <ClockIcon size={13} />
                    Sırada · masaüstü
                  </span>
                  {reason ? <span className="cv-pending-reason">{reason}</span> : null}
                  <span className="cv-pending-actions">
                    {!isEditingThis ? (
                      <button
                        type="button"
                        className="cv-link-btn"
                        disabled={busy}
                        onClick={() => startInlineQueueEdit(item.id, item.text)}
                      >
                        Düzenle
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="cv-link-btn"
                      disabled={busy}
                      onClick={() => void removeRemoteQueued(item.id)}
                    >
                      Sil
                    </button>
                    <button
                      type="button"
                      className="cv-link-btn is-accent"
                      disabled={busy}
                      title="Çalışan turu durdurur ve bu mesajı hemen gönderir"
                      onClick={() => void sendRemoteQueuedNow(item.id)}
                    >
                      Şimdi gönder
                    </button>
                  </span>
                </div>
              </div>
            );
          })}

          {showLiveWorkingRow ? <LiveWorkingRow startedAt={liveTurnStartedAt} /> : null}

          {session?.suspended ? (
            <p className="cv-notice is-info">
              Oturum uyku modunda — mesaj gönderdiğinizde masaüstünde otomatik uyanır.
            </p>
          ) : null}
        </div>

        {showScrollBtn ? (
          <button
            type="button"
            className="cv-jump"
            onClick={scrollToBottom}
            aria-label="En alta in"
          >
            <ArrowDownIcon size={20} />
          </button>
        ) : null}
      </div>

      <div className="cv-dock">
        {!hasInlinePlan && props.plan.length > 0 ? (
          <PlanStrip entries={props.plan} open={planOpen} onToggle={() => setPlanOpen((v) => !v)} />
        ) : null}

        {stopReasonText && stopReasonKey && dismissedStopReasonKey !== stopReasonKey ? (
          <div className="cv-banner is-warn" role="status">
            <AlertCircleIcon size={18} className="cv-banner-icon" />
            <span className="cv-banner-text">{stopReasonText}</span>
            <button
              type="button"
              className="cv-banner-close"
              onClick={() => setDismissedStopReasonKey(stopReasonKey)}
              aria-label="Uyarıyı kapat"
            >
              <XIcon size={16} />
            </button>
          </div>
        ) : null}

        {unauthenticated ? (
          <div className="cv-banner is-warn" role="status">
            <AlertCircleIcon size={18} className="cv-banner-icon" />
            <span className="cv-banner-text">
              {props.providerLabel} oturumu {props.hostName || 'bilgisayar'} üzerinde kapalı
              görünüyor.
            </span>
            {props.projectId && props.taskId ? (
              <button type="button" className="cv-banner-action" onClick={() => openHandoff()}>
                Ajan değiştir
              </button>
            ) : null}
          </div>
        ) : null}

        {view.actionError ? (
          <div className="cv-banner is-danger" role="alert">
            <AlertCircleIcon size={18} className="cv-banner-icon" />
            <span className="cv-banner-text">{view.actionError}</span>
            <button
              type="button"
              className="cv-banner-action"
              onClick={() => handle.dismissActionError()}
            >
              Tamam
            </button>
          </div>
        ) : null}

        {session?.permissions[0] ? (
          <PermissionCard
            key={session.permissions[0].requestId}
            permission={session.permissions[0]}
            agentLabel={props.providerLabel}
            queueCount={session.permissions.length}
            onChoose={(optionId) => {
              triggerHaptic('medium');
              return handle.resolvePermission(session.permissions[0]!.requestId, optionId);
            }}
          />
        ) : null}

        {session?.elicitations.length ? (
          <ElicitationCard
            requests={session.elicitations}
            onResolve={(requestId, action, content) =>
              handle.resolveElicitation(requestId, action, content)
            }
          />
        ) : null}

        {showSlashPopover ? (
          <div className="cv-slash" role="listbox" aria-label="Hızlı komutlar">
            <div className="cv-slash-head">
              <span>Hızlı komutlar</span>
              <button
                type="button"
                className="cv-slash-close"
                aria-label="Hızlı komutları kapat"
                onClick={() => {
                  setSlashMenuOpen(false);
                  setSlashDismissedDraft(draft);
                }}
              >
                <XIcon size={16} />
              </button>
            </div>
            {matchingSlashCommands.map((item) => (
              <button
                key={item.cmd}
                type="button"
                role="option"
                aria-selected={false}
                className="cv-slash-item"
                onClick={() => applySlashCommand(item)}
              >
                <span className="cv-slash-cmd">{item.cmd}</span>
                <span className="cv-slash-label">{item.label}</span>
              </button>
            ))}
          </div>
        ) : null}

        {activePlayback ? (
          <div className="cv-voice-bar" role="region" aria-label="Sesli özet oynatılıyor">
            <span
              className={`cv-voice-wave${activePlayback.status === 'playing' ? ' is-playing' : ''}`}
              aria-hidden="true"
            >
              <span />
              <span />
              <span />
            </span>
            <div className="cv-voice-meta">
              <span className="cv-voice-title">
                {activePlayback.status === 'loading'
                  ? 'Ses hazırlanıyor…'
                  : activePlayback.engine === 'device-fallback'
                    ? activePlayback.voiceLabel
                    : `${activePlayback.voiceLabel} · ${activePlayback.emotionLabel}`}
              </span>
              <span className="cv-voice-sub">
                {activePlayback.totalChunks > 1
                  ? `${activePlayback.chunkIndex + 1}/${activePlayback.totalChunks}`
                  : activePlayback.status === 'paused'
                    ? 'Duraklatıldı'
                    : activePlayback.engine === 'mac-pocket'
                      ? 'Pocket TTS'
                      : activePlayback.engine === 'mac-cloud'
                        ? 'Bulut Sesi'
                        : 'Cihaz Sesi'}
              </span>
            </div>
            <button
              type="button"
              className="cv-voice-rate"
              aria-label={`Okuma hızı ${formatPlaybackRate(activePlayback.playbackRate)}, değiştirmek için dokun`}
              onClick={() => {
                triggerHaptic('light');
                voiceSpeech.cyclePlaybackRate(props.api);
              }}
            >
              {formatPlaybackRate(activePlayback.playbackRate)}
            </button>
            <div className="cv-voice-actions">
              <IconButton
                label={activePlayback.status === 'playing' ? 'Duraklat' : 'Devam et'}
                disabled={activePlayback.status === 'loading'}
                onClick={() => voiceSpeech.togglePause()}
              >
                {activePlayback.status === 'loading' ? (
                  <span className="spinner xs" aria-hidden="true" />
                ) : activePlayback.status === 'playing' ? (
                  <PauseIcon size={16} />
                ) : (
                  <PlayIcon size={16} />
                )}
              </IconButton>
              <IconButton label="Okumayı durdur" onClick={() => voiceSpeech.stop()}>
                <SquareStopIcon size={15} />
              </IconButton>
              {props.onOpenVoiceSettings ? (
                <IconButton
                  label="Ses ayarları"
                  onClick={() => props.onOpenVoiceSettings?.()}
                >
                  <SettingsIcon size={16} />
                </IconButton>
              ) : null}
            </div>
          </div>
        ) : null}

        {listening ? (
          <div className="cv-dictation-bar" role="status" aria-live="polite">
            <span className="cv-dictation-dot" aria-hidden="true" />
            <span className="cv-dictation-text">
              {interimDictation || 'Dinleniyor… konuşmaya başla'}
            </span>
            <IconButton label="Dikteyi durdur" onClick={stopVoiceDictation}>
              <XIcon size={16} />
            </IconButton>
          </div>
        ) : null}

        {!isClosed ? (
          <div className="cv-quick-strip" role="toolbar" aria-label="Hızlı oturum araçları">
            <button
              type="button"
              className="cv-quick-pill"
              onClick={() => {
                triggerHaptic('light');
                setConfigInitialTab('model');
                setActiveModal('config');
              }}
            >
              <span>{modelChipText}</span>
            </button>
            <button
              type="button"
              className={`cv-quick-pill is-team${orchestraSession ? ' is-active' : ''}`}
              onClick={() => {
                triggerHaptic('light');
                if (orchestraSession) {
                  setActiveModal('team');
                } else {
                  setConfigInitialTab('team');
                  setActiveModal('config');
                }
              }}
            >
              <AgentTeamIcon size={14} />
              <span>
                {orchestraSession
                  ? `Takım · ${stageLabel(orchestraSession.teamState?.stage ?? 'planning')} · ${orchestraSession.workers.length} işçi`
                  : 'Ajan Takımı'}
              </span>
            </button>
            <button
              type="button"
              className="cv-quick-pill"
              onClick={cyclePermissionMode}
            >
              <span>{effectivePermissionModeLabel || 'İzin Modu'}</span>
            </button>
            <button
              type="button"
              className="cv-quick-pill"
              onClick={() => {
                triggerHaptic('light');
                setActiveModal('checkpoints');
              }}
            >
              <HistoryIcon size={14} />
              <span>Geri Sar</span>
            </button>
            <button
              type="button"
              className={`cv-quick-pill${activeLoopsCount > 0 ? ' is-active' : ''}`}
              onClick={() => {
                triggerHaptic('light');
                setActiveModal('loops');
              }}
            >
              <RepeatIcon size={14} />
              <span>{activeLoopsCount > 0 ? `Döngü (${activeLoopsCount})` : 'Döngü'}</span>
            </button>
            <button
              type="button"
              className={`cv-quick-pill${zenMode ? ' is-active' : ''}`}
              onClick={() => {
                triggerHaptic('light');
                setZenMode((prev) => !prev);
              }}
            >
              <EyeOffIcon size={14} />
              <span>Odak</span>
            </button>
          </div>
        ) : null}

        <div
          className={`cv-composer${isClosed ? ' is-closed' : ''}${listening ? ' is-listening' : ''}`}
        >
          {isClosed ? (
            <div className="cv-composer-note" role="status">
              Bu oturum kapalı — yeni mesaj gönderilemiyor.
            </div>
          ) : null}
          {composer.attachments.length ||
          attachedFiles.length ||
          linkedChats.length ||
          linkedIssues.length ? (
            <div className="cv-attach-row" style={{ flexWrap: 'wrap', gap: 6 }}>
              {composer.attachments.map((image, index) => (
                <button
                  key={`img-${index}`}
                  type="button"
                  className="cv-attach"
                  aria-label={`${image.name} görselini kaldır`}
                  onClick={() => {
                    const current = composerRef.current;
                    updateComposer({
                      ...current,
                      attachments: current.attachments.filter((_, i) => i !== index),
                    });
                  }}
                >
                  <img
                    src={`data:${image.mimeType};base64,${image.data}`}
                    alt={image.name}
                    className="cv-attach-img"
                  />
                  <span className="cv-attach-x" aria-hidden="true">
                    <XIcon size={12} />
                  </span>
                </button>
              ))}
              {attachedFiles.map((file, index) => (
                <button
                  key={`file-${index}-${file.name}`}
                  type="button"
                  className="cv-tag"
                  aria-label={`${file.name} dosyasını kaldır`}
                  onClick={() => {
                    const current = composerRef.current;
                    const nextFiles = (current.files ?? []).filter((_, i) => i !== index);
                    updateComposer({
                      ...current,
                      ...(nextFiles.length > 0 ? { files: nextFiles } : { files: undefined }),
                    });
                  }}
                  style={{
                    cursor: 'pointer',
                    maxWidth: 210,
                    padding: '4px 8px',
                    gap: 5,
                    border: '1px solid var(--sv-line)',
                  }}
                >
                  <PaperclipIcon size={12} />
                  <span
                    style={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {file.name}
                  </span>
                  {file.size ? (
                    <span style={{ opacity: 0.7, flexShrink: 0 }}>
                      {formatMobileFileSize(file.size)}
                    </span>
                  ) : null}
                  <XIcon size={12} />
                </button>
              ))}
              {linkedChats.map((chat) => (
                <button
                  key={`chat-ref:${chat.id}`}
                  type="button"
                  className="cv-tag"
                  aria-label={`${chat.title} sohbet bağlamını kaldır`}
                  onClick={() =>
                    setLinkedChats((prev) => prev.filter((item) => item.id !== chat.id))
                  }
                  style={{
                    cursor: 'pointer',
                    maxWidth: 220,
                    padding: '4px 8px',
                    gap: 5,
                    border: '1px solid var(--sv-line)',
                  }}
                >
                  <MessageSquareIcon size={12} />
                  <span
                    style={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    @{chat.title}
                  </span>
                  <XIcon size={12} />
                </button>
              ))}
              {linkedIssues.map((issue) => (
                <button
                  key={`issue-ref:${issue.provider}:${issue.key}`}
                  type="button"
                  className="cv-tag"
                  aria-label={`${issue.key} görev bağlamını kaldır`}
                  onClick={() =>
                    setLinkedIssues((prev) =>
                      prev.filter(
                        (item) => !(item.provider === issue.provider && item.key === issue.key)
                      )
                    )
                  }
                  style={{
                    cursor: 'pointer',
                    maxWidth: 220,
                    padding: '4px 8px',
                    gap: 5,
                    border: '1px solid var(--sv-line)',
                  }}
                >
                  <ListChecksIcon size={12} />
                  <span
                    style={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {issue.key} · {issue.title}
                  </span>
                  <XIcon size={12} />
                </button>
              ))}
            </div>
          ) : null}
          <div className="cv-input-wrap">
            <textarea
              ref={textareaRef}
              className="cv-input"
              rows={1}
              value={draft}
              disabled={isClosed}
              placeholder={
                isClosed
                  ? 'Oturum kapalı'
                  : activeGhostSuggestion
                    ? ''
                    : isWorking
                      ? session?.supportsSteering
                        ? 'Çalışan ajana araya girerek yön verin…'
                        : 'Yazın; mesajınız tur bitince gönderilir…'
                      : session?.queuedCount
                        ? `${session.queuedCount} mesaj sırada · Yeni mesaj yazın…`
                        : `${props.providerLabel} ile devam et…`
              }
              onFocus={handleTextareaFocus}
              onKeyDown={handleComposerKeyDown}
              onChange={(event) => {
                const next = event.target.value;
                setDraft(next);
                if (slashDismissedDraft !== null && next !== slashDismissedDraft) {
                  setSlashDismissedDraft(null);
                }
                if (slashMenuOpen && next && !next.startsWith('/')) {
                  setSlashMenuOpen(false);
                }
              }}
              aria-label="Mesaj"
            />
            {activeGhostSuggestion ? (
              <div className="cv-ghost">
                <span className="cv-ghost-text">{activeGhostSuggestion}</span>
                <button
                  type="button"
                  className="cv-ghost-accept"
                  onClick={acceptGhostSuggestion}
                  aria-label="Önerilen mesajı metin kutusuna doldur"
                  title="Öneriyi kabul et (Tab)"
                >
                  Tab ⇥
                </button>
              </div>
            ) : null}
          </div>
          <div className="cv-composer-bar">
            <input
              ref={imageInput}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              multiple
              hidden
              onChange={(event) => {
                const files = Array.from(event.currentTarget.files ?? []);
                event.currentTarget.value = '';
                if (files.length) void addImages(files);
              }}
            />
            <input
              ref={fileInput}
              type="file"
              accept={FILE_INPUT_ACCEPT}
              multiple
              hidden
              onChange={(event) => {
                const files = Array.from(event.currentTarget.files ?? []);
                event.currentTarget.value = '';
                if (files.length) void addFiles(files);
              }}
            />
            <IconButton
              label="Ekle"
              className="cv-bar-btn"
              active={showSlashPopover}
              disabled={isClosed}
              onClick={() => setActiveModal('attach')}
            >
              <PlusIcon size={22} />
            </IconButton>
            <button
              type="button"
              className="cv-model-chip"
              aria-label="Model ve efor"
              title={configSummary || modelChipText}
              disabled={isClosed}
              onClick={() => {
                triggerHaptic('light');
                setConfigInitialTab('model');
                setActiveModal('config');
              }}
            >
              <span className="cv-model-chip-label">{modelChipText}</span>
              <ChevronDownIcon size={14} className="cv-model-chip-chev" />
            </button>
            <MobileColabQwenBar api={props.api} providerId={props.providerId} />
            {contextWarn && props.usage ? (
              <button
                type="button"
                className="cv-bar-pill is-warn"
                onClick={() => setActiveModal('options')}
                title="Bağlam penceresi dolmak üzere"
              >
                Bağlam %{props.usage.percent}
              </button>
            ) : null}
            {session && session.queuedCount > 0 ? (
              <span className="cv-bar-pill is-accent" title="Sıradaki mesajlar">
                +{session.queuedCount} sırada
              </span>
            ) : null}
            <span className="cv-bar-spacer" />
            {latestSummary || activePlayback ? (
              <IconButton
                label={speakerLabel}
                className="cv-bar-btn"
                active={Boolean(activePlayback)}
                onClick={toggleSpeakLatest}
              >
                {activePlayback?.status === 'loading' ? (
                  <span className="spinner xs" aria-hidden="true" />
                ) : activePlayback?.status === 'playing' ? (
                  <PauseIcon size={18} />
                ) : activePlayback?.status === 'paused' ? (
                  <PlayIcon size={18} />
                ) : (
                  <VolumeIcon size={19} />
                )}
              </IconButton>
            ) : null}
            {speechAvailable ? (
              <IconButton
                label={listening ? 'Sesle yazmayı durdur' : 'Sesle yaz'}
                className="cv-bar-btn"
                active={listening}
                disabled={isClosed}
                onClick={toggleVoiceDictation}
              >
                <MicIcon size={20} />
              </IconButton>
            ) : null}
            {showStop ? (
              <button
                type="button"
                className={`cv-stop${isCancelling ? ' is-cancelling' : ''}${
                  hasDraftContent && !isCancelling ? ' is-secondary' : ''
                }`}
                disabled={isCancelling}
                onClick={() => {
                  triggerHaptic('warning');
                  void handle.cancel();
                }}
                aria-label={isCancelling ? 'Durduruluyor…' : 'Durdur'}
                title={isCancelling ? 'Durduruluyor…' : 'Turu durdur'}
              >
                {isCancelling ? (
                  <>
                    <span className="spinner xs" aria-hidden="true" />
                    <span>Durduruluyor…</span>
                  </>
                ) : (
                  <SquareStopIcon size={17} />
                )}
              </button>
            ) : null}
            {!showStop || hasDraftContent ? (
              <button
                type="button"
                className="cv-send"
                disabled={isClosed || !hasDraftContent}
                onClick={() => void send()}
                aria-label="Gönder"
                title={isClosed ? 'Oturum kapalı' : 'Gönder'}
              >
                <ArrowUpIcon size={20} />
              </button>
            ) : null}
          </div>
        </div>
      </div>

      {activeModal === 'attach' ? (
        <Sheet open onClose={closeModal} title="Ekle">
          <div className="sv-list">
            <Row
              leading={
                <span className="cv-row-icon">
                  <MediaIcon size={19} />
                </span>
              }
              title="Fotoğraf ekle"
              subtitle={
                composer.attachments.length >= MAX_MOBILE_IMAGES
                  ? `En fazla ${MAX_MOBILE_IMAGES} fotoğraf eklenebilir`
                  : `PNG, JPEG, GIF veya WebP · ≤ 512 KB · ${composer.attachments.length}/${MAX_MOBILE_IMAGES}`
              }
              onClick={() => {
                if (composer.attachments.length >= MAX_MOBILE_IMAGES) {
                  setToastMsg({
                    tone: 'err',
                    text: `En fazla ${MAX_MOBILE_IMAGES} fotoğraf eklenebilir.`,
                  });
                  setActiveModal(null);
                  return;
                }
                imageInput.current?.click();
                setActiveModal(null);
              }}
            />
            <Row
              leading={
                <span className="cv-row-icon">
                  <PaperclipIcon size={19} />
                </span>
              }
              title="Dosya ekle"
              subtitle={
                attachedFiles.length >= MAX_MOBILE_FILES
                  ? `En fazla ${MAX_MOBILE_FILES} dosya eklenebilir`
                  : `PDF, belge, kod, ses · ≤ 2 MB · ${attachedFiles.length}/${MAX_MOBILE_FILES}`
              }
              onClick={() => {
                if (attachedFiles.length >= MAX_MOBILE_FILES) {
                  setToastMsg({
                    tone: 'err',
                    text: `En fazla ${MAX_MOBILE_FILES} dosya eklenebilir.`,
                  });
                  setActiveModal(null);
                  return;
                }
                fileInput.current?.click();
                setActiveModal(null);
              }}
            />
            <Row
              leading={
                <span className="cv-row-icon">
                  <BookOpenIcon size={19} />
                </span>
              }
              title="Hazır Şablonlar"
              subtitle="Kayıtlı istem kütüphanesinden tek dokunuşla ekle"
              chevron
              onClick={() => setActiveModal('prompt-library')}
            />
            <Row
              leading={
                <span className="cv-row-icon">
                  <GitBranchIcon size={19} />
                </span>
              }
              title="Başka Sohbet Bağla"
              subtitle={
                linkedChats.length > 0
                  ? `${linkedChats.length} sohbet referansı bağlı`
                  : 'Başka bir sohbeti referans olarak ekle'
              }
              chevron
              onClick={() => setActiveModal('link-chat')}
            />
            <Row
              leading={
                <span className="cv-row-icon">
                  <ListChecksIcon size={19} />
                </span>
              }
              title="Görev / Issue Bağla"
              subtitle={
                linkedIssues.length > 0
                  ? `${linkedIssues.length} görev bağlandı`
                  : 'GitHub, Linear, Jira veya Notion kaydı ekle'
              }
              chevron
              onClick={() => setActiveModal('issues')}
            />
            <Row
              leading={
                <span className="cv-row-icon">
                  <HistoryIcon size={19} />
                </span>
              }
              title="Taslak Zulası"
              subtitle="Yazdığın taslağı sakla veya kayıtlı taslağı geri yükle"
              chevron
              onClick={() => setActiveModal('draft-stash')}
            />
            <Row
              leading={
                <span className="cv-row-icon">
                  <MessageSquareIcon size={19} />
                </span>
              }
              title="Yan sohbet"
              subtitle="Ana sohbeti bölmeden kısa bir soru sor"
              chevron
              onClick={() => setActiveModal('side-chat')}
            />
          </div>
        </Sheet>
      ) : null}

      {activeModal === 'options' ? (
        <Sheet
          open
          onClose={closeModal}
          title="Sohbet seçenekleri"
          subtitle={displayTitle}
          className="cv-options-sheet"
        >
          <Section title="Oturum">
            <div className="sv-list">
              <Row
                leading={
                  <span className="cv-row-icon">
                    <SlidersIcon size={19} />
                  </span>
                }
                title="Model ve efor"
                subtitle={configSummary || props.providerLabel}
                chevron
                onClick={() => {
                  setConfigInitialTab('model');
                  setActiveModal('config');
                }}
              />
              <Row
                leading={
                  <span className="cv-row-icon">
                    <AgentTeamIcon size={19} />
                  </span>
                }
                title="Ajan Takımı"
                subtitle={
                  orchestraSession
                    ? `${orchestraSession.blueprint?.presetName || 'Aktif takım'} · ${stageLabel(orchestraSession.teamState?.stage ?? 'planning')}`
                    : 'Şef, paralel işçiler ve doğrulayıcı ile çalıştır'
                }
                chevron
                onClick={() => {
                  if (orchestraSession) {
                    setActiveModal('team');
                  } else {
                    setConfigInitialTab('team');
                    setActiveModal('config');
                  }
                }}
              />
              <Row
                leading={
                  providerRemaining !== null ? (
                    <QuotaRing remainingPercent={providerRemaining} size={34} stroke={3} />
                  ) : (
                    <span className="cv-row-icon">
                      <GaugeIcon size={19} />
                    </span>
                  )
                }
                title={`${props.providerLabel} kotası`}
                subtitle={
                  providerRemaining !== null
                    ? `%${providerRemaining} kaldı${quotaReset ? ` · Yenilenme: ${quotaReset}` : ''}`
                    : props.usageLoading
                      ? 'Sorgulanıyor…'
                      : 'Kota verisi yok'
                }
                chevron
                onClick={() => setActiveModal('quota')}
              />
              {props.usage || (convStats && convStats.totalTokens > 0) ? (
                <div className="sv-row cv-ctx-row" style={{ alignItems: 'flex-start' }}>
                  <span className="cv-row-icon">
                    <LayersIcon size={19} />
                  </span>
                  <span className="sv-row-main" style={{ gap: 6 }}>
                    <span className="sv-row-title">Bağlam ve token kullanımı</span>
                    {props.usage ? (
                      <>
                        <span className="sv-row-sub">
                          {formatTokens(props.usage.contextUsed)} /{' '}
                          {formatTokens(props.usage.contextSize)} token · %{props.usage.percent}
                          {props.usage.cost
                            ? ` · ${props.usage.cost.amount.toLocaleString('tr-TR', {
                                maximumFractionDigits: 2,
                              })} ${props.usage.cost.currency}`
                            : ''}
                        </span>
                        <span
                          className="cv-meter"
                          role="progressbar"
                          aria-label="Bağlam kullanımı"
                          aria-valuenow={props.usage.percent}
                          aria-valuemin={0}
                          aria-valuemax={100}
                        >
                          <span
                            className={`cv-meter-fill${
                              props.usage.percent >= 85
                                ? ' is-danger'
                                : props.usage.percent >= 65
                                  ? ' is-warn'
                                  : ''
                            }`}
                            style={{ width: `${props.usage.percent}%` }}
                          />
                        </span>
                      </>
                    ) : null}
                    {convStats && convStats.totalTokens > 0 ? (
                      <span
                        className="sv-row-sub"
                        style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 10px' }}
                      >
                        <span>Girdi: {formatTokens(convStats.inputTokens)}</span>
                        {convStats.cachedInputTokens > 0 ? (
                          <span>Önbellek: {formatTokens(convStats.cachedInputTokens)}</span>
                        ) : null}
                        <span>Çıktı: {formatTokens(convStats.outputTokens)}</span>
                        {convStats.reportedCostUsd !== undefined ||
                        convStats.estimatedCostUsd !== undefined ? (
                          <strong>
                            {convStats.reportedCostUsd !== undefined
                              ? formatUsdCost(convStats.reportedCostUsd)
                              : `~${formatUsdCost(convStats.estimatedCostUsd ?? 0)}`}
                          </strong>
                        ) : null}
                      </span>
                    ) : loadingConvStats ? (
                      <span className="sv-row-sub">Token kırılımı okunuyor…</span>
                    ) : null}
                    {!isClosed ? (
                      <div style={{ marginTop: 4 }}>
                        <Button
                          variant="secondary"
                          size="sm"
                          busy={compactingContext}
                          disabled={isWorking}
                          leading={<SparklesIcon size={14} />}
                          onClick={() => void handleCompactContext()}
                        >
                          Bağlamı Sıkıştır
                        </Button>
                      </div>
                    ) : null}
                  </span>
                </div>
              ) : null}
              {renamingOpen ? (
                <div
                  className="sv-row"
                  style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}
                >
                  <span className="sv-label" style={{ margin: 0 }}>
                    Sohbeti yeniden adlandır
                  </span>
                  <input
                    type="text"
                    className="sv-field"
                    value={renameDraft}
                    maxLength={200}
                    placeholder="Yeni sohbet başlığı…"
                    aria-label="Yeni sohbet başlığı"
                    disabled={renamingBusy}
                    onChange={(event) => setRenameDraft(event.target.value)}
                  />
                  <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={renamingBusy}
                      onClick={() => setRenamingOpen(false)}
                    >
                      Vazgeç
                    </Button>
                    <Button
                      variant="primary"
                      size="sm"
                      busy={renamingBusy}
                      disabled={!renameDraft.trim()}
                      onClick={() => void handleRenameConversation()}
                    >
                      Kaydet
                    </Button>
                  </div>
                </div>
              ) : (
                <Row
                  leading={
                    <span className="cv-row-icon">
                      <MessageSquareIcon size={19} />
                    </span>
                  }
                  title="Sohbeti yeniden adlandır"
                  subtitle={displayTitle}
                  onClick={() => {
                    setRenameDraft(displayTitle);
                    setRenamingOpen(true);
                  }}
                />
              )}
              {props.taskId && movableProjects.length > 0 ? (
                <Row
                  leading={
                    <span className="cv-row-icon">
                      <FolderIcon size={19} />
                    </span>
                  }
                  title="Başka projeye taşı"
                  subtitle={props.projectName || 'Serbest sohbeti projeye bağla'}
                  chevron
                  onClick={() => setActiveModal('move-project')}
                />
              ) : null}
              <Row
                leading={
                  <span className="cv-row-icon">
                    <SearchIcon size={19} />
                  </span>
                }
                title="Sohbette ara"
                onClick={() => {
                  setActiveModal(null);
                  setSearchOpen(true);
                }}
              />
              <Row
                leading={
                  <span className="cv-row-icon">
                    <EyeOffIcon size={19} />
                  </span>
                }
                title="Odak kipi (Zen)"
                subtitle={
                  zenMode
                    ? 'Açık · Araç ve düşünce satırları gizli'
                    : 'Araç ve düşünce satırlarını gizleyerek sade oku'
                }
                trailing={zenMode ? <CheckIcon size={18} className="cv-check" /> : null}
                onClick={() => {
                  setZenMode((prev) => !prev);
                  setActiveModal(null);
                }}
              />
              {props.onOpenVoiceSettings ? (
                <Row
                  leading={
                    <span className="cv-row-icon">
                      <HeadphonesIcon size={19} />
                    </span>
                  }
                  title="Konuşan yapay zeka"
                  subtitle={
                    voiceState.preferences.autoSpeakReplies
                      ? `Otomatik okuma açık · ${formatPlaybackRate(voiceState.preferences.ttsPlaybackRate)}`
                      : `Ses, mod ve okuma hızı · ${formatPlaybackRate(voiceState.preferences.ttsPlaybackRate)}`
                  }
                  chevron
                  onClick={() => {
                    setActiveModal(null);
                    props.onOpenVoiceSettings?.();
                  }}
                />
              ) : null}
            </div>
          </Section>

          <Section title="İşlemler">
            <div className="sv-list">
              {props.workspaceId ? (
                <Row
                  leading={
                    <span className="cv-row-icon">
                      <FileCodeIcon size={19} />
                    </span>
                  }
                  title="Değişiklikleri incele"
                  subtitle={diffStatSummary}
                  chevron
                  onClick={() => setActiveModal('diff')}
                />
              ) : null}
              {props.projectId && props.taskId ? (
                <Row
                  leading={
                    <span className="cv-row-icon">
                      <ShieldAlertIcon size={19} />
                    </span>
                  }
                  title="Bağımsız kod incelemesi"
                  subtitle="Farklı bir ajanla salt-okunur denetim başlat"
                  chevron
                  onClick={() => setActiveModal('code-review')}
                />
              ) : null}
              <Row
                leading={
                  <span className="cv-row-icon">
                    <BookOpenIcon size={19} />
                  </span>
                }
                title="Atlas kartı & arama"
                subtitle="Oturum kartı yaz, proje geçmişi ve notlarda ara"
                chevron
                onClick={() => setActiveModal('atlas')}
              />
              {props.projectId && props.workspaceId ? (
                <Row
                  leading={
                    <span className="cv-row-icon">
                      <ServerIcon size={19} />
                    </span>
                  }
                  title="Canlı önizleme sunucuları"
                  subtitle="Çalışma alanındaki geliştirme sunucularını aç"
                  chevron
                  onClick={() => setActiveModal('preview-servers')}
                />
              ) : null}
              {conversationMedia.length > 0 ? (
                <Row
                  leading={
                    <span className="cv-row-icon">
                      <MediaIcon size={19} />
                    </span>
                  }
                  title="Medya galerisi"
                  subtitle="Üretilen görsel, video, ses ve belgeler"
                  trailing={<span className="cv-count">{conversationMedia.length}</span>}
                  chevron
                  onClick={() => setActiveModal('media')}
                />
              ) : null}
              {props.agents.length > 0 ? (
                <Row
                  leading={
                    <span className="cv-row-icon">
                      {runningSubagents.length > 0 ? (
                        <span className="spinner xs" aria-hidden="true" />
                      ) : (
                        <LayersIcon size={19} />
                      )}
                    </span>
                  }
                  title="Alt ajanlar"
                  subtitle={
                    runningSubagents.length > 0
                      ? `${runningSubagents.length} çalışıyor · ${props.agents.length} alt ajan`
                      : `${props.agents.length} alt ajan`
                  }
                  chevron
                  onClick={() => setActiveModal('subagents')}
                />
              ) : null}
              <Row
                leading={
                  <span className="cv-row-icon">
                    <HistoryIcon size={19} />
                  </span>
                }
                title="Zaman yolculuğu (Geri sar)"
                subtitle="Önceki dosya anlık görüntülerine dön"
                chevron
                onClick={() => setActiveModal('checkpoints')}
              />
              <Row
                leading={
                  <span className="cv-row-icon">
                    <RepeatIcon size={19} />
                  </span>
                }
                title="Otomatik döngüler"
                subtitle={
                  activeLoopsCount > 0
                    ? `${activeLoopsCount} aktif döngü çalışıyor`
                    : 'Belirli aralıklarla otomatik komut çalıştır'
                }
                chevron
                onClick={() => setActiveModal('loops')}
              />
              <Row
                leading={
                  <span className="cv-row-icon">
                    <GitBranchIcon size={19} />
                  </span>
                }
                title="Devret / çatalla"
                subtitle="Başka ajana aktar ya da paralel dal aç"
                chevron
                onClick={() => openHandoff()}
              />
              <Row
                leading={
                  <span className="cv-row-icon">
                    <MessageSquareIcon size={19} />
                  </span>
                }
                title="Yan sohbet"
                subtitle="Ana sohbeti bölmeden kısa bir soru sor"
                chevron
                onClick={() => setActiveModal('side-chat')}
              />
              {props.handoffRecord ? (
                <Row
                  leading={
                    <span className="cv-row-icon">
                      <RotateCcwIcon size={19} />
                    </span>
                  }
                  title={sourceSibling ? 'Kaynak sohbete dön' : 'Sohbet kökeni'}
                  subtitle={describeHandoffLineage(props.handoffRecord)}
                  chevron={Boolean(sourceSibling)}
                  onClick={sourceSibling ? () => switchToSibling(sourceSibling) : undefined}
                />
              ) : null}
            </div>
          </Section>

          {props.projectId && props.taskId ? (
            <Section title="Bu görevdeki sohbetler" count={chatTabs.length || undefined}>
              <div className="sv-list">
                {chatTabs.map((conv) => {
                  const active = conv.id === props.conversationId;
                  return (
                    <Row
                      key={conv.id}
                      className={active ? 'cv-sibling is-current' : 'cv-sibling'}
                      leading={
                        <ProviderAvatar
                          providerId={conv.providerId}
                          size="sm"
                          names={props.agentNames}
                        />
                      }
                      title={conv.title}
                      subtitle={
                        active
                          ? 'Şu an açık'
                          : `${providerDisplayName(conv.providerId, props.agentNames)}${
                              props.handoffs?.[conv.id] ? ' · devir/çatal' : ''
                            }`
                      }
                      trailing={active ? <CheckIcon size={18} className="cv-check" /> : null}
                      onClick={active ? undefined : () => switchToSibling(conv)}
                    />
                  );
                })}
                <Row
                  leading={
                    <span className="cv-row-icon is-accent">
                      <PlusIcon size={19} />
                    </span>
                  }
                  title="Yeni sohbet sekmesi"
                  subtitle="Aynı görevde başka bir ajanla paralel sohbet"
                  tone="accent"
                  onClick={() => setActiveModal('add-tab')}
                />
              </div>
            </Section>
          ) : null}

          <Section title="Dışa aktar">
            <div className="sv-list">
              <Row
                leading={
                  <span className="cv-row-icon">
                    <GlobeIcon size={19} />
                  </span>
                }
                title="Çıktıyı ağda paylaş"
                subtitle={
                  latestAssistantArtifact
                    ? 'Son yanıtı yerel ağ bağlantısıyla paylaş'
                    : 'Aktif yerel ağ paylaşımlarını yönet'
                }
                chevron
                onClick={() => setActiveModal('artifact-shares')}
              />
              {canExportMarkdown ? (
                <>
                  <Row
                    leading={
                      <span className="cv-row-icon">
                        <CopyIcon size={19} />
                      </span>
                    }
                    title="Markdown olarak kopyala"
                    onClick={() => {
                      setActiveModal(null);
                      void copyTranscriptMarkdown();
                    }}
                  />
                  <Row
                    leading={
                      <span className="cv-row-icon">
                        <ShareIcon size={19} />
                      </span>
                    }
                    title="Paylaş"
                    onClick={() => {
                      setActiveModal(null);
                      void shareTranscriptMarkdown();
                    }}
                  />
                </>
              ) : null}
            </div>
          </Section>
        </Sheet>
      ) : null}

      {activeModal === 'side-chat' ? (
        <SideChatSheet
          key={`${props.hostId}:${props.conversationId}`}
          api={props.api}
          conversationId={props.conversationId}
          onClose={closeModal}
          onTransfer={(text) => {
            setDraft((current) => (current.trimEnd() ? current.trimEnd() + '\n\n' + text : text));
            setActiveModal(null);
          }}
        />
      ) : null}

      {activeModal === 'media' ? (
        <MediaGallerySheet
          api={props.api}
          conversationId={props.conversationId}
          artifacts={conversationMedia}
          onClose={closeModal}
        />
      ) : null}

      {activeModal === 'subagents' ? (
        <SubagentsSheet
          api={props.api}
          conversationId={props.conversationId}
          agents={props.agents}
          agentNames={props.agentNames}
          onClose={closeModal}
        />
      ) : null}

      {activeModal === 'switcher' ? (
        <Sheet open onClose={closeModal} title="Hızlı Sohbet Geçişi" subtitle={props.projectName}>
          {props.projectId && props.taskId ? (
            <Section title="Bu görevdeki sekmeler" count={chatTabs.length || undefined}>
              <div className="sv-list">
                {chatTabs.map((conv) => {
                  const active = conv.id === props.conversationId;
                  return (
                    <Row
                      key={conv.id}
                      className={`cv-switcher-row${active ? ' is-current' : ''}`}
                      leading={
                        <ProviderAvatar
                          providerId={conv.providerId}
                          size="sm"
                          names={props.agentNames}
                        />
                      }
                      title={conv.title}
                      subtitle={
                        active
                          ? 'Şu an açık'
                          : providerDisplayName(conv.providerId, props.agentNames)
                      }
                      trailing={active ? <CheckIcon size={17} className="cv-check" /> : null}
                      onClick={active ? undefined : () => switchToSibling(conv)}
                    />
                  );
                })}
                <Row
                  className="cv-switcher-row"
                  leading={
                    <span className="cv-row-icon is-accent">
                      <PlusIcon size={18} />
                    </span>
                  }
                  title="Yeni sekme ekle"
                  subtitle="Aynı görevde farklı bir ajanla çalış"
                  onClick={() => setActiveModal('add-tab')}
                />
              </div>
            </Section>
          ) : null}

          {switcherChats.live.length > 0 ? (
            <Section title="Çalışan ve Bekleyenler" count={switcherChats.live.length}>
              <div className="sv-list">
                {switcherChats.live.map(({ conv, status, projectName }) => (
                  <Row
                    key={conv.id}
                    className="cv-switcher-row"
                    leading={
                      <ProviderAvatar
                        providerId={conv.providerId}
                        size="sm"
                        names={props.agentNames}
                      />
                    }
                    title={conv.title}
                    subtitle={[inboxStatusLabel(status), projectName].filter(Boolean).join(' · ')}
                    trailing={
                      <StatusDot status={status === 'working' ? 'working' : 'warn'} />
                    }
                    onClick={() => switchToAnyConversation(conv)}
                  />
                ))}
              </div>
            </Section>
          ) : null}

          {switcherChats.recent.length > 0 ? (
            <Section title="Son Sohbetler" count={switcherChats.recent.length}>
              <div className="sv-list">
                {switcherChats.recent.map(({ conv, projectName }) => (
                  <Row
                    key={conv.id}
                    className="cv-switcher-row"
                    leading={
                      <ProviderAvatar
                        providerId={conv.providerId}
                        size="sm"
                        names={props.agentNames}
                      />
                    }
                    title={conv.title}
                    subtitle={[
                      providerDisplayName(conv.providerId, props.agentNames),
                      projectName,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                    onClick={() => switchToAnyConversation(conv)}
                  />
                ))}
              </div>
            </Section>
          ) : null}
        </Sheet>
      ) : null}

      {activeModal === 'team' && orchestraSession ? (
        <AgentTeamSheet
          open
          api={props.api}
          conversationId={props.conversationId}
          projectId={props.projectId}
          taskId={props.taskId}
          session={orchestraSession}
          catalogAgents={props.catalogAgents}
          agentNames={props.agentNames}
          onSessionUpdated={() => setOrchestraTick((v) => v + 1)}
          onClose={closeModal}
        />
      ) : null}

      <CheckpointsSheet
        open={activeModal === 'checkpoints'}
        api={props.api}
        conversationId={props.conversationId}
        onRestored={(summary) => setToastMsg({ tone: 'ok', text: summary })}
        onClose={closeModal}
      />

      <LoopsSheet
        open={activeModal === 'loops'}
        api={props.api}
        conversationId={props.conversationId}
        onLoopsChanged={setActiveLoopsCount}
        onClose={closeModal}
      />

      {activeModal === 'config' ? (
        <ModelPickerSheet
          activeProviderId={props.providerId}
          providerLabel={props.providerLabel}
          config={props.config}
          optimistic={optimisticConfig}
          accounts={props.accounts}
          agentNames={props.agentNames}
          providerUsage={props.providerUsage}
          catalogAgents={props.catalogAgents}
          orchestraSession={orchestraSession}
          initialTab={configInitialTab}
          canSwitchProvider={Boolean(props.projectId && props.taskId)}
          isWorking={isWorking}
          onSelectOption={handleOptionChange}
          onHandoffToProvider={(targetPid) => openHandoff(undefined, targetPid)}
          onActivateTeam={activateTeamInPlace}
          onOpenNewTabWithTeam={openNewTabWithTeam}
          onOpenNewTabWithProvider={(targetPid) => {
            if (!props.projectId || !props.taskId) return;
            const id = newUuid();
            const label = providerDisplayName(targetPid, props.agentNames);
            const title = `${label} sohbeti`;
            setActiveModal(null);
            void props.api
              .call('conversations.createConversation', {
                id,
                projectId: props.projectId,
                taskId: props.taskId,
                provider: targetPid,
                title,
                type: 'acp',
              })
              .then((res) => {
                unwrapResult(res);
                props.onRefreshHandoffs?.();
                props.onSwitchConversation({
                  name: 'chat',
                  conversationId: id,
                  title,
                  providerId: targetPid,
                  projectId: props.projectId,
                  projectName: props.projectName,
                  taskId: props.taskId,
                  taskName: props.taskName,
                  workspaceId: props.workspaceId,
                });
              })
              .catch((cause) => setToastMsg({ tone: 'err', text: describeCallError(cause) }));
          }}
          onClose={closeModal}
        />
      ) : null}

      {activeModal === 'handoff' ? (
        <HandoffSheet
          api={props.api}
          conversationId={props.conversationId}
          sourceTitle={props.title}
          sourceProviderId={props.providerId}
          sourceProviderLabel={props.providerLabel}
          projectId={props.projectId}
          projectName={props.projectName}
          taskId={props.taskId}
          taskName={props.taskName}
          workspaceId={props.workspaceId}
          initialMode={forkOriginItemId ? 'fork' : 'handoff'}
          initialTargetProvider={handoffTargetProvider}
          upToItemId={forkOriginItemId}
          entries={view.entries}
          accounts={props.accounts}
          agentNames={props.agentNames}
          providerUsage={props.providerUsage}
          onCreated={(nextRoute) => {
            setActiveModal(null);
            setForkOriginItemId(undefined);
            setHandoffTargetProvider(undefined);
            props.onRefreshHandoffs?.();
            props.onSwitchConversation(nextRoute);
          }}
          onClose={() => {
            setActiveModal(null);
            setForkOriginItemId(undefined);
            setHandoffTargetProvider(undefined);
          }}
        />
      ) : null}

      {activeModal === 'quota' ? (
        <QuotaBreakdownSheet
          providerId={props.providerId}
          hostName={props.hostName}
          agentNames={props.agentNames}
          usage={activeProviderUsage}
          loading={props.usageLoading ?? false}
          onRefresh={props.onRefreshUsage}
          onClose={closeModal}
        />
      ) : null}

      {activeModal === 'diff' && props.workspaceId ? (
        <MobileDiffSheet
          api={props.api}
          workspaceId={props.workspaceId}
          projectId={props.projectId}
          taskId={props.taskId}
          currentProviderId={props.providerId}
          catalog={props.catalogAgents}
          agentNames={props.agentNames}
          onOpenConversation={(conversationId, providerId, title) => {
            closeModal();
            props.onConversationsChanged?.();
            props.onRefreshHandoffs?.();
            props.onSwitchConversation({
              name: 'chat',
              conversationId,
              title,
              providerId,
              projectId: props.projectId,
              projectName: props.projectName,
              taskId: props.taskId,
              taskName: props.taskName,
              workspaceId: props.workspaceId,
            });
          }}
          onAskAboutFile={(filePath) => {
            setDraft(`\`${filePath}\` dosyasındaki değişiklikleri incele: `);
            requestAnimationFrame(() => textareaRef.current?.focus());
          }}
          onClose={closeModal}
        />
      ) : null}

      <PromptLibrarySheet
        open={activeModal === 'prompt-library'}
        onClose={closeModal}
        api={props.api}
        onPick={(content) => {
          setDraft((prev) => (prev.trimEnd() ? `${prev.trimEnd()}\n\n${content}` : content));
          requestAnimationFrame(() => textareaRef.current?.focus());
        }}
      />

      <IssuesSheet
        open={activeModal === 'issues'}
        onClose={closeModal}
        api={props.api}
        projectId={props.projectId}
        onSelectIssue={(issue) => {
          setLinkedIssues((prev) => {
            if (prev.some((item) => item.provider === issue.provider && item.key === issue.key)) {
              return prev;
            }
            return [...prev, issue];
          });
          setToastMsg({ tone: 'ok', text: `${issue.key} bağlam olarak eklendi.` });
        }}
      />

      {props.projectId && props.taskId ? (
        <CodeReviewSheet
          open={activeModal === 'code-review'}
          onClose={closeModal}
          api={props.api}
          projectId={props.projectId}
          taskId={props.taskId}
          currentProviderId={props.providerId}
          catalog={props.catalogAgents}
          agentNames={props.agentNames}
          onStarted={(conversationId, providerId, title) => {
            closeModal();
            props.onConversationsChanged?.();
            props.onRefreshHandoffs?.();
            props.onSwitchConversation({
              name: 'chat',
              conversationId,
              title,
              providerId,
              projectId: props.projectId,
              projectName: props.projectName,
              taskId: props.taskId,
              taskName: props.taskName,
              workspaceId: props.workspaceId,
            });
          }}
        />
      ) : null}

      <AtlasSheet
        open={activeModal === 'atlas'}
        onClose={closeModal}
        api={props.api}
        projectId={props.projectId}
        projectName={props.projectName}
        conversationId={props.conversationId}
      />

      {props.projectId && props.workspaceId ? (
        <PreviewServersSheet
          open={activeModal === 'preview-servers'}
          onClose={closeModal}
          api={props.api}
          projectId={props.projectId}
          workspaceId={props.workspaceId}
          hostAddresses={props.hostAddresses}
        />
      ) : null}

      <ArtifactSharesSheet
        open={activeModal === 'artifact-shares'}
        onClose={closeModal}
        api={props.api}
        quickArtifact={latestAssistantArtifact}
      />

      {activeModal === 'link-chat' ? (
        <Sheet
          open
          onClose={closeModal}
          size="full"
          title="Başka Sohbet Bağla"
          subtitle="Seçtiğin sohbet mesajına referans olarak eklenir"
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="sv-search">
              <SearchIcon size={17} />
              <input
                type="search"
                value={linkChatFilter}
                placeholder="Sohbet veya ajan ara…"
                aria-label="Bağlanacak sohbeti ara"
                onChange={(event) => setLinkChatFilter(event.target.value)}
              />
              {linkChatFilter ? (
                <IconButton label="Aramayı temizle" onClick={() => setLinkChatFilter('')}>
                  <XIcon size={16} />
                </IconButton>
              ) : null}
            </div>
            {loadingLazyConvs ? <Loading label="Sohbetler yükleniyor…" /> : null}
            {!loadingLazyConvs && linkableConversations.length === 0 ? (
              <p className="cv-sheet-note">Bağlanabilecek başka sohbet bulunamadı.</p>
            ) : (
              <div className="sv-list">
                {linkableConversations.slice(0, 40).map((conv) => {
                  const alreadyLinked = linkedChats.some((item) => item.id === conv.id);
                  return (
                    <Row
                      key={conv.id}
                      leading={
                        <ProviderAvatar
                          providerId={conv.providerId}
                          size="sm"
                          names={props.agentNames}
                        />
                      }
                      title={conv.title}
                      subtitle={providerDisplayName(conv.providerId, props.agentNames)}
                      trailing={alreadyLinked ? <CheckIcon size={17} className="cv-check" /> : null}
                      onClick={() => {
                        setLinkedChats((prev) =>
                          prev.some((item) => item.id === conv.id)
                            ? prev.filter((item) => item.id !== conv.id)
                            : [
                                ...prev,
                                { id: conv.id, title: conv.title, providerId: conv.providerId },
                              ]
                        );
                        setActiveModal(null);
                      }}
                    />
                  );
                })}
              </div>
            )}
          </div>
        </Sheet>
      ) : null}

      {activeModal === 'draft-stash' ? (
        <Sheet
          open
          onClose={closeModal}
          title="Taslak Zulası"
          subtitle="Yarım kalan istemleri cihazda sakla ve geri yükle"
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {draft.trim() ? (
              <Button
                variant="primary"
                size="md"
                block
                leading={<PlusIcon size={16} />}
                onClick={() => {
                  const saved = saveDraftStash(draft);
                  if (saved) {
                    setDraftStashes(listDraftStashes());
                    setDraft('');
                    setToastMsg({ tone: 'ok', text: 'Mevcut taslak zulaya kaydedildi.' });
                  }
                }}
              >
                Mevcut taslağı zulaya kaydet
              </Button>
            ) : null}
            {draftStashes.length === 0 ? (
              <p className="cv-sheet-note">
                Henüz kayıtlı taslak yok. Mesaj kutusuna yazıp buradan saklayabilirsin.
              </p>
            ) : (
              <div className="sv-list">
                {draftStashes.map((item) => (
                  <div
                    key={item.id}
                    className="sv-row"
                    style={{ alignItems: 'center', gap: 8 }}
                  >
                    <button
                      type="button"
                      className="sv-row-main"
                      style={{
                        border: 0,
                        background: 'transparent',
                        color: 'inherit',
                        textAlign: 'left',
                        padding: 0,
                        cursor: 'pointer',
                      }}
                      onClick={() => {
                        triggerHaptic('light');
                        setDraft((prev) =>
                          prev.trimEnd() ? `${prev.trimEnd()}\n\n${item.text}` : item.text
                        );
                        setActiveModal(null);
                        requestAnimationFrame(() => textareaRef.current?.focus());
                      }}
                    >
                      <span
                        className="sv-row-title"
                        style={{
                          overflow: 'hidden',
                          display: '-webkit-box',
                          WebkitLineClamp: 2,
                          WebkitBoxOrient: 'vertical',
                          whiteSpace: 'pre-wrap',
                        }}
                      >
                        {item.text}
                      </span>
                      {item.createdAt > 0 ? (
                        <span className="sv-row-sub">
                          {new Date(item.createdAt).toLocaleString('tr-TR', {
                            day: 'numeric',
                            month: 'short',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </span>
                      ) : null}
                    </button>
                    <IconButton
                      label="Taslağı sil"
                      onClick={() => {
                        removeDraftStash(item.id);
                        setDraftStashes(listDraftStashes());
                      }}
                    >
                      <TrashIcon size={16} />
                    </IconButton>
                  </div>
                ))}
              </div>
            )}
          </div>
        </Sheet>
      ) : null}

      {activeModal === 'move-project' && props.taskId ? (
        <Sheet
          open
          onClose={() => !movingProjectId && closeModal()}
          title="Başka Projeye Taşı"
          subtitle="Sohbeti ve görevi hedef projeye aktar"
        >
          <div className="sv-list">
            {movableProjects.map((project) => (
              <Row
                key={project.id}
                leading={
                  <span className="cv-row-icon">
                    {project.remote ? <ServerIcon size={18} /> : <FolderIcon size={18} />}
                  </span>
                }
                title={movingProjectId === project.id ? 'Taşınıyor…' : project.name}
                subtitle={project.path}
                trailing={
                  movingProjectId === project.id ? (
                    <span className="spinner xs" aria-hidden="true" />
                  ) : null
                }
                chevron={movingProjectId !== project.id}
                onClick={movingProjectId ? undefined : () => void handleMoveToProject(project)}
              />
            ))}
          </div>
        </Sheet>
      ) : null}

      {activeModal === 'add-tab' && props.projectId && props.taskId ? (
        <AddChatTabSheet
          api={props.api}
          projectId={props.projectId}
          projectName={props.projectName}
          taskId={props.taskId}
          taskName={props.taskName}
          workspaceId={props.workspaceId}
          agentNames={props.agentNames}
          providerUsage={props.providerUsage}
          onCreated={(nextRoute) => {
            setActiveModal(null);
            props.onRefreshHandoffs?.();
            props.onSwitchConversation(nextRoute);
          }}
          onClose={closeModal}
        />
      ) : null}
    </main>
  );
}

/* ── Yan sohbet ───────────────────────────────────────────────────────────────────────────── */

type SideChatMessage = { id: string; role: 'user' | 'assistant' | 'error'; text: string };

type SideChatPage = { messages: SideChatMessage[]; earlier?: string };

function readSideChatResponse(raw: unknown): SideChatPage {
  if (!raw || typeof raw !== 'object' || !('messages' in raw) || !Array.isArray(raw.messages)) {
    throw new Error('Yan sohbet geçmişi okunamadı.');
  }
  const messages = raw.messages.filter(
    (message): message is SideChatMessage =>
      message &&
      typeof message.id === 'string' &&
      typeof message.text === 'string' &&
      (message.role === 'user' || message.role === 'assistant' || message.role === 'error')
  );
  const earlier = 'earlier' in raw && typeof raw.earlier === 'string' ? raw.earlier : undefined;
  return { messages, earlier };
}

function SideChatSheet({
  api,
  conversationId,
  onClose,
  onTransfer,
}: {
  api: RemoteApi;
  conversationId: string;
  onClose: () => void;
  onTransfer: (text: string) => void;
}) {
  const [history, setHistory] = useState<SideChatPage | null>(null);
  const messages = history?.messages ?? null;
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState<'send' | 'clear' | 'earlier' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const operation = useRef(0);
  const pending = useRef(false);
  const scroll = useRef<HTMLDivElement>(null);

  function applyLatest(raw: unknown) {
    const latest = readSideChatResponse(raw);
    setHistory((current) => {
      if (!current || !latest.earlier) return latest;
      const start = current.messages.findIndex(({ id }) => id === latest.messages[0]?.id);
      return start <= 0
        ? latest
        : {
            earlier: current.earlier,
            messages: [...current.messages.slice(0, start), ...latest.messages],
          };
    });
  }

  useEffect(() => {
    let active = true;
    let refreshing = false;
    const refresh = async () => {
      if (pending.current || refreshing) return;
      refreshing = true;
      const revision = operation.current;
      try {
        const state = await api.call('conversations.sideChat.get', { conversationId });
        if (active && revision === operation.current && !pending.current) {
          applyLatest(state);
          setError(null);
        }
      } catch (failure) {
        if (active && revision === operation.current) {
          setError(describeCallError(failure));
        }
      } finally {
        refreshing = false;
      }
    };
    void refresh();
    const interval = window.setInterval(() => void refresh(), 5_000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [api, conversationId]);

  const lastMessageId = messages?.at(-1)?.id;
  useLayoutEffect(() => {
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [lastMessageId]);

  async function update(kind: 'send' | 'clear') {
    const text = question.trim();
    if (pending.current || (kind === 'send' && (!text || messages === null))) return;
    operation.current += 1;
    pending.current = true;
    setBusy(kind);
    setError(null);
    try {
      const state =
        kind === 'send'
          ? await api.call('conversations.sideChat.send', { conversationId, text })
          : await api.call('conversations.sideChat.clear', { conversationId });
      applyLatest(state);
      if (kind === 'send') setQuestion('');
    } catch (failure) {
      setError(describeCallError(failure));
    } finally {
      setBusy(null);
      pending.current = false;
    }
  }

  async function loadEarlier() {
    if (!history?.earlier || pending.current) return;
    operation.current += 1;
    pending.current = true;
    setBusy('earlier');
    setError(null);
    try {
      const raw = await api.call('conversations.sideChat.get', {
        conversationId,
        before: history.earlier,
      });
      const page = readSideChatResponse(raw);
      setHistory({ earlier: page.earlier, messages: [...page.messages, ...history.messages] });
    } catch (failure) {
      setError(describeCallError(failure));
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  return (
    <Sheet
      open
      size="full"
      title="Yan sohbet"
      subtitle="Ana sohbeti bölmeden soru sor"
      onClose={onClose}
      className="cv-side-sheet"
      headerAction={
        messages?.length ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={busy !== null}
            onClick={() => void update('clear')}
            aria-label="Yan sohbet geçmişini sil"
          >
            Temizle
          </Button>
        ) : null
      }
      footer={
        <form
          className="cv-side-form"
          onSubmit={(event) => {
            event.preventDefault();
            void update('send');
          }}
        >
          <textarea
            className="sv-field cv-side-input"
            rows={1}
            aria-label="Yan soru"
            placeholder="Yan soru yaz…"
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            maxLength={12_000}
            disabled={busy !== null || messages === null}
          />
          <button
            type="submit"
            className="cv-send"
            disabled={busy !== null || !question.trim() || messages === null}
            aria-label="Yan soruyu gönder"
          >
            {busy === 'send' ? <span className="spinner xs" /> : <ArrowUpIcon size={20} />}
          </button>
        </form>
      }
    >
      <div className="cv-side-messages" ref={scroll} aria-live="polite">
        {history?.earlier ? (
          <Button
            variant="ghost"
            size="sm"
            className="cv-load-older"
            disabled={busy !== null}
            onClick={() => void loadEarlier()}
          >
            Önceki mesajları yükle
          </Button>
        ) : null}
        {messages === null && !error ? <Loading /> : null}
        {messages?.length === 0 ? (
          <p className="cv-side-empty">
            Yan sorunuzu yazın. Yanıtları ana sohbet taslağına aktarabilirsiniz.
          </p>
        ) : null}
        {messages?.map((message) => (
          <div key={message.id} className={`cv-side-msg is-${message.role}`}>
            <p className="cv-side-text">{message.text}</p>
            {message.role === 'assistant' ? (
              <button
                type="button"
                className="cv-link-btn is-accent"
                onClick={() => onTransfer(message.text)}
              >
                Ana taslağa aktar
              </button>
            ) : null}
          </div>
        ))}
        <ErrorNote message={error} />
      </div>
    </Sheet>
  );
}

function cleanMobileSubagentSummary(text?: string | null): string | null {
  const trimmed = text?.trim();
  if (!trimmed) return null;
  if (
    trimmed.length >= 4 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith('“') && trimmed.endsWith('”')))
  ) {
    return trimmed.slice(1, -1).trim() || trimmed;
  }
  return trimmed;
}

function summarizeMobileActivities(activities: readonly AgentActivityView[]): {
  summary: string;
  items: Array<{ id: string; label: string; preview?: string }>;
} {
  const aggRe =
    /^(?:\d+|bir)\s+(?:komut|dosya|araç|arama)\b|komut çalıştırıldı|dosya okundu|araç kullanıldı/i;
  const nonThinking = activities.filter((a) => a.kind !== 'thinking');
  const hasLeaves = nonThinking.some((a) => !aggRe.test(a.title.trim()));
  const items: Array<{ id: string; label: string; preview?: string }> = [];
  const counts = { cmd: 0, read: 0, edit: 0, other: 0 };

  for (const act of nonThinking) {
    const title = act.title.trim();
    const detail = act.detail?.trim();
    if (hasLeaves && aggRe.test(title)) continue;
    const readM = title.match(/^(?:Read|Dosya oku|Oku)\s+(.+)$/i);
    if (readM || /^(?:read|dosya oku)$/i.test(title)) {
      counts.read += 1;
      const target = (readM?.[1] ?? detail ?? '').split(/[\\/]/).pop();
      items.push({ id: act.id, label: 'Dosya okundu', preview: target });
      continue;
    }
    const editM = title.match(/^(?:Edit|Write|Modify|Create|Düzenle|Yaz)\s+(.+)$/i);
    if (editM || /^(?:edit|write|modify|create|dosya düzenle)$/i.test(title)) {
      counts.edit += 1;
      const target = (editM?.[1] ?? detail ?? '').split(/[\\/]/).pop();
      items.push({ id: act.id, label: 'Dosya düzenlendi', preview: target });
      continue;
    }
    const isShell =
      /^(?:cd |ls |cat |head |sed |grep |rg |find |python|node |pnpm |npm |git |ffmpeg|ffprobe|wc |echo )/i.test(
        title
      ) ||
      title.includes('&&') ||
      title.toLowerCase().includes('komut');
    if (isShell) {
      counts.cmd += 1;
      const rawCmd = (title.toLowerCase().includes('komut') && detail ? detail : detail || title)
        .replace(/\s+/g, ' ')
        .replace(/^cd\s+[^&;]+&&\s*/i, '')
        .trim();
      items.push({ id: act.id, label: 'Komut', preview: rawCmd });
      continue;
    }
    counts.other += 1;
    items.push({
      id: act.id,
      label: title,
      preview: detail && detail !== title ? detail : undefined,
    });
  }

  const parts: string[] = [];
  if (counts.cmd > 0) parts.push(`${counts.cmd} komut`);
  if (counts.read > 0) parts.push(`${counts.read} okuma`);
  if (counts.edit > 0) parts.push(`${counts.edit} düzenleme`);
  if (counts.other > 0 && parts.length === 0) parts.push(`${counts.other} adım`);
  return { summary: parts.join(' · ') || `${items.length} adım`, items };
}

function MediaGallerySheet(props: {
  api: RemoteApi;
  conversationId: string;
  artifacts: readonly MediaArtifact[];
  onClose: () => void;
}) {
  const [filter, setFilter] = useState<'all' | 'image' | 'video' | 'audio' | 'pdf'>('all');
  const counts = useMemo(() => {
    const c = { image: 0, video: 0, audio: 0, pdf: 0 };
    for (const a of props.artifacts) {
      const k = artifactKind(a);
      if (k === 'image' || k === 'video' || k === 'audio' || k === 'pdf') c[k] += 1;
    }
    return c;
  }, [props.artifacts]);

  const filtered = useMemo(() => {
    if (filter === 'all') return props.artifacts;
    return props.artifacts.filter((a) => artifactKind(a) === filter);
  }, [props.artifacts, filter]);

  const tabs: Array<{
    id: 'all' | 'image' | 'video' | 'audio' | 'pdf';
    label: string;
    count: number;
  }> = [
    { id: 'all', label: 'Tümü', count: props.artifacts.length },
    ...(counts.image > 0 ? [{ id: 'image' as const, label: 'Görsel', count: counts.image }] : []),
    ...(counts.video > 0 ? [{ id: 'video' as const, label: 'Video', count: counts.video }] : []),
    ...(counts.audio > 0 ? [{ id: 'audio' as const, label: 'Ses', count: counts.audio }] : []),
    ...(counts.pdf > 0 ? [{ id: 'pdf' as const, label: 'Belge', count: counts.pdf }] : []),
  ];

  return (
    <Sheet
      open
      size="full"
      title="Medya galerisi"
      subtitle={`${props.artifacts.length} dosya bu sohbette üretildi`}
      onClose={props.onClose}
    >
      {tabs.length > 2 ? (
        <div className="sv-chip-bar cv-sheet-chips" role="tablist">
          {tabs.map((tab) => (
            <Chip key={tab.id} selected={filter === tab.id} onClick={() => setFilter(tab.id)}>
              {tab.label} {tab.count}
            </Chip>
          ))}
        </div>
      ) : null}
      {filtered.length === 0 ? (
        <p className="cv-sheet-note">Bu kategoride medya bulunamadı.</p>
      ) : (
        <MediaArtifactStrip
          api={props.api}
          conversationId={props.conversationId}
          artifacts={filtered.slice(0, 48)}
        />
      )}
    </Sheet>
  );
}

/* ── Alt Ajanlar Paneli + Durdur ────────────────────────────────────────────────────────────── */

function SubagentsSheet(props: {
  api: RemoteApi;
  conversationId: string;
  agents: SubagentView[];
  agentNames: Record<string, string>;
  onClose: () => void;
}) {
  const runningCount = props.agents.filter((a) => a.status === 'running').length;
  const [now, setNow] = useState(() => Date.now());
  const [cancellingIds, setCancellingIds] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (runningCount === 0) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [runningCount]);

  async function stopSubagent(agent: SubagentView): Promise<void> {
    if (!UUID_RE.test(agent.agentId) || cancellingIds[agent.agentId]) return;
    setError(null);
    setCancellingIds((prev) => ({ ...prev, [agent.agentId]: true }));
    try {
      unwrapResult(
        await props.api.call('conversations.acp.cancelSubagent', {
          conversationId: props.conversationId,
          runId: agent.agentId,
        })
      );
    } catch (cause) {
      setError(describeCallError(cause));
    } finally {
      setCancellingIds((prev) => {
        const next = { ...prev };
        delete next[agent.agentId];
        return next;
      });
    }
  }

  return (
    <Sheet
      open
      size="full"
      title="Alt ajanlar"
      subtitle={
        runningCount > 0
          ? `${runningCount} çalışıyor · toplam ${props.agents.length}`
          : `${props.agents.length} tamamlanan çalışma`
      }
      onClose={props.onClose}
    >
      <ErrorNote message={error} />
      {props.agents.length === 0 ? (
        <p className="cv-sheet-note">Bu oturumda henüz alt ajan çalıştırılmadı.</p>
      ) : (
        <div className="cv-sub-list">
          {props.agents.map((agent) => {
            const isRunning = agent.status === 'running';
            const isFailed = agent.status === 'failed';
            const canStop = isRunning && UUID_RE.test(agent.agentId);
            const stopping = Boolean(cancellingIds[agent.agentId]);
            const effortLabel = formatEffortLabel(agent.effort);
            const elapsed = formatElapsed(agent.startedAt, agent.completedAt, now);
            const state = isRunning ? 'running' : isFailed ? 'failed' : 'done';
            const summary = cleanMobileSubagentSummary(agent.summary);
            const normalized =
              agent.activities.length > 0 ? summarizeMobileActivities(agent.activities) : null;

            return (
              <article key={agent.toolCallId || agent.agentId} className={`cv-sub is-${state}`}>
                <div className="cv-sub-head">
                  <span className={`cv-sub-state is-${state}`} aria-hidden="true">
                    {isRunning ? (
                      <span className="spinner xs" />
                    ) : isFailed ? (
                      <XIcon size={13} />
                    ) : (
                      <CheckIcon size={13} />
                    )}
                  </span>
                  <strong className="cv-sub-name">{agent.name}</strong>
                  <span className="cv-sub-elapsed">{elapsed}</span>
                </div>

                <div className="cv-sub-tags">
                  {agent.provider ? (
                    <span className="cv-tag">
                      <ProviderAvatar
                        providerId={agent.provider}
                        size="sm"
                        names={props.agentNames}
                      />
                      <span>{providerDisplayName(agent.provider, props.agentNames)}</span>
                    </span>
                  ) : null}
                  {agent.model ? <span className="cv-tag is-mono">{agent.model}</span> : null}
                  {effortLabel ? <span className="cv-tag">{effortLabel} efor</span> : null}
                  {agent.role && !agent.model ? (
                    <span className="cv-tag is-mono">{agent.role}</span>
                  ) : null}
                </div>

                {agent.prompt ? (
                  <div className="cv-sub-section">
                    <span className="cv-sub-label">Talimat</span>
                    <p className="cv-sub-prompt">{agent.prompt}</p>
                  </div>
                ) : null}

                {normalized && normalized.items.length > 0 ? (
                  <details className="cv-sub-acts">
                    <summary className="cv-sub-acts-sum">
                      <span>{normalized.summary}</span>
                      <ChevronDownIcon size={15} className="cv-sub-acts-chev" />
                    </summary>
                    <ul className="cv-sub-act-list">
                      {normalized.items.map((step) => (
                        <li key={step.id} className="cv-sub-act">
                          <span className="cv-sub-act-label">{step.label}</span>
                          {step.preview ? (
                            <span className="cv-sub-act-preview">{step.preview}</span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : isRunning && agent.activities.length === 0 ? (
                  <p className="cv-sub-waiting">Çalışıyor…</p>
                ) : null}

                {summary ? (
                  <div className="cv-sub-section">
                    <span className="cv-sub-label">{isFailed ? 'Hata detayı' : 'Yanıt'}</span>
                    <div className={`cv-sub-summary${isFailed ? ' is-failed' : ''}`}>
                      <MarkdownView text={summary} />
                    </div>
                  </div>
                ) : null}

                {canStop ? (
                  <Button
                    variant="danger"
                    block
                    disabled={stopping}
                    leading={<SquareStopIcon size={15} />}
                    onClick={() => void stopSubagent(agent)}
                  >
                    {stopping ? 'Durduruluyor…' : 'Alt ajanı durdur'}
                  </Button>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </Sheet>
  );
}

/* ── Devret / Çatalla Modalı ────────────────────────────────────────────────────────────────── */

function HandoffSheet(props: {
  api: RemoteApi;
  conversationId: string;
  sourceTitle: string;
  sourceProviderId: string;
  sourceProviderLabel: string;
  projectId?: string;
  projectName?: string;
  taskId?: string;
  taskName?: string;
  workspaceId?: string;
  initialMode?: 'handoff' | 'fork';
  initialTargetProvider?: string;
  upToItemId?: string;
  entries: TranscriptEntry[];
  accounts: AccountView[];
  agentNames: Record<string, string>;
  providerUsage: Record<string, ProviderUsageView>;
  onCreated: (route: Route) => void;
  onClose: () => void;
}) {
  const providerChoices = useMemo(() => {
    const ids = new Set<string>(CORE_USAGE_PROVIDERS);
    for (const key of Object.keys(props.agentNames)) {
      if (key) ids.add(key);
    }
    for (const acc of props.accounts) {
      if (acc.auth === 'authenticated') ids.add(acc.providerId);
    }
    if (props.sourceProviderId) ids.add(props.sourceProviderId);
    return [...ids];
  }, [props.agentNames, props.accounts, props.sourceProviderId]);

  const defaultTarget = useMemo(() => {
    if (props.initialTargetProvider && providerChoices.includes(props.initialTargetProvider)) {
      return props.initialTargetProvider;
    }
    return (
      providerChoices.find((id) => id !== props.sourceProviderId) ??
      props.sourceProviderId ??
      'claude'
    );
  }, [props.initialTargetProvider, providerChoices, props.sourceProviderId]);

  const startMode = props.initialMode ?? 'handoff';
  const [mode, setMode] = useState<'handoff' | 'fork'>(startMode);
  const [targetProvider, setTargetProvider] = useState(defaultTarget);
  const [title, setTitle] = useState(() => defaultHandoffTitle(props.sourceTitle, startMode));
  const [titleTouched, setTitleTouched] = useState(false);
  const [markSuperseded, setMarkSuperseded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const summaryPreview = useMemo(
    () =>
      buildMobileHandoffContext(props.entries, props.sourceTitle, {
        sourceProviderLabel: props.sourceProviderLabel,
        upToItemId: props.upToItemId,
      }),
    [props.entries, props.sourceTitle, props.sourceProviderLabel, props.upToItemId]
  );

  const messageCount = useMemo(
    () => props.entries.filter((e) => e.kind === 'message' && e.text.trim() !== '').length,
    [props.entries]
  );

  function switchMode(nextMode: 'handoff' | 'fork'): void {
    setMode(nextMode);
    setError(null);
    if (!titleTouched) {
      setTitle(defaultHandoffTitle(props.sourceTitle, nextMode));
    }
  }

  async function submit(): Promise<void> {
    if (!props.projectId || !props.taskId) {
      setError('Bu sohbetin proje veya görev bilgisi henüz yüklenmedi.');
      return;
    }
    if (!summaryPreview) {
      setError('Aktarılacak sohbet geçmişi yok.');
      return;
    }
    const provider = mode === 'fork' ? props.sourceProviderId : targetProvider;
    const cleanTitle = title.trim().slice(0, 200) || defaultHandoffTitle(props.sourceTitle, mode);
    const newConversationId = newUuid();

    setBusy(true);
    setError(null);
    try {
      unwrapResult(
        await props.api.call('conversations.createConversation', {
          id: newConversationId,
          projectId: props.projectId,
          taskId: props.taskId,
          provider,
          title: cleanTitle,
          type: 'acp',
        })
      );

      unwrapResult(
        await props.api.call('conversations.handoff.put', {
          conversationId: newConversationId,
          record: {
            version: 1,
            mode,
            sourceConversationId: props.conversationId,
            sourceTitle: props.sourceTitle.trim().slice(0, 300) || 'Sohbet',
            ...(props.upToItemId ? { sourceItemId: props.upToItemId } : {}),
            context: summaryPreview,
            contextDelivered: false,
            createdAt: Date.now(),
          },
        })
      );

      if (mode === 'handoff' && markSuperseded) {
        unwrapResult(
          await props.api.call('conversations.handoff.markSuperseded', {
            oldConversationId: props.conversationId,
            newConversationId,
          })
        );
      }

      props.onCreated({
        name: 'chat',
        conversationId: newConversationId,
        title: cleanTitle,
        providerId: provider,
        projectId: props.projectId,
        projectName: props.projectName,
        taskId: props.taskId,
        taskName: props.taskName,
        workspaceId: props.workspaceId,
      });
    } catch (cause) {
      setError(describeCallError(cause));
      setBusy(false);
    }
  }

  return (
    <Sheet
      open
      size="full"
      title="Devret / çatalla"
      subtitle={props.sourceTitle}
      onClose={() => !busy && props.onClose()}
      footer={
        <Button
          variant="primary"
          size="lg"
          block
          busy={busy}
          leading={<GitBranchIcon size={18} />}
          disabled={!summaryPreview || !props.projectId || !props.taskId}
          onClick={() => void submit()}
        >
          {busy
            ? 'Oluşturuluyor…'
            : mode === 'handoff'
              ? 'Devret ve sohbete geç'
              : 'Çatalla ve sohbete geç'}
        </Button>
      }
    >
      <div className="cv-seg" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'handoff'}
          className={`cv-seg-btn${mode === 'handoff' ? ' is-active' : ''}`}
          onClick={() => switchMode('handoff')}
        >
          Devret
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'fork'}
          className={`cv-seg-btn${mode === 'fork' ? ' is-active' : ''}`}
          onClick={() => switchMode('fork')}
        >
          Çatalla
        </button>
      </div>

      <p className="cv-sheet-note">
        {mode === 'handoff'
          ? 'Konuşma özeti seçilen başka bir yapay zeka ajanına yeni sohbet olarak aktarılır.'
          : `Aynı ajanla (${props.sourceProviderLabel}) paralel bir sohbet dalı açılır.`}
      </p>

      {mode === 'handoff' ? (
        <>
          <span className="sv-label cv-sheet-label">Hedef ajan</span>
          <div className="cv-option-list" role="listbox" aria-label="Hedef ajan">
            {providerChoices.map((id) => {
              const rem = primaryRemainingPercent(props.providerUsage[id]);
              return (
                <Option
                  key={id}
                  selected={targetProvider === id}
                  onSelect={() => setTargetProvider(id)}
                  leading={<ProviderAvatar providerId={id} size="sm" names={props.agentNames} />}
                  title={providerDisplayName(id, props.agentNames)}
                  subtitle={id === props.sourceProviderId ? 'Bu sohbetin ajanı' : undefined}
                  trailing={
                    rem !== null ? (
                      <span className={`cv-quota is-${quotaTone(rem)}`}>%{rem}</span>
                    ) : null
                  }
                />
              );
            })}
          </div>
        </>
      ) : null}

      <label htmlFor="handoff-title-input" className="sv-label cv-sheet-label">
        Yeni sohbet başlığı
      </label>
      <input
        id="handoff-title-input"
        type="text"
        className="sv-field"
        value={title}
        onChange={(e) => {
          setTitleTouched(true);
          setTitle(e.target.value);
        }}
      />

      <p className="cv-sheet-note">
        {summaryPreview
          ? `${messageCount} mesaj özetlenecek (${summaryPreview.length.toLocaleString('tr-TR')} karakter).`
          : 'Bu sohbette henüz aktarılacak mesaj bulunmuyor.'}
      </p>

      {mode === 'handoff' ? (
        <label className="cv-check-row">
          <input
            type="checkbox"
            checked={markSuperseded}
            onChange={(e) => setMarkSuperseded(e.target.checked)}
          />
          <span>Önceki sohbeti devredilmiş olarak işaretle</span>
        </label>
      ) : null}

      <ErrorNote message={error} />
    </Sheet>
  );
}

/* ── Aktif Sağlayıcı Kota Ayrıntıları Modalı ────────────────────────────────────────────────── */

function QuotaBreakdownSheet(props: {
  providerId: string;
  hostName?: string;
  agentNames: Record<string, string>;
  usage: ProviderUsageView | undefined;
  loading: boolean;
  onRefresh?: () => void;
  onClose: () => void;
}) {
  const displayName = providerDisplayName(props.providerId, props.agentNames);
  const usage = props.usage;
  const remaining = primaryRemainingPercent(usage);

  return (
    <Sheet
      open
      title={`${displayName} kotası`}
      subtitle={usage?.account || 'Yerel masaüstü oturumu'}
      headerAction={
        props.onRefresh ? (
          <IconButton
            label="Kotayı yenile"
            className={props.loading ? 'cv-spin' : undefined}
            disabled={props.loading}
            onClick={props.onRefresh}
          >
            <RefreshIcon size={19} />
          </IconButton>
        ) : null
      }
      onClose={props.onClose}
    >
      <div className="cv-quota-head">
        <ProviderAvatar providerId={props.providerId} size="md" names={props.agentNames} />
        <div className="cv-quota-titles">
          <strong>{displayName}</strong>
          {usage?.plan ? <span className="cv-tag">{usage.plan}</span> : null}
        </div>
        {remaining !== null ? (
          <QuotaRing remainingPercent={remaining} size={52} stroke={4} />
        ) : null}
      </div>

      {usage && usage.windows.length > 0 ? (
        <div className="cv-quota-windows">
          {usage.windows.map((window, index) => {
            const rem = Math.max(0, Math.min(100, Math.round(100 - window.usedPercent)));
            const tone = quotaTone(rem);
            const reset = formatResetCountdown(window.resetsAt);
            return (
              <div key={`${window.label}-${index}`} className="cv-quota-window">
                <div className="cv-quota-top">
                  <span className="cv-quota-label">{window.label}</span>
                  <span className={`cv-quota is-${tone}`}>%{rem} kaldı</span>
                </div>
                <div
                  className="cv-meter"
                  role="progressbar"
                  aria-label={`${displayName} ${window.label}`}
                  aria-valuenow={rem}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className={`cv-meter-fill${tone === 'ok' ? '' : ` is-${tone}`}`}
                    style={{ width: `${rem}%` }}
                  />
                </div>
                <div className="cv-quota-foot">
                  <span>%{Math.round(window.usedPercent)} kullanıldı</span>
                  {reset ? <span>Yenilenme: {reset}</span> : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <p className="cv-sheet-note">
          {props.loading
            ? `Kota bilgileri ${props.hostName || 'bilgisayar'} üzerinden sorgulanıyor…`
            : usage?.message || 'Bu sağlayıcı için pencere kotası verisi alınamadı.'}
        </p>
      )}

      {usage && usage.balances.length > 0 ? (
        <div className="cv-quota-balances">
          {usage.balances.map((b, idx) => (
            <span key={`${b.label}-${idx}`} className="cv-quota-balance">
              <span>{b.label}</span>
              <strong>
                {b.value.toLocaleString('tr-TR', { maximumFractionDigits: 2 })} {b.unit}
              </strong>
            </span>
          ))}
        </div>
      ) : null}

      {usage && usage.windows.length > 0 && usage.message ? (
        <p className="cv-sheet-note">{usage.message}</p>
      ) : null}
    </Sheet>
  );
}

/* ── Plan / Araç / İzin Kartları ────────────────────────────────────────────────────────────── */

function PlanStrip(props: { entries: PlanEntryView[]; open: boolean; onToggle: () => void }) {
  const doneCount = props.entries.filter((e) => e.status === 'completed').length;
  const activeStep = props.entries.find((e) => e.status === 'in_progress');
  const pct = props.entries.length ? Math.round((doneCount / props.entries.length) * 100) : 0;
  return (
    <div className={`cv-planstrip${props.open ? ' is-open' : ''}`}>
      <button
        type="button"
        className="cv-planstrip-toggle"
        aria-expanded={props.open}
        onClick={props.onToggle}
      >
        <ListChecksIcon size={17} className="cv-planstrip-icon" />
        <span className="cv-planstrip-text">
          {activeStep
            ? activeStep.content
            : `Plan · ${doneCount}/${props.entries.length} tamamlandı`}
        </span>
        <span className="cv-planstrip-count">
          {doneCount}/{props.entries.length}
        </span>
        <ChevronDownIcon size={16} className="cv-planstrip-chev" />
      </button>
      <span className="cv-plan-bar" aria-hidden="true">
        <span className="cv-plan-bar-fill" style={{ width: `${pct}%` }} />
      </span>
      {props.open ? <PlanSteps entries={props.entries} /> : null}
    </div>
  );
}

function PlanSteps(props: { entries: PlanEntryView[] }) {
  return (
    <ul className="cv-plan-list">
      {props.entries.map((step) => (
        <li key={step.id} className={`cv-plan-item is-${step.status}`}>
          <span
            className={`cv-plan-mark is-${step.status}`}
            aria-label={
              step.status === 'completed'
                ? 'tamamlandı'
                : step.status === 'in_progress'
                  ? 'devam ediyor'
                  : 'bekliyor'
            }
          >
            {step.status === 'completed' ? <CheckIcon size={12} /> : null}
          </span>
          <span className="cv-plan-text">{step.content}</span>
        </li>
      ))}
    </ul>
  );
}

function toolCategoryIcon(title: string, detail: string | null) {
  const text = `${title} ${detail ?? ''}`.toLowerCase();
  if (/(bash|shell|cmd|command|run|terminal|exec|komut)/.test(text)) {
    return <TerminalIcon size={15} />;
  }
  if (/(read|write|edit|file|grep|glob|search|diff|patch|dosya)/.test(text)) {
    return <FileCodeIcon size={15} />;
  }
  if (/(chrome|web|http|url|fetch|browser|tab|navigate)/.test(text)) {
    return <GlobeIcon size={15} />;
  }
  return <WrenchIcon size={15} />;
}

function AddChatTabSheet(props: {
  api: RemoteApi;
  projectId: string;
  projectName?: string;
  taskId: string;
  taskName?: string;
  workspaceId?: string;
  agentNames: Record<string, string>;
  providerUsage: Record<string, ProviderUsageView>;
  onCreated: (route: Route) => void;
  onClose: () => void;
}) {
  const [busyProvider, setBusyProvider] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function pickProvider(providerId: string): Promise<void> {
    if (busyProvider) return;
    setBusyProvider(providerId);
    setError(null);
    const id = newUuid();
    const label = providerDisplayName(providerId, props.agentNames);
    const title = `${label} sohbeti`;
    try {
      unwrapResult(
        await props.api.call('conversations.createConversation', {
          id,
          projectId: props.projectId,
          taskId: props.taskId,
          provider: providerId,
          title,
          type: 'acp',
        })
      );
      triggerHaptic('success');
      props.onCreated({
        name: 'chat',
        conversationId: id,
        title,
        providerId,
        projectId: props.projectId,
        projectName: props.projectName,
        taskId: props.taskId,
        taskName: props.taskName,
        workspaceId: props.workspaceId,
      });
    } catch (cause) {
      setError(describeCallError(cause));
      setBusyProvider(null);
    }
  }

  return (
    <Sheet
      open
      title="Yeni sohbet sekmesi"
      subtitle={props.taskName || props.projectName}
      onClose={() => !busyProvider && props.onClose()}
    >
      <p className="cv-sheet-note">
        Aynı görev ve çalışma alanında paralel bir yapay zeka sohbeti açın.
      </p>
      <ErrorNote message={error} />
      <div className="sv-list">
        {CORE_USAGE_PROVIDERS.map((id) => {
          const rem = primaryRemainingPercent(props.providerUsage[id]);
          return (
            <Row
              key={id}
              leading={<ProviderAvatar providerId={id} size="sm" names={props.agentNames} />}
              title={busyProvider === id ? 'Açılıyor…' : providerDisplayName(id, props.agentNames)}
              trailing={
                rem !== null ? (
                  <span className={`cv-quota is-${quotaTone(rem)}`}>%{rem}</span>
                ) : null
              }
              chevron
              onClick={busyProvider ? undefined : () => void pickProvider(id)}
            />
          );
        })}
      </div>
    </Sheet>
  );
}

function InlineToolDiff(props: { diff: ToolDiffPreview }) {
  const removed = props.diff.oldText ? props.diff.oldText.split('\n').slice(0, 14) : [];
  const added = props.diff.newText ? props.diff.newText.split('\n').slice(0, 14) : [];
  return (
    <pre className="cv-code cv-diff">
      {removed.map((line, i) => (
        <div key={`r-${i}`} className="cv-diff-line is-del">
          - {line}
        </div>
      ))}
      {added.map((line, i) => (
        <div key={`a-${i}`} className="cv-diff-line is-add">
          + {line}
        </div>
      ))}
    </pre>
  );
}

function ElapsedTimer(props: { startedAt?: number | null }) {
  const fallbackRef = useRef<number>(Date.now());
  const origin =
    typeof props.startedAt === 'number' && Number.isFinite(props.startedAt) && props.startedAt > 0
      ? props.startedAt
      : fallbackRef.current;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [origin]);

  const formatted = formatCompactElapsed(Math.max(0, now - origin));
  if (!formatted) return null;
  return <span className="cv-live-time">{formatted}</span>;
}

function LiveDots() {
  return (
    <span className="cv-live-dots" aria-hidden="true">
      <span />
      <span />
      <span />
    </span>
  );
}

function LiveWorkingRow(props: { startedAt?: number | null }) {
  return (
    <div className="cv-live" aria-live="polite">
      <LiveDots />
      <span className="cv-live-label">Düşünüyor</span>
      <ElapsedTimer startedAt={props.startedAt} />
    </div>
  );
}

function InlinePlanCard(props: { entries: PlanEntryView[]; streaming: boolean }) {
  if (props.entries.length === 0) return null;
  const doneCount = props.entries.filter((entry) => entry.status === 'completed').length;
  const pct = Math.round((doneCount / props.entries.length) * 100);
  return (
    <div className={`cv-plan${props.streaming ? ' is-streaming' : ''}`}>
      <div className="cv-plan-head">
        <ListChecksIcon size={16} className="cv-plan-head-icon" />
        <span className="cv-plan-title">Adımlar</span>
        <span className="cv-plan-progress">
          {doneCount}/{props.entries.length}
        </span>
      </div>
      <span className="cv-plan-bar" aria-hidden="true">
        <span className="cv-plan-bar-fill" style={{ width: `${pct}%` }} />
      </span>
      <PlanSteps entries={props.entries} />
    </div>
  );
}

/** Mesaj altındaki sessiz eylem düğmesi: küçük görünür, dokunma alanı 44 px. */
function MetaButton(props: {
  label: string;
  title?: string;
  active?: boolean;
  className?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={`cv-meta-btn${props.active ? ' is-active' : ''}${
        props.className ? ` ${props.className}` : ''
      }`}
      aria-label={props.label}
      title={props.title ?? props.label}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

function useCopyFlag(text: string) {
  const [copied, setCopied] = useState(false);
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      triggerHaptic('light');
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Kopyalama izin verilmediyse sessizce geç.
    }
  }
  return { copied, copy };
}

function UserMessage(props: {
  text: string;
  createdAt?: number;
  isElicitationAnswer?: boolean;
  attachments?: { id: string; name: string }[];
  onReusePrompt?: (text: string) => void;
}) {
  const { copied, copy } = useCopyFlag(props.text);
  const timeLabel = formatMessageTime(props.createdAt);

  return (
    <div className={`cv-user${props.isElicitationAnswer ? ' is-answer' : ''}`}>
      {props.attachments && props.attachments.length > 0 ? (
        <div className="cv-user-atts">
          {props.attachments.map((att) => (
            <span key={att.id} className="cv-tag">
              <PaperclipIcon size={12} />
              <span>{att.name}</span>
            </span>
          ))}
        </div>
      ) : null}
      <div className="cv-bubble">
        {props.isElicitationAnswer ? (
          <MarkdownView text={props.text} />
        ) : (
          <p className="cv-bubble-text">{props.text}</p>
        )}
      </div>
      <div className="cv-msg-meta is-end">
        {timeLabel ? <span className="cv-time">{timeLabel}</span> : null}
        <MetaButton label="Mesajı kopyala" active={copied} onClick={() => void copy()}>
          {copied ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
        </MetaButton>
        {props.onReusePrompt && !props.isElicitationAnswer ? (
          <MetaButton
            label="Düzenle veya tekrar yaz"
            title="Yazı kutusuna aktar"
            onClick={() => props.onReusePrompt?.(props.text)}
          >
            <RotateCcwIcon size={15} />
          </MetaButton>
        ) : null}
      </div>
    </div>
  );
}

function collectToolArtifacts(entry: Extract<TranscriptEntry, { kind: 'tool' }>): MediaArtifact[] {
  const found: MediaArtifact[] = [];
  if (entry.artifacts) found.push(...entry.artifacts);
  for (const child of entry.children) {
    if (child.kind === 'tool') found.push(...collectToolArtifacts(child));
  }
  return uniqueArtifacts(found);
}

function AssistantMessage(props: {
  api: RemoteApi;
  conversationId: string;
  id: string;
  text: string;
  createdAt?: number;
  artifacts?: ArtifactView[];
  speakingState?: 'loading' | 'playing' | 'paused' | null;
  onSpeak?: () => void;
  onForkFromHere?: (itemId: string) => void;
}) {
  const { copied, copy } = useCopyFlag(props.text);
  const timeLabel = formatMessageTime(props.createdAt);
  const mediaItems = useMemo(
    () =>
      uniqueArtifacts([...(props.artifacts ?? []), ...extractInlineMarkdownArtifacts(props.text)]),
    [props.artifacts, props.text]
  );
  const isSpeaking = props.speakingState !== null && props.speakingState !== undefined;

  return (
    <div className="cv-assistant">
      {props.text.trim() !== '' ? <MarkdownView text={props.text} /> : null}
      {mediaItems.length > 0 ? (
        <MediaArtifactStrip
          api={props.api}
          conversationId={props.conversationId}
          artifacts={mediaItems}
        />
      ) : null}
      {props.text.trim() !== '' ? (
        <div className="cv-msg-meta">
          <MetaButton
            label={copied ? 'Kopyalandı' : 'Yanıtı kopyala'}
            active={copied}
            onClick={() => void copy()}
          >
            {copied ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
          </MetaButton>
          {props.onSpeak ? (
            <MetaButton
              label={
                props.speakingState === 'loading'
                  ? 'Ses hazırlanıyor'
                  : props.speakingState === 'playing'
                    ? 'Okumayı duraklat'
                    : props.speakingState === 'paused'
                      ? 'Okumaya devam et'
                      : 'Bu yanıtı dinle'
              }
              title={isSpeaking ? 'Duraklat / devam et' : 'Dinle'}
              active={isSpeaking}
              className={isSpeaking ? 'is-speaking' : undefined}
              onClick={props.onSpeak}
            >
              {props.speakingState === 'loading' ? (
                <span className="spinner xs" aria-hidden="true" />
              ) : props.speakingState === 'playing' ? (
                <PauseIcon size={14} />
              ) : props.speakingState === 'paused' ? (
                <PlayIcon size={14} />
              ) : (
                <VolumeIcon size={15} />
              )}
            </MetaButton>
          ) : null}
          {props.onForkFromHere ? (
            <MetaButton
              label="Bu yanıttan çatalla"
              onClick={() => props.onForkFromHere?.(props.id)}
            >
              <GitBranchIcon size={15} />
            </MetaButton>
          ) : null}
          {timeLabel ? <span className="cv-time">{timeLabel}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

function Entry(props: {
  api: RemoteApi;
  conversationId: string;
  entry: TranscriptEntry;
  speakingState?: 'loading' | 'playing' | 'paused' | null;
  onSpeakMessage?: (id: string, text: string) => void;
  onReusePrompt?: (text: string) => void;
  onForkFromHere?: (itemId: string) => void;
}) {
  const { entry } = props;
  switch (entry.kind) {
    case 'message':
      if (entry.role === 'user') {
        return (
          <UserMessage
            text={entry.text}
            createdAt={entry.createdAt}
            isElicitationAnswer={isElicitationAnswerEntry(entry)}
            attachments={entry.attachments}
            onReusePrompt={props.onReusePrompt}
          />
        );
      }
      return (
        <AssistantMessage
          api={props.api}
          conversationId={props.conversationId}
          id={entry.id}
          text={entry.text}
          createdAt={entry.createdAt}
          artifacts={entry.artifacts}
          speakingState={props.speakingState}
          onSpeak={
            props.onSpeakMessage ? () => props.onSpeakMessage?.(entry.id, entry.text) : undefined
          }
          onForkFromHere={props.onForkFromHere}
        />
      );

    case 'thinking': {
      const hasText = entry.text.trim().length > 0;
      if (entry.active) {
        const startedAt = entry.startedAt ?? entry.turnStartedAt;
        if (!hasText) {
          return <LiveWorkingRow startedAt={startedAt} />;
        }
        return (
          <details className="cv-think is-active">
            <summary className="cv-think-sum">
              <LiveDots />
              <span className="cv-live-label">Düşünüyor</span>
              <ElapsedTimer startedAt={startedAt} />
              <ChevronRightIcon size={15} className="cv-think-chev" />
            </summary>
            <div className="cv-think-body">{entry.text}</div>
          </details>
        );
      }
      if (!hasText) return null;
      const dur = formatCompactElapsed(entry.durationMs);
      return (
        <details className="cv-think">
          <summary className="cv-think-sum">
            <SparklesIcon size={15} className="cv-think-icon" />
            <span>{dur ? `Düşünce süreci · ${dur}` : 'Düşünce süreci'}</span>
            <ChevronRightIcon size={15} className="cv-think-chev" />
          </summary>
          <div className="cv-think-body">{entry.text}</div>
        </details>
      );
    }

    case 'plan':
      return <InlinePlanCard entries={entry.entries} streaming={entry.streaming} />;

    case 'tool': {
      const widget = extractMobileWidgetFromTool(entry);
      if (widget) {
        return <ChatWidgetCard widget={widget} />;
      }
      const preview = entry.detail ? entry.detail.split('\n')[0]?.slice(0, 72) : null;
      const clippedOutput =
        entry.output && entry.output.length > 3500
          ? `${entry.output.slice(0, 3500)}\n… (kırpıldı)`
          : entry.output;
      return (
        <details className={`cv-tool is-${entry.status}`}>
          <summary className="cv-tool-sum">
            <span className={`cv-tool-icon is-${entry.status}`} aria-hidden="true">
              {entry.status === 'running' ? (
                <span className="spinner xs" />
              ) : entry.status === 'failed' ? (
                <XIcon size={14} />
              ) : (
                toolCategoryIcon(entry.title, entry.detail)
              )}
            </span>
            <span className="cv-tool-main">
              <span className="cv-tool-title">{entry.title}</span>
              {preview ? <span className="cv-tool-preview">{preview}</span> : null}
            </span>
            {entry.badge ? <span className="cv-tool-badge">{entry.badge}</span> : null}
            <ChevronRightIcon size={15} className="cv-tool-chev" />
          </summary>
          <div className="cv-tool-body">
            {entry.detail ? <pre className="cv-code">{entry.detail}</pre> : null}
            {entry.locations && entry.locations.length > 1 ? (
              <div className="cv-tool-locs">
                {entry.locations.slice(0, 8).map((loc, idx) => (
                  <span key={idx} className="cv-tag is-mono">
                    {loc}
                  </span>
                ))}
              </div>
            ) : null}
            {entry.diff ? <InlineToolDiff diff={entry.diff} /> : null}
            {clippedOutput ? <pre className="cv-code is-output">{clippedOutput}</pre> : null}
            {entry.children.length > 0 ? (
              <div className="cv-tool-children">
                {entry.children.map((child) => (
                  <Entry
                    key={child.id}
                    api={props.api}
                    conversationId={props.conversationId}
                    entry={child}
                  />
                ))}
              </div>
            ) : null}
          </div>
        </details>
      );
    }

    case 'notice':
      return <p className={`cv-notice is-${entry.tone}`}>{entry.text}</p>;
  }
}

function PermissionCard(props: {
  permission: PermissionView;
  agentLabel: string;
  queueCount?: number;
  onChoose: (optionId: string) => Promise<void> | void;
}) {
  const { permission, queueCount = 1 } = props;
  const [submitting, setSubmitting] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    submittingRef.current = false;
    setSubmitting(null);
  }, [permission.requestId]);

  async function choose(optionId: string): Promise<void> {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(optionId);
    try {
      await props.onChoose(optionId);
    } finally {
      if (mountedRef.current) {
        submittingRef.current = false;
        setSubmitting(null);
      }
    }
  }

  // Birincil eylem: ilk "izin ver" seçeneği tam genişlikte; kalanlar altta ikili ızgarada.
  const primary = permission.options.find((option) => option.allow) ?? null;
  const rest = permission.options.filter((option) => option !== primary);

  return (
    <section className="cv-perm" role="alertdialog" aria-label="İzin isteği">
      <div className="cv-perm-head">
        <span className="cv-perm-icon" aria-hidden="true">
          <ShieldAlertIcon size={19} />
        </span>
        <div className="cv-perm-titles">
          <span className="cv-perm-kicker">{props.agentLabel} izin istiyor</span>
          <strong className="cv-perm-title">{permission.title}</strong>
        </div>
        {queueCount > 1 ? <span className="cv-perm-count">1 / {queueCount}</span> : null}
      </div>
      {permission.detail ? <pre className="cv-code cv-perm-code">{permission.detail}</pre> : null}
      <div className="cv-perm-actions">
        {primary ? (
          <Button
            variant="primary"
            size="lg"
            block
            busy={submitting === primary.optionId}
            disabled={submitting !== null}
            onClick={() => void choose(primary.optionId)}
          >
            {primary.name}
          </Button>
        ) : null}
        {rest.length > 0 ? (
          <div className={`cv-perm-grid${rest.length % 2 === 1 ? ' is-odd' : ''}`}>
            {rest.map((option) => (
              <Button
                key={option.optionId}
                variant={option.allow ? 'secondary' : 'danger'}
                size="lg"
                busy={submitting === option.optionId}
                disabled={submitting !== null}
                onClick={() => void choose(option.optionId)}
              >
                {option.name}
              </Button>
            ))}
          </div>
        ) : null}
      </div>
    </section>
  );
}
