import { ReplicaState } from '@orkestra/wire/live';
import type { Connection, LiveClientHandle } from '@orkestra/wire/rpc';
import { WireError } from '@orkestra/wire/rpc';

/**
 * Masaüstü sözleşmeleri (zod) bu pakete taşınmaz: izin listesindeki yordamlar yol adıyla çağrılır,
 * yanıtlar `mappers.ts` içinde gevşekçe doğrulanır. İzin listesi:
 * `agents/architecture/remote-access.md` §7. Listede olmayan bir yol çağrılmaz.
 */
export const FREE_CHAT_PROJECT_ID = '__orkestra_free_chats__' as const;

export function isFreeChatProjectId(projectId: string | null | undefined): boolean {
  return projectId === FREE_CHAT_PROJECT_ID;
}

export const REMOTE_PROCEDURES = [
  'projects.resolveRepositoryDestination',
  'projects.createProject',
  'projects.ensureFreeChatProject',
  'tasks.createTask',
  'tasks.deleteTask',
  'tasks.moveTaskToProject',
  'tasks.taskList.rename',
  'mementos.getSidebarSnoozes',
  'mementos.patchSidebarSnooze',
  'conversations.getConversations',
  'conversations.getConversationsForTask',
  'conversations.getConversationsForProject',
  'conversations.createConversation',
  'conversations.renameConversation',
  'conversations.markConversationSeen',
  'conversations.readMediaPreview',
  'conversations.sideChat.get',
  'conversations.sideChat.send',
  'conversations.sideChat.clear',
  'conversations.acp.attach',
  'conversations.acp.loadHistory',
  'conversations.acp.sendPrompt',
  'conversations.acp.editQueuedPrompt',
  'conversations.acp.cancelTurn',
  'conversations.acp.deleteQueuedPrompt',
  'conversations.acp.changeQueuePromptOrder',
  'conversations.acp.setOption',
  'conversations.acp.cancelSubagent',
  'conversations.acp.resolvePermission',
  'conversations.acp.resolveElicitation',
  'conversations.handoff.listAll',
  'conversations.handoff.put',
  'conversations.handoff.markSuperseded',
  'conversations.orchestra.register',
  'conversations.orchestra.get',
  'conversations.orchestra.board',
  'conversations.orchestra.postBoard',
  'conversations.orchestra.cancelWorker',
  'conversations.orchestra.mergeWorker',
  'conversations.orchestra.mergeAllWorkers',
  'conversations.checkpoints.list',
  'conversations.checkpoints.preview',
  'conversations.checkpoints.restore',
  'conversations.loops.list',
  'conversations.loops.create',
  'conversations.loops.pause',
  'conversations.loops.resume',
  'conversations.loops.cancel',
  'conversations.loops.triggerNow',
  'conversations.workflows.list',
  'conversations.workflows.listRuns',
  'conversations.workflows.startRun',
  'conversations.workflows.cancelRun',
  'conversations.codeWorkflows.status',
  'conversations.codeWorkflows.listRuns',
  'conversations.codeWorkflows.start',
  'conversations.codeWorkflows.answer',
  'conversations.codeWorkflows.pause',
  'conversations.codeWorkflows.resume',
  'conversations.codeWorkflows.cancel',
  'automations.list',
  'automations.listRuns',
  'automations.startRun',
  'automations.cancelRun',
  'automations.adoptRun',
  'agents.listMetadata',
  'agents.listRemoteCatalog',
  'agents.accountUsage',
  'agents.colabQwenStatus',
  'agents.colabQwenStart',
  'agents.colabQwenStop',
  'agents.colabAiStop',
  'agents.colabAiStart',
  'agents.colabComputeStart',
  'agents.colabComputeConfig',
  'agents.colabWorkStart',
  'agents.colabWorkClose',
  'agents.colabWorkSetDefault',
  'agents.colabWorkDismiss',
  'agents.colabWorkspaceJobs',
  'agents.colabWorkStop',
  'agents.colabWorkAdopt',
  'agents.colabWorkShareMain',
  'agents.colabWorkToMain',
  'agents.colabAssignMedia',
  'mediaStudio.catalog',
  'mediaStudio.status',
  'mediaStudio.bootstrap',
  'mediaStudio.stopServer',
  'mediaStudio.assignMainMachine',
  'mediaStudio.toggleAiOnMain',
  'mediaStudio.downloadPreset',
  'mediaStudio.deletePreset',
  'mediaStudio.generate',
  'mediaStudio.cancelGeneration',
  'mediaStudio.listGallery',
  'mediaStudio.deleteGalleryItem',
  'mediaStudio.readGalleryMedia',
  'skills.listRemoteInstalled',
  'search.searchMessages',
  'promptLibrary.get',
  'promptLibrary.update',
  'projectMemory.getState',
  'projectMemory.read',
  'projectMemory.setEnabled',
  'projectMemory.write',
  'projectMemory.remove',
  'atlas.getStatus',
  'atlas.search',
  'atlas.projectHistory',
  'atlas.writeCard',
  'atlas.conversationState',
  'atlas.setSkipped',
  'subagentRouting.preview',
  'usageLimits.get',
  'usageLimits.consumeResetCredit',
  'usageLimits.getLedgerSummary',
  'usageLimits.getConversationStats',
  'sourceControl.checkout.getChangedFiles',
  'sourceControl.checkout.getFileHunks',
  'sourceControl.checkout.model.stage',
  'sourceControl.checkout.model.unstage',
  'sourceControl.checkout.model.stageAll',
  'sourceControl.checkout.model.unstageAll',
  'sourceControl.checkout.model.commit',
  'sourceControl.checkout.push.start',
  'sourceControl.checkout.push.cancel',
  'sourceControl.review.list',
  'sourceControl.review.files',
  'sourceControl.review.hunks',
  'sourceControl.review.setViewed',
  'pullRequests.getPullRequestsForHead',
  'pullRequests.getPullRequestByUrl',
  'pullRequests.createPullRequest',
  'pullRequests.markReadyForReview',
  'pullRequests.mergePullRequest',
  'pullRequests.setPullRequestAutoMerge',
  'previewServers.listForWorkspace',
  'previewServers.restart',
  'previewServers.stop',
  'artifactShares.list',
  'artifactShares.create',
  'artifactShares.revoke',
  'issues.checkAllConnections',
  'issues.listIssues',
  'issues.searchIssues',
  'issues.getIssueContext',
  'machines.getMachines',
  'machines.getMachineMetrics',
  'storageCleanup.getUsage',
  'storageCleanup.preview',
  'storageCleanup.runNow',
  'storageCleanup.getLastReport',
  'logHealth.runDoctor',
  'notifications.feed.markRead',
  'notifications.feed.markAllRead',
  'notifications.feed.dismiss',
  'textGeneration.generatePromptSuggestions',
  'voice.getRemoteStatus',
  'voice.synthesizeRemote',
  'voice.setPreferences',
  'heySovra.getState',
  'heySovra.setSettings',
  'heySovra.verifySpeaker',
] as const;
export type RemoteProcedure = (typeof REMOTE_PROCEDURES)[number];

export const REMOTE_TOPICS = {
  projects: 'projects.projectList.list',
  tasks: 'tasks.taskList.list',
  taskStats: 'tasks.taskStats.stats',
  conversationEvents: 'conversations.events',
  sessionsList: 'conversations.acp.sessions.list',
  sessionState: 'conversations.acp.session.state',
  sessionConfig: 'conversations.acp.session.config',
  sessionUsage: 'conversations.acp.session.usage',
  sessionPlan: 'conversations.acp.session.plan',
  sessionAgents: 'conversations.acp.session.agents',
  sessionActiveTurn: 'conversations.acp.session.activeTurn',
  authList: 'agents.auth.list',
  repositoryRemotes: 'sourceControl.repository.model.remotes',
  checkoutPush: 'sourceControl.checkout.push',
  checkoutStatus: 'sourceControl.checkout.model.status',
  checkoutHead: 'sourceControl.checkout.model.head',
  logHealthReport: 'logHealth.report.report',
  notificationsList: 'notifications.feed.list',
  notificationsDelivery: 'notifications.delivery',
} as const;

export const LOCAL_HOST = { type: 'local', id: 'local' } as const;

/** Anahtarları sıralı JSON; masaüstünün `stableStringify` biçimiyle aynı topic dizesini üretir. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function topicOf(refId: string, key?: unknown): string {
  return key === undefined ? refId : `${refId}|${stableJson(key)}`;
}

/** Çağrı başarısızlığı; mesaj kullanıcıya gösterilebilir, ham sunucu ayrıntısı içermez. */
export class RemoteCallError extends Error {
  constructor(
    message: string,
    readonly code: string
  ) {
    super(message);
    this.name = 'RemoteCallError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Masaüstü `Result<T,E>` ({success,data|error}) ya da düz değer döndürebilir. */
export function unwrapResult(value: unknown): unknown {
  if (isRecord(value) && typeof value['success'] === 'boolean') {
    if (value['success']) return value['data'];
    const error = value['error'];
    const detail =
      isRecord(error) && typeof error['message'] === 'string'
        ? error['message']
        : isRecord(error) && typeof error['type'] === 'string'
          ? error['type']
          : 'işlem reddedildi';
    throw new RemoteCallError(`Masaüstü işlemi reddetti: ${detail}`, 'RESULT_ERROR');
  }
  return value;
}

export const MAC_UPDATE_REQUIRED_NOTE =
  "Bu özellik için Mac'teki Sovra uygulamasını güncellemen gerekir.";

export function isUnsupportedProcedureError(error: unknown): boolean {
  if (error instanceof WireError) {
    return error.code === 'UNKNOWN_PROCEDURE' || error.code === 'UNKNOWN_TOPIC';
  }
  if (error instanceof RemoteCallError) {
    return error.code === 'NOT_ALLOWED';
  }
  return false;
}

export function describeCallError(error: unknown): string {
  if (error instanceof RemoteCallError) return error.message;
  if (error instanceof WireError) {
    switch (error.code) {
      case 'UNKNOWN_PROCEDURE':
      case 'UNKNOWN_TOPIC':
        return MAC_UPDATE_REQUIRED_NOTE;
      case 'CONTRACT_MISMATCH':
        return 'İstek masaüstü tarafından geçersiz bulundu.';
      case 'DISCONNECTED':
        return 'Masaüstü ile bağlantı yok.';
      case 'TIMEOUT':
        return 'Masaüstü zamanında yanıt vermedi.';
      case 'SERIALIZATION':
        return 'Yanıt boyutu uzak aktarım sınırını aştı; sayfa yenileniyor.';
      case 'NOT_FOUND':
        return 'İstenen sohbet veya kaynak bulunamadı.';
      case 'CANCELLED':
        return 'İstek iptal edildi.';
    }
    return 'Masaüstü isteği tamamlayamadı.';
  }
  return 'Beklenmeyen bir hata oluştu.';
}

export type RemoteApi = {
  call(path: RemoteProcedure, input: unknown): Promise<unknown>;
  live<T>(topic: string, onChange: (value: T, meta: LiveChangeInfo) => void): LiveSubscription<T>;
  /** Bağlantı yeniden kurulduğunda haber verir; `useLive` hata sonrası hemen yeniden abone olur. */
  onReconnect?: (listener: () => void) => () => void;
};

/** `seed`: ilk anlık görüntü ya da yeniden bağlanma sonrası tazeleme (güncelleme değil). */
export type LiveChangeInfo = { seed: boolean };

export type LiveSubscription<T> = {
  /** İlk anlık görüntü alınınca çözülür; konu reddedilirse reddedilir. */
  ready: Promise<void>;
  current(): T | undefined;
  dispose(): void;
};

function handleFor<T>(connection: Connection, topic: string): LiveClientHandle<T> {
  return {
    topic,
    snapshot: () => connection.snapshot(topic) as never,
    attach: (push, options) => connection.attach(topic, push, options),
    asLiveSource() {
      return {
        snapshot: () => connection.snapshot(topic),
        subscribe: (cb, options) =>
          connection.attach(topic, cb, {
            onReattach: options?.onGap,
            onReattachError: options?.onError,
            signal: options?.signal,
          }),
      };
    },
  };
}

const LONG_REMOTE_PROCEDURES: ReadonlyMap<RemoteProcedure, number> = new Map<
  RemoteProcedure,
  number
>([
  ['sourceControl.review.files', 90_000],
  ['sourceControl.checkout.push.start', 120_000],
  ['pullRequests.mergePullRequest', 90_000],
  ['conversations.sideChat.send', 90_000],
  ['conversations.acp.attach', 90_000],
  ['conversations.acp.loadHistory', 90_000],
  ['conversations.orchestra.mergeWorker', 90_000],
  ['conversations.orchestra.mergeAllWorkers', 90_000],
  ['conversations.checkpoints.restore', 90_000],
  ['conversations.workflows.startRun', 90_000],
  ['voice.synthesizeRemote', 90_000],
  ['agents.colabQwenStart', 180_000],
  ['agents.colabAiStart', 120_000],
  ['agents.colabComputeStart', 180_000],
  ['agents.colabWorkStart', 180_000],
  ['agents.colabWorkClose', 120_000],
  ['agents.colabAssignMedia', 180_000],
  ['mediaStudio.bootstrap', 180_000],
  ['mediaStudio.generate', 180_000],
  ['mediaStudio.downloadPreset', 180_000],
  ['mediaStudio.assignMainMachine', 180_000],
  ['mediaStudio.readGalleryMedia', 90_000],
  ['storageCleanup.runNow', 120_000],
  ['logHealth.runDoctor', 90_000],
  ['atlas.writeCard', 90_000],
]);

const SEND_PROMPT_TIMEOUT_MS = 300_000;

export function createRemoteApi(
  connection: Connection,
  options?: { onReconnect?: (listener: () => void) => () => void }
): RemoteApi {
  return {
    async call(path, input) {
      if (!(REMOTE_PROCEDURES as readonly string[]).includes(path)) {
        throw new RemoteCallError('Bu işlem uzak erişimde desteklenmiyor.', 'NOT_ALLOWED');
      }
      if (path === 'conversations.acp.sendPrompt') {
        return connection.call(path, input, { timeoutMs: SEND_PROMPT_TIMEOUT_MS });
      }
      const longTimeoutMs = LONG_REMOTE_PROCEDURES.get(path);
      return longTimeoutMs !== undefined
        ? connection.call(path, input, { timeoutMs: longTimeoutMs })
        : connection.call(path, input);
    },
    ...(options?.onReconnect ? { onReconnect: options.onReconnect } : {}),
    live<T>(
      topic: string,
      onChange: (value: T, meta: LiveChangeInfo) => void
    ): LiveSubscription<T> {
      const replica = new ReplicaState<T>(handleFor<T>(connection, topic), {
        onChange: (value, meta) => onChange(value, { seed: meta.kind === 'seed' }),
      });
      let ready = false;
      const readyPromise = replica.ready.then(() => {
        ready = true;
      });
      // Reddedilen konu (ready) çağıran tarafından işlenir; yakalanmamış reddetme olmasın.
      readyPromise.catch(() => {});
      return {
        ready: readyPromise,
        current: () => (ready ? replica.current() : undefined),
        dispose: () => void replica.dispose().catch(() => {}),
      };
    },
  };
}

export type MobileGitChange = {
  path: string;
  status: string;
  additions: number;
  deletions: number;
};

export type MobileGitDiffHunk = {
  id: string;
  header: string;
  lines: string[];
};

export async function fetchChangedFiles(
  api: RemoteApi,
  workspaceId: string,
  targetKind: 'working-vs-index' | 'staged-vs-head'
): Promise<MobileGitChange[]> {
  const data = unwrapResult(
    await api.call('sourceControl.checkout.getChangedFiles', {
      workspaceId,
      target: { kind: targetKind },
    })
  );
  if (!isRecord(data) || !Array.isArray(data['files'])) return [];
  const out: MobileGitChange[] = [];
  for (const item of data['files']) {
    if (!isRecord(item) || typeof item['path'] !== 'string') continue;
    out.push({
      path: item['path'],
      status: typeof item['status'] === 'string' ? item['status'] : 'modified',
      additions: typeof item['additions'] === 'number' ? item['additions'] : 0,
      deletions: typeof item['deletions'] === 'number' ? item['deletions'] : 0,
    });
  }
  return out;
}

export async function fetchFileHunks(
  api: RemoteApi,
  workspaceId: string,
  path: string,
  scope: 'unstaged' | 'staged'
): Promise<MobileGitDiffHunk[]> {
  const data = unwrapResult(
    await api.call('sourceControl.checkout.getFileHunks', {
      workspaceId,
      path,
      scope,
    })
  );
  return parseGitHunks(data);
}

export function parseGitHunks(data: unknown): MobileGitDiffHunk[] {
  if (!isRecord(data) || !Array.isArray(data['hunks'])) return [];
  const out: MobileGitDiffHunk[] = [];
  for (const item of data['hunks']) {
    if (!isRecord(item) || typeof item['id'] !== 'string') continue;
    out.push({
      id: item['id'],
      header: typeof item['header'] === 'string' ? item['header'] : '',
      lines: Array.isArray(item['lines'])
        ? item['lines'].filter((line): line is string => typeof line === 'string')
        : [],
    });
  }
  return out;
}
