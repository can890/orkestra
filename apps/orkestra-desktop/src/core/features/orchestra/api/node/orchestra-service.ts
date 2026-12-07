import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { LOCAL_HOST_REF, type HostRef } from '@orkestra/core/primitives/host/api';
import {
  findCatalogModel,
  findLiveModelOption,
  type AcpSessionMcpServer,
  type LiveModelOption,
} from '@orkestra/core/runtimes/acp/api/client';
import type { Result } from '@orkestra/shared';
import type { Logger } from '@orkestra/shared/logger';
import { z } from 'zod';
import type {
  MergeAllWorkersItem,
  MergeAllWorkersResult,
  MergeWorkerResult,
  OrchestraBoardMessage,
  OrchestraBoardMessageKind,
  OrchestraSession,
  OrchestraSettings,
  OrchestraWorkerStatus,
  OrchestraWorkerSummary,
} from '@core/features/orchestra/api/orchestra';
import {
  orchestraBoardMessageSchema,
  orchestraSettingsSchema,
  orchestraWorkerMergeStatusSchema,
  type OrchestraWorkerAgent,
} from '@core/features/orchestra/api/orchestra';
import {
  capAntigravityModelEffort,
  cappedOrchestraEffort,
  capableOrchestraModels,
  difficultyRank,
  effortForDifficulty,
  isOrchestraDifficulty,
  isOrchestraEffort,
  isReservedForDifficulty,
  ORCHESTRA_DIFFICULTIES,
  orchestraEffortFromModel,
  orchestraModelProfile,
  recommendOrchestraModel,
  usableOrchestraModels,
  type OrchestraDifficulty,
  type OrchestraEffort,
  type OrchestraModelInput,
} from '@core/features/orchestra/api/orchestra-models';
import {
  createInitialTeamState,
  DEFAULT_OFF_LIMITS_PATTERNS,
  findOffLimitsMatches,
  findPathOwnershipOverlap,
  orchestraTeamStateSchema,
  parseVerifierReport,
  resolveTeamWorkerRole,
  TEAM_ROLE_KINDS,
  type OrchestraTeamWorkerRole,
} from '@core/features/orchestra/api/orchestra-team-blueprint';
import {
  agentCapacity,
  describeCapacity,
  isSaturated,
  saturationSummary,
  type ProviderUsageMap,
} from '@core/features/orchestra/node/orchestra-capacity';
import {
  buildConductorPlaybook,
  buildWorkerBrief,
  ORCHESTRA_MCP_SERVER_NAME,
  routingProfileFor,
} from '@core/features/orchestra/node/orchestra-playbook';
import {
  ORCHESTRA_BLUEPRINT_TOOLS,
  ORCHESTRA_CLASSIC_TOOLS,
  ORCHESTRA_VERIFIER_TOOLS,
  ORCHESTRA_WORKER_BOARD_TOOLS,
  type OrchestraToolName,
} from '@core/features/orchestra/node/orchestra-tools';
import {
  cleanupWorkerWorktree,
  createIsolatedWorkerWorktree,
  mergeWorkerWorktree,
} from './worker-worktree';
import type { ProviderUsage } from '@core/features/usage-limits/api/usage-limits';
import type { Conversation, CreateConversationParams } from '@core/primitives/conversations/api';
import type { SshClientProxy } from '@core/primitives/ssh/api/node/ssh-client-proxy';
import { ORCHESTRA_BRIDGE_ENV } from '@core/services/agent-tools/node/agent-tools-bridge';
import {
  AgentToolsHost,
  type AgentToolsBridgeHost,
} from '@core/services/agent-tools/node/agent-tools-host';
import { workspaceServerLayout } from '@core/services/hosts/node/workspace-server/layout';

type TurnItemLike = { kind: string; role?: string; promptId?: string; text?: string };

type TurnLike = {
  outcome?: { kind: string; reason?: string; message?: string };
  items: TurnItemLike[];
};

/** İşçi oturumunun canlı durumu (ACP oturumunun `state` canlı modeli). */
export type WorkerSessionState = {
  lifecycle: string;
  /** Konuşma tutuluyor ama sağlayıcı oturumu etkin değil (boşta kapatıldı, uygulama yeniden açıldı). */
  suspended: boolean;
  isGenerating: boolean;
  queuedPromptIds: string[];
};

/** Etkin oturumun model seçicisi. */
export type WorkerModelState = {
  /** Sağlayıcının bildirdiği, oturumun gerçekten kullandığı model. */
  selected: string | null;
  available: LiveModelOption[];
};

/** Ana süreç bağımlılıkları; konuşmalar denetleyicisi tarafından enjekte edilir. */
export type OrchestraServiceDeps = {
  dataDirectory: string;
  electronExecutable: string;
  /** Uzak (SSH) şefler için ters tünelin kurulacağı bağlantı; yoksa yalnızca yerel çalışır. */
  getSshProxy?: (connectionId: string) => SshClientProxy | undefined;
  /**
   * Diğer Orkestra araç sunucularıyla (ör. tarayıcı) paylaşılan RPC sunucusu, köprü betiği ve
   * uzak tüneller. Verilmezse servis yalnızca kendisi için bir örnek kurar ve kapatır.
   */
  agentTools?: AgentToolsBridgeHost;
  logger: Logger;
  createConversation(params: CreateConversationParams): Promise<Conversation>;
  /** Konuşmayı canlı oturumuyla birlikte siler; başlatılamayan işçiler sohbette kalmasın diye. */
  deleteConversation(input: {
    projectId: string;
    taskId: string;
    conversationId: string;
  }): Promise<void>;
  /** Konuşmanın ACP oturumunu bağlar (gerekirse ACP girdisini çözer). */
  attach(conversationId: string): Promise<Result<unknown, unknown>>;
  sendPrompt(input: {
    conversationId: string;
    promptId: string;
    prompt: { text: string; hiddenContext?: string };
  }): Promise<Result<unknown, unknown>>;
  cancelTurn(conversationId: string): Promise<Result<unknown, unknown>>;
  /** Kuyruktaki bir istemi siler; iptal edilen turun ardından kuyruk işçiyi yeniden başlatmasın. */
  deleteQueuedPrompt(input: {
    conversationId: string;
    id: string;
  }): Promise<Result<unknown, unknown>>;
  /** Oturumu sonlandırır (sağlayıcı süreci kapanır); konuşma sonradan yeniden bağlanabilir. */
  terminate(conversationId: string): Promise<Result<unknown, unknown>>;
  /** Geçmiş isteği, askıdaki oturumu etkinleştirir. */
  loadHistory(
    conversationId: string,
    limit: number
  ): Promise<Result<{ turns: TurnLike[]; unavailable?: true }, unknown>>;
  /** Oturumun canlı durumu; okunamazsa null. */
  sessionState(conversationId: string): Promise<WorkerSessionState | null>;
  /**
   * Etkin oturumun model seçicisi; sağlayıcı model seçimi sunmuyorsa null. Oturum etkin değilse
   * ya da okunamazsa hata fırlatır.
   */
  conductorConfiguration?(
    conversationId: string
  ): Promise<{ model: string | null; effort: string | null }>;
  sessionModel(conversationId: string): Promise<WorkerModelState | null>;
  /**
   * Düşünme seviyesini sağlayıcının en yakın seçeneğine ayarlar; uygulanan seçeneğin adını döner.
   * Sağlayıcı düşünme seviyesi sunmuyorsa null döner.
   */
  setEffort?: (
    conversationId: string,
    effort: OrchestraEffort,
    capAtHigh?: boolean
  ) => Promise<string | null>;
  /**
   * Oturumun modelini sağlayıcının kendi seçenek kimliğiyle değiştirir ve konuşma ayarına yazar
   * (yeniden açılışta da uygulansın diye); uygulanamazsa false döner.
   */
  setModel?: (conversationId: string, model: string) => Promise<boolean>;
  /** Bekleyen izin istekleri; okunamazsa null. */
  pendingPermissions(conversationId: string): Promise<PendingPermission[] | null>;
  resolvePermission(input: {
    conversationId: string;
    requestId: string;
    optionId: string;
  }): Promise<Result<unknown, unknown>>;
  /**
   * İşçi ajanların abonelik kullanım pencereleri (şefin makinesinde); okunamayan sağlayıcı null
   * döner. Verilmezse kullanım bilinmez sayılır ve seçim kullanımdan bağımsız yapılır.
   */
  providerUsage?: (
    conductorConversationId: string,
    providerIds: string[]
  ) => Promise<Record<string, ProviderUsage | null>>;
  /** Bekleme süreleri (ms); varsayılanlar üretim içindir, testler kısaltır. */
  timing?: { cancelGraceMs?: number; lostGraceMs?: number };
  /** Yerel görev çalışma alanının yolunu çözer (izole işçi worktree'leri için). */
  resolveWorkspacePath?: (conversationId: string) => Promise<string | null>;
};

export type PendingPermission = {
  requestId: string;
  options: Array<{ optionId: string; kind: string }>;
};

const workerRecordSchema = z.object({
  workerId: z.string(),
  providerId: z.string(),
  agentName: z.string(),
  model: z.string().nullable(),
  title: z.string(),
  role: z.string().nullable(),
  createdAt: z.number(),
  lastPromptId: z.string().nullable(),
  lastPromptAt: z.number().nullable(),
  settled: z.enum(['done', 'error', 'cancelled']).nullable(),
  /** Görünen model adı ve şefin seçim gerekçesi; eski kayıtlarda bulunmayabilir. */
  modelName: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  settledAt: z.number().nullable().optional(),
  difficulty: z.enum(ORCHESTRA_DIFFICULTIES).nullable().optional(),
  effort: z.string().nullable().optional(),
  inheritedModel: z.boolean().optional(),
  requestedEffort: z.enum(['low', 'medium', 'high', 'max']).optional(),
  /** Şefin araç satırında gösterdiği açıklama; sohbetteki satırı işçiyle eşlemek için. */
  description: z.string().nullable().optional(),
  /**
   * Son istemin görünen metninin özeti. Oturum yeniden açıldığında geçmiş istem kimliği
   * taşımadan yeniden oynatılır; tur bu özetle bulunur.
   */
  lastPromptText: z.string().nullable().optional(),
  /** Kesinleşen turun raporu ve hatası; sonraki okumalarda geçmiş yeniden yüklenmez. */
  report: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  /**
   * Sonuç belirlenemedi (oturum kayboldu, konuşma silindi, tur yarıda kesildi). Eski sürümler
   * kaydı okuyabilsin diye bu durumda `settled` 'error' olarak tutulur.
   */
  lost: z.literal(true).optional(),
  /** Paralel işçinin izole Git çalışma kopyası bilgileri. */
  worktreePath: z.string().nullable().optional(),
  branchName: z.string().nullable().optional(),
  mergeStatus: orchestraWorkerMergeStatusSchema.nullable().optional(),
  /** Blueprint rolü ve dosya sahipliği kısıtları. */
  teamRole: z.enum(TEAM_ROLE_KINDS).nullable().optional(),
  ownedPaths: z.array(z.string()).optional(),
  readOnly: z.boolean().optional(),
  offLimitsBlocked: z.array(z.string()).optional(),
});
type WorkerRecord = z.infer<typeof workerRecordSchema>;

const sessionRecordSchema = z.object({
  conversationId: z.string(),
  projectId: z.string(),
  taskId: z.string(),
  settings: orchestraSettingsSchema,
  workers: z.array(workerRecordSchema),
  /** Şef ve işçilerin ortak koordinasyon mesaj panosu. */
  board: z.array(orchestraBoardMessageSchema).optional(),
  /** Ajan Takımı (Blueprint) canlı aşama ve doğrulama durumu. */
  teamState: orchestraTeamStateSchema.optional(),
});
type SessionRecord = z.infer<typeof sessionRecordSchema>;

const providerStatsSchema = z.object({
  done: z.number(),
  error: z.number(),
  cancelled: z.number(),
  totalSeconds: z.number(),
});
type ProviderStats = z.infer<typeof providerStatsSchema>;

const storeSchema = z.object({
  version: z.literal(1),
  sessions: z.record(z.string(), sessionRecordSchema),
  stats: z.record(z.string(), providerStatsSchema),
});
type Store = z.infer<typeof storeSchema>;

type WorkerState = {
  status: OrchestraWorkerStatus;
  report: string | null;
  errorMessage: string | null;
};

type TerminalStatus = 'done' | 'error' | 'cancelled' | 'lost';

type CallFailure = { ok: false; reason: string; missing: boolean };
type HistoryRead = { ok: true; turns: TurnLike[] } | CallFailure;

const MAX_REPORT_CHARS = 12_000;
const MAX_STORED_REPORT_CHARS = 100_000;
const WAIT_POLL_MS = 2_000;
const DEFAULT_WAIT_SECONDS = 50;
const MAX_WAIT_SECONDS = 600;
const PERMISSION_WATCH_MS = 2_500;
const HISTORY_TURNS = 20;
const PROMPT_FINGERPRINT_CHARS = 160;
const CANCEL_GRACE_MS = 8_000;
const CANCEL_POLL_MS = 250;
/** Geçici kopmalar (SSH, yeniden bağlanma) işçiyi hemen kayıp saydırmasın. */
const LOST_GRACE_MS = 30_000;
const BUSY_LIFECYCLES = new Set(['starting', 'replaying', 'working', 'cancelling']);
const LOST_HINT =
  'Değişiklikleri git diff ile kontrol edin; gerekirse message_agent ile işçiden rapor isteyin ya da görevi yeniden dağıtın.';

export class OrchestraService {
  private store: Store = { version: 1, sessions: {}, stats: {} };
  private loaded: Promise<void> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  /** Belirteçler yalnızca bellekte tutulur; her uygulama açılışında yenilenir. */
  private readonly tokens = new Map<string, string>();
  private readonly conversationsByToken = new Map<string, string>();
  private permissionWatcher: ReturnType<typeof setInterval> | null = null;
  private permissionSweep: Promise<void> | null = null;
  private readonly tools: AgentToolsBridgeHost;
  /** Servisin kendi kurduğu (paylaşılmayan) araç altyapısı; kapanışta servis kapatır. */
  private readonly ownedTools: AgentToolsHost | null;
  private readonly unregisterTools: () => void;
  /** Şef ve sağlayıcı başına, işçi oturumlarının gerçekten sunduğu modeller (etkinleşmede öğrenilir). */
  private readonly liveModels = new Map<string, LiveModelOption[]>();
  /** Durumu belirlenemeyen işçilerin ilk başarısız gözlem zamanı. */
  private readonly unresolvedSince = new Map<string, number>();

  constructor(private readonly deps: OrchestraServiceDeps) {
    if (deps.agentTools) {
      this.ownedTools = null;
      this.tools = deps.agentTools;
    } else {
      const owned = createStandaloneAgentTools(deps);
      this.ownedTools = owned;
      this.tools = owned;
    }
    this.unregisterTools = this.tools.register({
      id: ORCHESTRA_MCP_SERVER_NAME,
      authenticate: (token) => this.conversationsByToken.get(token) ?? null,
      handle: (conversationId, method, params) => this.handleRpc(conversationId, method, params),
    });
  }

  private get storePath(): string {
    return join(this.deps.dataDirectory, 'orchestra', 'sessions.json');
  }

  private async ensureLoaded(): Promise<void> {
    this.loaded ??= (async () => {
      const raw = await readFile(this.storePath, 'utf8').catch(() => null);
      if (!raw) return;
      try {
        const parsed = storeSchema.safeParse(JSON.parse(raw));
        if (parsed.success) this.store = parsed.data;
        else this.deps.logger.warn('Orkestra: oturum kaydı şeması geçersiz, sıfırlanıyor');
      } catch (error) {
        this.deps.logger.warn('Orkestra: oturum kaydı okunamadı', { error: String(error) });
      }
    })();
    await this.loaded;
  }

  private persist(): Promise<void> {
    const snapshot = JSON.stringify(this.store, null, 2);
    this.writeChain = this.writeChain
      .then(async () => {
        await mkdir(dirname(this.storePath), { recursive: true });
        const temp = `${this.storePath}.${process.pid}.tmp`;
        await writeFile(temp, snapshot, { encoding: 'utf8', mode: 0o600 });
        await rename(temp, this.storePath);
      })
      .catch((error) => {
        this.deps.logger.warn('Orkestra: oturum kaydı yazılamadı', { error: String(error) });
      });
    return this.writeChain;
  }

  // ── Renderer yüzeyi ─────────────────────────────────────────────────────────

  async register(input: {
    conversationId: string;
    projectId: string;
    taskId: string;
    settings: OrchestraSettings;
  }): Promise<void> {
    await this.ensureLoaded();
    const settings = orchestraSettingsSchema.parse(input.settings);
    const existing = this.store.sessions[input.conversationId];
    const teamState = settings.teamBlueprint?.enabled
      ? (existing?.teamState ?? createInitialTeamState(settings.teamBlueprint))
      : undefined;
    this.store.sessions[input.conversationId] = {
      conversationId: input.conversationId,
      projectId: input.projectId,
      taskId: input.taskId,
      settings,
      workers: existing?.workers ?? [],
      ...(existing?.board ? { board: existing.board } : {}),
      ...(teamState ? { teamState } : {}),
    };
    await this.persist();
  }

  async get(conversationId: string): Promise<OrchestraSession | null> {
    await this.ensureLoaded();
    const session = this.store.sessions[conversationId];
    if (!session) return null;
    return {
      conversationId,
      settings: session.settings,
      workers: session.workers.map(toSummary),
      board: session.board ?? [],
      ...(session.teamState ? { teamState: session.teamState } : {}),
    };
  }

  async board(conversationId: string): Promise<OrchestraBoardMessage[]> {
    await this.ensureLoaded();
    const session = this.store.sessions[conversationId] ?? this.findSessionByWorker(conversationId)?.session;
    return session?.board ? [...session.board] : [];
  }

  async postBoard(input: {
    conversationId: string;
    author?: string;
    to?: string;
    kind?: OrchestraBoardMessageKind;
    text: string;
  }): Promise<OrchestraBoardMessage> {
    await this.ensureLoaded();
    const direct = this.store.sessions[input.conversationId];
    const workerMatch = direct ? null : this.findSessionByWorker(input.conversationId);
    const session = direct ?? workerMatch?.session;
    if (!session) throw new Error('Bu konuşma bir Orkestra oturumuna ait değil.');
    const message: OrchestraBoardMessage = {
      id: randomUUID(),
      author: input.author?.trim() || workerMatch?.worker.title || 'Kullanıcı',
      ...(input.to?.trim() ? { to: input.to.trim() } : {}),
      kind: input.kind ?? 'update',
      text: input.text.trim().slice(0, 4000),
      createdAt: Date.now(),
    };
    const board = session.board ?? [];
    board.push(message);
    session.board = board.length > 100 ? board.slice(-100) : board;
    await this.persist();
    return message;
  }

  async mergeWorker(input: {
    conversationId: string;
    workerId: string;
    cleanup?: boolean;
    allowOffLimits?: boolean;
  }): Promise<MergeWorkerResult> {
    await this.ensureLoaded();
    const session = this.store.sessions[input.conversationId];
    if (!session) {
      return { ok: false, merged: false, message: 'Orkestra oturumu bulunamadı.' };
    }
    const worker = session.workers.find((item) => item.workerId === input.workerId);
    if (!worker) {
      return { ok: false, merged: false, message: 'İşçi bulunamadı.' };
    }
    if (!worker.worktreePath || !worker.branchName) {
      return {
        ok: true,
        merged: true,
        commitsMerged: 0,
        message: 'Bu işçi ana çalışma kopyasında çalıştı; ayrıca birleştirme gerekmiyor.',
      };
    }
    const baseWorkspacePath = await this.deps.resolveWorkspacePath?.(session.conversationId);
    if (!baseWorkspacePath) {
      return { ok: false, merged: false, message: 'Ana çalışma klasörü çözümlenemedi.' };
    }
    const blueprint = session.settings.teamBlueprint?.enabled ? session.settings.teamBlueprint : null;
    const offLimitsPatterns =
      blueprint && blueprint.offLimitsWall
        ? blueprint.offLimitsPatterns?.length
          ? blueprint.offLimitsPatterns
          : [...DEFAULT_OFF_LIMITS_PATTERNS]
        : undefined;
    const result = await mergeWorkerWorktree({
      baseWorkspacePath,
      worktreePath: worker.worktreePath,
      branchName: worker.branchName,
      commitMessage: `chore(orkestra): ${worker.title}`,
      ...(offLimitsPatterns ? { offLimitsPatterns } : {}),
      ...(input.allowOffLimits ? { allowOffLimits: true } : {}),
    });
    if (result.offLimitsBlocked && result.offLimitsBlocked.length > 0) {
      worker.offLimitsBlocked = result.offLimitsBlocked;
      if (session.teamState) {
        session.teamState.offLimitsViolations += result.offLimitsBlocked.length;
      }
      await this.persist();
      await this.postBoard({
        conversationId: input.conversationId,
        author: 'Koruma Duvarı',
        kind: 'result',
        text: `${worker.title} dalı engellendi: ${result.offLimitsBlocked.join(', ')} (açık onay gerekli).`,
      }).catch(() => undefined);
    } else if (result.ok && result.merged) {
      delete worker.offLimitsBlocked;
      worker.mergeStatus = 'merged';
      if (input.cleanup !== false) {
        await cleanupWorkerWorktree({
          baseWorkspacePath,
          worktreePath: worker.worktreePath,
          branchName: worker.branchName,
        });
        worker.mergeStatus = 'cleaned';
      }
      await this.persist();
    } else if (result.conflicted) {
      worker.mergeStatus = 'conflict';
      await this.persist();
    }
    return result;
  }

  async cancelWorker(input: {
    conversationId: string;
    workerId: string;
  }): Promise<{ workerId: string; cancelled: boolean; status: OrchestraWorkerStatus }> {
    await this.ensureLoaded();
    const session = this.store.sessions[input.conversationId];
    if (!session) {
      throw new Error('Orkestra oturumu bulunamadı.');
    }
    const worker = requireWorker(session, input.workerId);
    const result = await this.cancelAgent(session, worker);
    return {
      workerId: result.worker_id,
      cancelled: result.cancelled,
      status: result.status,
    };
  }

  async mergeAllWorkers(input: {
    conversationId: string;
    cleanup?: boolean;
    allowOffLimits?: boolean;
  }): Promise<MergeAllWorkersResult> {
    await this.ensureLoaded();
    const session = this.store.sessions[input.conversationId];
    if (!session) {
      return {
        ok: false,
        mergedCount: 0,
        failedCount: 0,
        skippedCount: 0,
        results: [],
        message: 'Orkestra oturumu bulunamadı.',
      };
    }
    const isolated = session.workers.filter(
      (worker): worker is WorkerRecord & { worktreePath: string; branchName: string } =>
        Boolean(worker.worktreePath && worker.branchName)
    );
    const pending = isolated.filter(
      (worker) => worker.mergeStatus !== 'merged' && worker.mergeStatus !== 'cleaned'
    );
    const skippedCount = isolated.length - pending.length;
    if (pending.length === 0) {
      return {
        ok: true,
        mergedCount: 0,
        failedCount: 0,
        skippedCount,
        results: [],
        message: 'Birleştirilecek bekleyen izole işçi dalı yok.',
      };
    }

    const results: MergeAllWorkersItem[] = [];
    let mergedCount = 0;
    let failedCount = 0;

    // Dallar sırayla birleştirilir; böylece ana Git dizininde eşzamanlı kilit/index çakışması oluşmaz.
    for (const worker of pending) {
      const merged = await this.mergeWorker({
        conversationId: input.conversationId,
        workerId: worker.workerId,
        cleanup: input.cleanup,
        allowOffLimits: input.allowOffLimits,
      });
      if (merged.ok && merged.merged) mergedCount += 1;
      else failedCount += 1;
      results.push({
        workerId: worker.workerId,
        title: worker.title,
        branchName: worker.branchName,
        ok: merged.ok,
        merged: merged.merged,
        ...(merged.conflicted !== undefined ? { conflicted: merged.conflicted } : {}),
        message: merged.message,
      });
    }

    const summary =
      failedCount === 0
        ? `${mergedCount} izole işçi dalı tek seferde temizce birleştirildi.`
        : `${mergedCount} dal birleştirildi, ${failedCount} dalda çakışma veya hata var.`;

    if (mergedCount > 0 || failedCount > 0) {
      await this.postBoard({
        conversationId: input.conversationId,
        author: 'Sistem',
        kind: 'result',
        text: summary,
      }).catch(() => undefined);
    }

    return {
      ok: failedCount === 0,
      mergedCount,
      failedCount,
      skippedCount,
      results,
      message: summary,
    };
  }

  private findSessionByWorker(
    workerId: string
  ): { session: SessionRecord; worker: WorkerRecord } | null {
    for (const session of Object.values(this.store.sessions)) {
      const worker = session.workers.find((item) => item.workerId === workerId);
      if (worker) return { session, worker };
    }
    return null;
  }

  async conductorContext(conversationId: string): Promise<string | null> {
    await this.ensureLoaded();
    const session = this.store.sessions[conversationId];
    return session ? buildConductorPlaybook(session.settings) : null;
  }

  /** Şef (tam araçlar) ya da işçi (ortak mesaj panosu) oturumuna eklenecek MCP köprüsü. */
  async conductorMcpServers(
    conversationId: string,
    host?: HostRef
  ): Promise<AcpSessionMcpServer[] | null> {
    await this.ensureLoaded();
    const isConductor = Boolean(this.store.sessions[conversationId]);
    const isWorker = !isConductor && Boolean(this.findSessionByWorker(conversationId));
    if (!isConductor && !isWorker) return null;
    const token = this.tokenFor(conversationId);
    // Uzak şefin köprüsü, SSH ters tüneliyle bu makinedeki RPC sunucusuna bağlanır; ortam
    // değişkenleri şef köprüsünün ilk sürümündeki adlarla verilir.
    const server = await this.tools.bridgeServer({
      name: ORCHESTRA_MCP_SERVER_NAME,
      host: host ?? LOCAL_HOST_REF,
      token,
      env: ORCHESTRA_BRIDGE_ENV,
    });
    if (!server) return null;
    if (isConductor) this.ensurePermissionWatcher();
    return [server];
  }

  private tokenFor(conversationId: string): string {
    let token = this.tokens.get(conversationId);
    if (!token) {
      token = randomBytes(32).toString('hex');
      this.tokens.set(conversationId, token);
      this.conversationsByToken.set(token, conversationId);
    }
    return token;
  }

  async dispose(): Promise<void> {
    this.unregisterTools();
    if (this.permissionWatcher) clearInterval(this.permissionWatcher);
    this.permissionWatcher = null;
    await this.permissionSweep;
    await this.ownedTools?.dispose();
    await this.writeChain;
  }

  // ── Şef araçları ───────────────────────────────────────────────────────────

  private async handleRpc(
    conversationId: string,
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    await this.ensureLoaded();
    const session = this.store.sessions[conversationId];
    const workerOwner = session ? null : this.findSessionByWorker(conversationId);
    if (!session && !workerOwner) throw new Error('Bu konuşma bir Orkestra oturumuna ait değil.');
    if (method === 'describe') {
      if (workerOwner) {
        const isVerifier =
          workerOwner.worker.teamRole === 'verifier' || workerOwner.worker.readOnly === true;
        return {
          instructions: isVerifier
            ? 'You are the read-only independent verifier. Inspect diffs, re-run proof commands, post concise updates with board_post, and call record_verdict(verdict="accept" | "reject", summary=...) when done.'
            : 'You are a parallel Orchestra worker. Use board_post and board_read to coordinate interfaces, progress, and findings with sibling workers and the conductor.',
          tools: isVerifier ? ORCHESTRA_VERIFIER_TOOLS : ORCHESTRA_WORKER_BOARD_TOOLS,
        };
      }
      return {
        instructions: buildConductorPlaybook(session!.settings),
        tools: session!.settings.teamBlueprint?.enabled
          ? ORCHESTRA_BLUEPRINT_TOOLS
          : ORCHESTRA_CLASSIC_TOOLS,
      };
    }
    if (method !== 'call') throw new Error(`Bilinmeyen yöntem: ${method}`);
    const name = String(params.name ?? '') as OrchestraToolName;
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    if (workerOwner) {
      const isVerifier =
        workerOwner.worker.teamRole === 'verifier' || workerOwner.worker.readOnly === true;
      const allowed = isVerifier
        ? name === 'board_post' || name === 'board_read' || name === 'record_verdict'
        : name === 'board_post' || name === 'board_read';
      if (!allowed) {
        return {
          text: isVerifier
            ? 'Salt-okunur doğrulayıcı yalnızca pano araçlarını ve record_verdict aracını kullanabilir.'
            : 'İşçi ajanlar yalnızca ortak pano araçlarını (board_post, board_read) kullanabilir.',
          isError: true,
        };
      }
    }
    const targetSession = session ?? workerOwner!.session;
    const defaultAuthor = workerOwner ? workerOwner.worker.title : 'Şef';
    try {
      const result = await this.callTool(targetSession, name, args, defaultAuthor);
      return { text: JSON.stringify(result, null, 2) };
    } catch (error) {
      return { text: error instanceof Error ? error.message : String(error), isError: true };
    }
  }

  private async callTool(
    session: SessionRecord,
    name: OrchestraToolName,
    args: Record<string, unknown>,
    defaultAuthor = 'Şef'
  ): Promise<unknown> {
    switch (name) {
      case 'list_agents':
        return this.listAgents(session);
      case 'spawn_agent':
        return this.spawnAgent(session, args);
      case 'message_agent':
        return this.messageAgent(session, args);
      case 'wait_for_agents':
        return this.waitForAgents(session, args);
      case 'get_agent_result': {
        const worker = requireWorker(session, args.worker_id);
        return this.describeWorker(session, worker, args.full === true);
      }
      case 'list_workers':
        return {
          workers: await Promise.all(
            session.workers.map((worker) => this.describeWorker(session, worker, false, true))
          ),
        };
      case 'cancel_agent':
        return this.cancelAgent(session, requireWorker(session, args.worker_id));
      case 'board_post': {
        const text = requireString(args.text, 'text').trim();
        const kindRaw = typeof args.kind === 'string' ? args.kind : 'update';
        const kind: OrchestraBoardMessageKind =
          kindRaw === 'brief' || kindRaw === 'question' || kindRaw === 'result' ? kindRaw : 'update';
        return this.postBoard({
          conversationId: session.conversationId,
          author: typeof args.author === 'string' && args.author.trim() ? args.author.trim() : defaultAuthor,
          to: typeof args.to === 'string' && args.to.trim() ? args.to.trim() : undefined,
          kind,
          text,
        });
      }
      case 'board_read': {
        const limitRaw = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : 30;
        const limit = Math.min(100, Math.max(1, Math.round(limitRaw)));
        const all = session.board ?? [];
        return { total: all.length, messages: all.slice(-limit) };
      }
      case 'merge_worker': {
        const worker = requireWorker(session, args.worker_id);
        return this.mergeWorker({
          conversationId: session.conversationId,
          workerId: worker.workerId,
          cleanup: args.cleanup !== false,
        });
      }
      case 'merge_all_workers': {
        return this.mergeAllWorkers({
          conversationId: session.conversationId,
          cleanup: args.cleanup !== false,
        });
      }
      case 'record_verdict': {
        return this.recordVerdict(session, args, defaultAuthor);
      }
      default:
        throw new Error(`Bilinmeyen araç: ${String(name)}`);
    }
  }

  private async recordVerdict(
    session: SessionRecord,
    args: Record<string, unknown>,
    author: string
  ) {
    const verdictRaw = requireString(args.verdict, 'verdict').trim().toLowerCase();
    if (verdictRaw !== 'accept' && verdictRaw !== 'reject') {
      throw new Error('"verdict" alanı "accept" veya "reject" olmalıdır.');
    }
    const summary = requireString(args.summary, 'summary').trim().slice(0, 400);
    const fixNotes =
      typeof args.fix_notes === 'string' && args.fix_notes.trim() ? args.fix_notes.trim() : null;
    const blueprint = session.settings.teamBlueprint?.enabled ? session.settings.teamBlueprint : null;
    const maxFixRounds = blueprint?.maxFixRounds ?? 2;
    const state =
      session.teamState ?? (blueprint ? createInitialTeamState(blueprint) : undefined);

    if (state) {
      state.proofSummary = summary;
      if (verdictRaw === 'accept') {
        state.verifierStatus = 'accepted';
        state.stage = blueprint?.enableScribeLoop ? 'scribe' : 'ready';
      } else {
        state.verifierStatus = 'rejected';
        state.verifierFixRound += 1;
        state.stage = 'verifying';
      }
      session.teamState = state;
      await this.persist();
    }

    await this.postBoard({
      conversationId: session.conversationId,
      author: author === 'Şef' ? 'Müfettiş' : author,
      kind: 'result',
      text: `${verdictRaw === 'accept' ? 'ONAYLANDI (ACCEPT)' : 'REDDEDİLDİ (REJECT)'}: ${summary}${fixNotes ? ` — ${fixNotes.slice(0, 300)}` : ''}`,
    }).catch(() => undefined);

    const fixRound = state?.verifierFixRound ?? 0;
    const remainingFixRounds = Math.max(0, maxFixRounds - fixRound);
    return {
      ok: true,
      verdict: verdictRaw,
      summary,
      fix_round: fixRound,
      max_fix_rounds: maxFixRounds,
      remaining_fix_rounds: remainingFixRounds,
      ...(verdictRaw === 'reject' && remainingFixRounds === 0
        ? {
            stop_hook:
              'Maximum fix rounds reached. Stop automatic fix loops and report remaining failures clearly to the user.',
          }
        : {}),
    };
  }

  private async listAgents(session: SessionRecord) {
    const running = await this.runningWorkers(session);
    const usage = await this.readUsage(session);
    const now = Date.now();
    return {
      max_parallel: session.settings.maxParallel === 0 ? 'unlimited' : session.settings.maxParallel,
      running_workers: running.length,
      routing_notes: session.settings.routingNotes.trim() || null,
      ...(session.settings.teamBlueprint?.enabled
        ? {
            team_blueprint: {
              preset: session.settings.teamBlueprint.presetName,
              roles: {
                lead: session.settings.teamBlueprint.lead,
                worker: session.settings.teamBlueprint.worker,
                verifier: session.settings.teamBlueprint.verifier,
                scribe: session.settings.teamBlueprint.scribe,
              },
              guardrails: {
                lead_no_code_edit: session.settings.teamBlueprint.leadNoCodeEdit,
                enforce_proof_gate: session.settings.teamBlueprint.enforceProofGate,
                off_limits_wall: session.settings.teamBlueprint.offLimitsWall,
                max_fix_rounds: session.settings.teamBlueprint.maxFixRounds,
              },
              state: session.teamState ?? null,
            },
          }
        : {}),
      model_rules: [
        'Classify every subtask as trivial, standard, hard or critical and pass it as difficulty.',
        'Omit agent and model to inherit the conductor provider and model. If another provider is requested, choose from its model list.',
        'You do not need to use every agent; several workers may use the same agent and model.',
        'Older-generation and excluded models are not offered and will be rejected.',
        'The conductor model is inheritable regardless of the catalog restrictions for alternate models. Worker reasoning inherits the conductor setting and is capped at high.',
        'Orkestra verifies the model each worker session really runs. If the provider cannot run the chosen model, the worker is removed and the error lists usable models.',
        'capacity shows each agent\'s subscription usage windows. An agent whose capacity.status is "saturated" (a window at or above 90%) is rejected by spawn_agent while another agent can take the subtask; prefer agents with headroom and keep "tight" agents for smaller work. "unknown" means usage could not be read: treat the agent as available.',
      ],
      agents: session.settings.workers.map((agent) => {
        const profile = routingProfileFor(agent.providerId);
        const models = this.workerModels(session, agent);
        const stats = this.store.stats[agent.providerId];
        const settled = stats ? stats.done + stats.error + stats.cancelled : 0;
        const recommended = Object.fromEntries(
          ORCHESTRA_DIFFICULTIES.map((difficulty) => [
            difficulty,
            recommendOrchestraModel(agent.providerId, models, difficulty)?.id ?? null,
          ])
        );
        const unavailable = agent.models
          .filter((model) => !models.includes(model))
          .map((model) => model.id);
        return {
          agent: agent.providerId,
          name: agent.name,
          family: profile.family,
          strengths: profile.strengths,
          avoid_for: profile.avoidFor,
          best_roles: profile.bestRoles,
          cost: profile.cost,
          speed: profile.speed,
          recommended_model_by_difficulty: models.length > 0 ? recommended : null,
          models: usableOrchestraModels(agent.providerId, models).map((model) => ({
            id: model.id,
            name: model.name,
            role: model.profile.role,
            max_difficulty: model.profile.maxDifficulty,
            ...(model.profile.reserved ? { reserved_for: 'critical' } : {}),
            note: model.profile.note,
          })),
          ...(unavailable.length > 0 ? { not_offered_by_session: unavailable } : {}),
          running: running.filter((worker) => worker.providerId === agent.providerId).length,
          capacity: describeCapacity(usage[agent.providerId], now),
          observed:
            stats && settled > 0
              ? {
                  tasks: settled,
                  success_rate: Math.round((stats.done / settled) * 100) / 100,
                  avg_minutes: Math.round((stats.totalSeconds / settled / 60) * 10) / 10,
                }
              : null,
        };
      }),
    };
  }

  /**
   * Modeli doğrular ya da zorluğa göre seçer. Yasaklı modeller, aynı sağlayıcıda yenisi varken
   * eski nesil modeller, kritik olmayan işler için kıt modeller ve işin zorluğuna yetmeyen
   * modeller reddedilir. `models`, oturumun gerçekten sunduğu modellerle sınırlanmış katalogdur.
   */
  private selectWorkerModel(
    agent: OrchestraWorkerAgent,
    models: OrchestraWorkerAgent['models'],
    requested: string | null,
    difficulty: OrchestraDifficulty
  ): { model: OrchestraWorkerAgent['models'][number] | null; autoSelected: boolean } {
    if (agent.models.length === 0) {
      if (requested)
        throw new Error(`${agent.name} model seçimi desteklemiyor; model alanını boş bırakın.`);
      return { model: null, autoSelected: false };
    }
    if (models.length === 0) {
      throw new Error(
        `${agent.name} oturumu bu orkestranın tanıdığı modellerin hiçbirini sunmuyor. Başka bir ajan seçin.`
      );
    }
    const recommended = recommendOrchestraModel(agent.providerId, models, difficulty);
    const suggestion = recommended ? `${recommended.id} (${recommended.name})` : null;
    if (!requested) {
      if (!recommended) {
        throw new Error(
          `${agent.name} için "${difficulty}" zorluğunu karşılayan model yok. Daha güçlü modeli olan başka bir ajan seçin.`
        );
      }
      const model = models.find((candidate) => candidate.id === recommended.id) ?? null;
      return { model, autoSelected: true };
    }
    const usable = usableOrchestraModels(agent.providerId, models);
    const model = models.find((candidate) => candidate.id === requested);
    if (!model) {
      const list = usable.map((candidate) => candidate.id).join(', ');
      if (agent.models.some((candidate) => candidate.id === requested)) {
        throw new Error(`"${requested}" ${agent.name} oturumunda sunulmuyor. Modeller: ${list}`);
      }
      throw new Error(`"${requested}" ${agent.name} için geçerli değil. Modeller: ${list}`);
    }
    const profile = orchestraModelProfile(agent.providerId, model);
    const alternative = suggestion ? ` Bunun yerine: ${suggestion}.` : '';
    if (profile.role === 'excluded') {
      throw new Error(`${model.name} işçi modeli olarak kullanılmaz.${alternative}`);
    }
    if (profile.role === 'legacy' && usable.some((candidate) => candidate.id !== model.id)) {
      throw new Error(`${model.name} eski nesil bir model.${alternative}`);
    }
    if (isReservedForDifficulty(profile, difficulty)) {
      throw new Error(
        `${model.name} yalnızca kritik ("critical") işlerde kullanılır; bu iş "${difficulty}".${alternative}`
      );
    }
    if (difficultyRank(profile.maxDifficulty) < difficultyRank(difficulty)) {
      throw new Error(
        `${model.name} "${difficulty}" zorluğundaki bir iş için yetersiz (en fazla "${profile.maxDifficulty}").${alternative}`
      );
    }
    return { model, autoSelected: false };
  }

  private async spawnAgent(session: SessionRecord, args: Record<string, unknown>) {
    const conductorProvider = session.settings.conductorProviderId;
    const blueprint = session.settings.teamBlueprint?.enabled ? session.settings.teamBlueprint : null;
    const role = typeof args.role === 'string' && args.role.trim() ? args.role.trim() : null;
    const teamRole: OrchestraTeamWorkerRole | null = blueprint
      ? resolveTeamWorkerRole(args.team_role, role)
      : args.team_role === 'worker' || args.team_role === 'verifier' || args.team_role === 'scribe'
        ? args.team_role
        : null;
    const blueprintSlot = blueprint && teamRole ? blueprint[teamRole] : null;
    const readOnly = args.read_only === true || teamRole === 'verifier';
    const ownedPaths = Array.isArray(args.owned_paths)
      ? args.owned_paths
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map((item) => item.trim())
      : [];
    const proofCommands = Array.isArray(args.proof_commands)
      ? args.proof_commands
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map((item) => item.trim())
      : [];

    const explicitAgent =
      typeof args.agent === 'string' && args.agent.trim() ? args.agent.trim() : null;
    const providerId = explicitAgent ?? blueprintSlot?.providerId ?? conductorProvider;
    const configuredAgent = session.settings.workers.find(
      (worker) => worker.providerId === providerId
    );
    const agent =
      configuredAgent ??
      (providerId === conductorProvider ? { providerId, name: providerId, models: [] } : undefined);
    const task = requireString(args.task, 'task');
    if (!agent) {
      const allowed = session.settings.workers.map((worker) => worker.providerId).join(', ');
      throw new Error(`"${providerId}" bu orkestrada kullanılamaz. Kullanılabilir: ${allowed}`);
    }
    if (!isOrchestraDifficulty(args.difficulty)) {
      throw new Error(`"difficulty" alanı gerekli: ${ORCHESTRA_DIFFICULTIES.join(', ')}.`);
    }
    // Blueprint güvenlik kontrolleri: koruma duvarı + sıfır dosya çakışması + max düzeltme turu.
    if (blueprint) {
      if (blueprint.offLimitsWall && !readOnly && ownedPaths.length > 0) {
        const offLimitsHit = findOffLimitsMatches(ownedPaths, blueprint.offLimitsPatterns);
        if (offLimitsHit.length > 0) {
          throw new Error(
            `Koruma duvarı: "${offLimitsHit.join(', ')}" korunan yollardır. Kullanıcının açık onayı olmadan işçiye atanamaz.`
          );
        }
      }
      if (!readOnly && teamRole === 'worker' && ownedPaths.length > 0) {
        const activeWorkers = await this.runningWorkers(session);
        for (const sibling of activeWorkers) {
          if (sibling.readOnly || !sibling.ownedPaths?.length) continue;
          const overlap = findPathOwnershipOverlap(ownedPaths, sibling.ownedPaths);
          if (overlap) {
            throw new Error(
              `Dosya sahipliği çakışması: "${overlap.left}" yolu şu an çalışan "${sibling.title}" işçisinin "${overlap.right}" alanıyla çakışıyor. Çakışmayan yollar verin veya önce wait_for_agents ile bekleyin.`
            );
          }
        }
      }
      if (
        teamRole === 'verifier' &&
        session.teamState &&
        session.teamState.verifierFixRound > blueprint.maxFixRounds
      ) {
        throw new Error(
          `Doğrulayıcı en fazla ${blueprint.maxFixRounds} düzeltme turuna izin verir. Otomatik döngüyü durdurup mevcut durumu kullanıcıya raporlayın.`
        );
      }
    }
    const difficulty = args.difficulty;
    const conductor = await this.deps.conductorConfiguration?.(session.conversationId);
    const conductorModel = conductor?.model ?? session.settings.conductorModel;
    const nativeOrchestrator =
      conductorProvider === 'antigravity' && /orchestrator/i.test(conductorModel ?? '');
    const explicitModel =
      typeof args.model === 'string' && args.model.trim() ? args.model.trim() : null;
    const requestedModel =
      explicitModel ??
      (blueprintSlot && blueprintSlot.modelId !== '__default__' ? blueprintSlot.modelId : null);
    // Blueprint modunda işçiler asla pahalı şef modelini miras almaz; her rol kendi katmanını kullanır.
    const inheritedModel =
      !blueprint &&
      (!requestedModel || (conductorModel && sameModel(requestedModel, conductorModel))) &&
      !nativeOrchestrator &&
      providerId === conductorProvider
        ? conductorModel
        : null;
    const models = this.workerModels(session, agent);
    const effectiveDifficulty: OrchestraDifficulty =
      teamRole === 'verifier' ? 'critical' : teamRole === 'scribe' ? 'trivial' : difficulty;
    const selection = inheritedModel
      ? {
          model: {
            id: inheritedModel,
            name: models.find((item) => item.id === inheritedModel)?.name ?? inheritedModel,
          },
          autoSelected: true,
        }
      : blueprintSlot && requestedModel && !explicitModel
        ? (() => {
            const matched = models.find((item) => sameModel(item.id, requestedModel));
            if (matched) return { model: matched, autoSelected: true };
            return this.selectWorkerModel(agent, models, null, effectiveDifficulty);
          })()
        : this.selectWorkerModel(agent, models, requestedModel, effectiveDifficulty);
    const blueprintAllowsMax =
      blueprintSlot !== null &&
      (blueprintSlot.effort === 'xhigh' ||
        blueprintSlot.effort === 'max' ||
        /-(xhigh|max|ultra)$/i.test(blueprintSlot.modelId));
    const model =
      providerId === 'antigravity' && selection.model && !nativeOrchestrator && !blueprintAllowsMax
        ? { ...selection.model, id: capAntigravityModelEffort(selection.model.id) }
        : selection.model;
    const { autoSelected } = selection;
    const blueprintEffort: OrchestraEffort | undefined = blueprintSlot
      ? blueprintSlot.effort === 'xhigh' || blueprintSlot.effort === 'max'
        ? 'max'
        : blueprintSlot.effort
      : undefined;
    const effort: OrchestraEffort =
      blueprintEffort ??
      cappedOrchestraEffort(conductor?.effort) ??
      (conductorProvider === 'antigravity'
        ? orchestraEffortFromModel(conductorModel)
        : undefined) ??
      cappedOrchestraEffort(args.effort) ??
      cappedOrchestraEffort(effortForDifficulty(difficulty)) ??
      'high';
    const reason = requireString(args.reason, 'reason').trim();
    const capacityWarning = await this.checkCapacity(session, agent, effectiveDifficulty);
    const modelName = model?.name ?? null;
    if (session.settings.maxParallel > 0) {
      const running = await this.runningWorkers(session);
      if (running.length >= session.settings.maxParallel) {
        throw new Error(
          `Paralel sınırına ulaşıldı (${session.settings.maxParallel}). Önce wait_for_agents ile bir işçinin bitmesini bekleyin.`
        );
      }
    }
    const title = (typeof args.title === 'string' && args.title.trim()) || summarizeTitle(task);
    const workerId = randomUUID();
    // Salt-okunur doğrulayıcı ve yazman bütünleşik görev ağacında çalışır; yalnızca kod yazan işçilere izole worktree açılır.
    const shouldIsolate =
      Boolean(session.settings.isolateWorktrees) && !readOnly && teamRole !== 'scribe';
    let isolatedWorktree: { worktreePath: string; branchName: string } | null = null;
    if (shouldIsolate && this.deps.resolveWorkspacePath) {
      try {
        const basePath = await this.deps.resolveWorkspacePath(session.conversationId);
        if (basePath) {
          isolatedWorktree = await createIsolatedWorkerWorktree(basePath, workerId);
        }
      } catch (error) {
        this.deps.logger.warn('Orkestra: izole işçi worktree açılamadı, ana klasörde devam ediliyor', {
          workerId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // Sağlayıcının bu model için kendi kimliği biliniyorsa (ör. "opus[1m]") o kaydedilir;
    // oturum yeniden açıldığında da aynı model uygulanır.
    const liveModel = model ? this.liveOptionFor(session, agent.providerId, model) : null;
    const rolePrefix =
      teamRole === 'verifier'
        ? '🔍 Müfettiş'
        : teamRole === 'scribe'
          ? '📝 Yazman'
          : blueprint
            ? '⚡ İşçi'
            : '🎼';
    await this.deps.createConversation({
      id: workerId,
      projectId: session.projectId,
      taskId: session.taskId,
      provider: providerId as CreateConversationParams['provider'],
      title: `${rolePrefix} ${agent.name}${modelName ? ` · ${modelName}` : ''} · ${title}`.slice(0, 120),
      autoApprove: session.settings.autoApproveWorkers,
      ...(isolatedWorktree ? { sessionCwd: isolatedWorktree.worktreePath } : {}),
      ...(model ? { model: liveModel?.id ?? model.id } : {}),
      ...(!nativeOrchestrator ? { effort } : {}),
      type: 'acp',
    });
    const worker: WorkerRecord = {
      workerId,
      providerId,
      agentName: agent.name,
      model: model?.id ?? null,
      title,
      role,
      createdAt: Date.now(),
      lastPromptId: null,
      lastPromptAt: null,
      settled: null,
      modelName,
      reason,
      settledAt: null,
      difficulty,
      effort: null,
      inheritedModel: inheritedModel !== null,
      ...(!nativeOrchestrator && (blueprint || effort !== 'max') ? { requestedEffort: effort } : {}),
      description:
        typeof args.description === 'string' && args.description.trim()
          ? args.description.trim()
          : null,
      ...(teamRole ? { teamRole } : {}),
      ...(ownedPaths.length > 0 ? { ownedPaths } : {}),
      ...(readOnly ? { readOnly: true } : {}),
      ...(isolatedWorktree
        ? {
            worktreePath: isolatedWorktree.worktreePath,
            branchName: isolatedWorktree.branchName,
            mergeStatus: 'pending' as const,
          }
        : {}),
    };
    session.workers.push(worker);
    if (blueprint) {
      const state = session.teamState ?? createInitialTeamState(blueprint);
      if (teamRole === 'verifier') {
        state.stage = 'verifying';
        state.verifierStatus = 'running';
      } else if (teamRole === 'scribe') {
        state.stage = 'scribe';
        state.scribeStatus = 'running';
      } else {
        state.stage = 'swarm';
      }
      session.teamState = state;
    }
    const board = session.board ?? [];
    board.push({
      id: randomUUID(),
      author: 'Şef',
      to: title,
      kind: 'brief',
      text: `${agent.name}${teamRole ? ` (@${teamRole})` : ''} görevlendirildi: ${title}${ownedPaths.length > 0 ? ` [${ownedPaths.join(', ')}]` : ''}${isolatedWorktree ? ` (${isolatedWorktree.branchName})` : ''}`,
      createdAt: Date.now(),
    });
    session.board = board.length > 100 ? board.slice(-100) : board;
    await this.persist();

    try {
      await this.startWorker(session, agent, worker, {
        effort: nativeOrchestrator
          ? isOrchestraEffort(args.effort)
            ? args.effort
            : effortForDifficulty(difficulty)
          : effort,
        capAtHigh: blueprint ? !blueprintAllowsMax : !nativeOrchestrator,
        difficulty: effectiveDifficulty,
        model,
      });
      await this.deliver(
        worker,
        task,
        buildWorkerBrief({
          title,
          role,
          isolated: Boolean(isolatedWorktree),
          branchName: isolatedWorktree?.branchName ?? null,
          teamRole,
          ownedPaths,
          readOnly,
          offLimitsWall: Boolean(blueprint?.offLimitsWall),
          offLimitsPatterns: blueprint?.offLimitsPatterns,
          enforceProofGate: Boolean(blueprint?.enforceProofGate),
          proofCommands,
        })
      );
    } catch (error) {
      // Başlatılamayan işçi ne kayıtta ne sohbette kalsın; sohbet satırları işçilerle sırayla eşleşir.
      await this.discardWorker(session, worker);
      throw error;
    }
    const efficient =
      model && !inheritedModel && !blueprint && difficulty === 'trivial'
        ? recommendOrchestraModel(agent.providerId, models, 'trivial')
        : null;
    return {
      worker_id: workerId,
      agent: providerId,
      model: worker.model ?? 'agent default',
      model_name: worker.modelName ?? worker.model ?? 'agent default',
      model_auto_selected: autoSelected,
      difficulty,
      ...(teamRole ? { team_role: teamRole } : {}),
      ...(readOnly ? { read_only: true } : {}),
      ...(ownedPaths.length > 0 ? { owned_paths: ownedPaths } : {}),
      effort: worker.effort ?? 'provider default',
      ...(worker.requestedEffort && cappedOrchestraEffort(worker.effort) !== worker.requestedEffort
        ? { requested_effort: worker.requestedEffort }
        : {}),
      title,
      reason,
      status: 'running',
      ...(isolatedWorktree
        ? {
            isolated_worktree: true,
            branch_name: isolatedWorktree.branchName,
          }
        : {}),
      ...(efficient && model && efficient.id !== model.id
        ? { note: `More efficient for trivial work: ${efficient.id} (${efficient.name}).` }
        : {}),
      ...(capacityWarning ? { capacity_warning: capacityWarning } : {}),
      hint: 'Spawn other independent workers now, then call wait_for_agents.',
    };
  }

  /**
   * İşçi oturumunu bağlayıp etkinleştirir, istenen modeli uygular, düşünme seviyesini ayarlar ve
   * oturumun gerçekten çalıştırdığı modeli doğrular. İstenen model uygulanamadıysa ya da etkin
   * model ürün kurallarını çiğniyorsa hata fırlatır.
   */
  private async startWorker(
    session: SessionRecord,
    agent: OrchestraWorkerAgent,
    worker: WorkerRecord,
    options: {
      effort: OrchestraEffort;
      capAtHigh: boolean;
      difficulty: OrchestraDifficulty;
      model: OrchestraModelInput | null;
    }
  ): Promise<void> {
    const activation = await this.activateWorker(worker.workerId);
    if (!activation.ok) throw new Error(`${agent.name} başlatılamadı: ${activation.reason}`);
    // Model önce uygulanır: model değişince sağlayıcının düşünme seçenekleri de değişebilir.
    let resolved = await this.resolveWorkerModel(session, agent, worker.workerId, options.model);
    if (!resolved.mismatch) {
      worker.effort = await this.applyEffort(worker.workerId, options.effort, options.capAtHigh);
      // Son durum, düşünme seviyesi de ayarlandıktan sonra yeniden doğrulanır.
      resolved = await this.resolveWorkerModel(session, agent, worker.workerId, options.model);
      if (options.capAtHigh && agent.providerId === 'antigravity' && resolved.effective) {
        const actualModel = resolved.effective.id;
        if (capAntigravityModelEffort(actualModel) !== actualModel) {
          throw new Error('Antigravity işçiyi yüksek eforun üzerindeki bir modelle başlattı.');
        }
        worker.effort ??= orchestraEffortFromModel(actualModel) ?? null;
      }
    }
    const problem =
      resolved.mismatch ??
      (worker.inheritedModel
        ? null
        : modelRuleViolation(agent, resolved.effective, options.difficulty));
    if (problem) {
      throw new Error(
        `${agent.name} işçisi başlatılmadı ve konuşması kaldırıldı: ${problem} ${this.usableModelsNote(session, agent, options.difficulty)}`
      );
    }
    if (!worker.model && resolved.effective) {
      worker.model = resolved.effective.id;
      worker.modelName = resolved.effective.name;
    }
  }

  /** Oturumu bağlar ve etkinleştirir; model ve düşünme seçenekleri ancak oturum başlayınca bilinir. */
  private async activateWorker(workerId: string): Promise<{ ok: true } | CallFailure> {
    const attached = await settleCall(() => this.deps.attach(workerId));
    if (!attached.ok) return attached;
    // Geçmiş isteği askıdaki oturumu etkinleştirir.
    const history = await settleCall(() => this.deps.loadHistory(workerId, 1));
    return history.ok ? { ok: true } : history;
  }

  /**
   * Oturumun gerçekten çalıştırdığı modeli bulur ve istenen modeli uygular. Sağlayıcılar modelleri
   * kendi kimlikleriyle sunar (Claude: "opus[1m]"); istenen katalog modeli oturumun seçeneğiyle
   * eşlenir ve oturum başka bir modeldeyse o seçenek uygulanır. Sağlayıcı modeli hiç sunmuyorsa
   * (hesap kademesi, eski uzak CLI) oturum sessizce varsayılanla açılmıştır; bu `mismatch` döner.
   */
  private async resolveWorkerModel(
    session: SessionRecord,
    agent: OrchestraWorkerAgent,
    workerId: string,
    requested: OrchestraModelInput | null
  ): Promise<{ effective: LiveModelOption | null; mismatch: string | null }> {
    let read = await this.readWorkerModel(workerId);
    if (read.state && read.state.available.length > 0) {
      this.rememberLiveModels(session, agent.providerId, read.state.available);
    }
    if (!requested) return { effective: selectedOption(read.state), mismatch: null };
    if (!read.state) {
      return {
        effective: null,
        mismatch: read.error
          ? `${agent.name} oturumunun etkin modeli doğrulanamadı (${read.error}).`
          : `${agent.name} oturumu model seçimi sunmuyor; ${requested.name} uygulanamadı.`,
      };
    }
    // Seçenek listesi bildirmeyen sağlayıcıda yalnızca seçili model karşılaştırılabilir.
    const offered =
      read.state.available.length > 0 ? read.state.available : selectedOptions(read.state);
    const target = findLiveModelOption(requested, offered);
    if (!target) {
      const current = selectedOption(read.state);
      return {
        effective: current,
        mismatch: `${agent.name} oturumu ${requested.name} modelini sunmuyor${current ? `; oturum ${current.name} ile açıldı` : ''}.`,
      };
    }
    if (
      !sameModel(read.state.selected ?? '', target.id) &&
      (await this.applyModel(workerId, target.id))
    ) {
      read = await this.readWorkerModel(workerId);
    }
    const current = selectedOption(read.state);
    if (!current || !sameModel(current.id, target.id)) {
      return {
        effective: current,
        mismatch: `${requested.name} istendi ama ${agent.name} oturumu bu modele geçmedi${current ? `; oturum ${current.name} ile çalışıyor` : ''}.`,
      };
    }
    return { effective: current, mismatch: null };
  }

  private async readWorkerModel(
    workerId: string
  ): Promise<{ state: WorkerModelState | null; error: string | null }> {
    try {
      return { state: await this.deps.sessionModel(workerId), error: null };
    } catch (error) {
      const reason = describeError(error);
      this.deps.logger.warn('Orkestra: işçinin etkin modeli okunamadı', {
        worker: workerId,
        error: reason,
      });
      return { state: null, error: reason };
    }
  }

  /** Oturumun modelini sağlayıcının kendi kimliğiyle değiştirir; uygulanamazsa false döner. */
  private async applyModel(workerId: string, model: string): Promise<boolean> {
    if (!this.deps.setModel) return false;
    try {
      return await this.deps.setModel(workerId, model);
    } catch (error) {
      this.deps.logger.warn('Orkestra: işçi modeli uygulanamadı', {
        worker: workerId,
        model,
        error: String(error),
      });
      return false;
    }
  }

  private liveModelKey(session: SessionRecord, providerId: string): string {
    return `${session.conversationId}\u0000${providerId}`;
  }

  /** Sağlayıcı oturumunun sunduğu modelleri hatırlar; sonraki seçimler bunlarla sınırlanır. */
  private rememberLiveModels(
    session: SessionRecord,
    providerId: string,
    available: readonly LiveModelOption[]
  ): void {
    this.liveModels.set(this.liveModelKey(session, providerId), [...available]);
  }

  /** Katalog modelinin oturumdaki karşılığı; oturumun sunduğu modeller henüz bilinmiyorsa null. */
  private liveOptionFor(
    session: SessionRecord,
    providerId: string,
    model: OrchestraModelInput
  ): LiveModelOption | null {
    const live = this.liveModels.get(this.liveModelKey(session, providerId));
    return live ? findLiveModelOption(model, live) : null;
  }

  /** Şefin seçebileceği modeller: ayarlardaki katalog, oturumun sunduğu modellerle kesiştirilir. */
  /** İşçi ajanların kullanım pencereleri; okunamazsa boş (hepsi bilinmiyor). */
  private async readUsage(session: SessionRecord): Promise<ProviderUsageMap> {
    if (!this.deps.providerUsage) return {};
    try {
      return await this.deps.providerUsage(
        session.conversationId,
        session.settings.workers.map((worker) => worker.providerId)
      );
    } catch (error) {
      this.deps.logger.warn('Orkestra: kullanım bilgisi okunamadı', { error: String(error) });
      return {};
    }
  }

  /**
   * Seçilen ajanın abonelik penceresi doluysa (≥%90) ve işi üstlenebilecek, dolu olmayan başka bir
   * ajan varsa başlatmayı reddeder. Başka seçenek yoksa işçi yine başlar ve uyarı döner. Kullanımı
   * bilinmeyen ajanlar kullanılabilir sayılır.
   */
  private async checkCapacity(
    session: SessionRecord,
    agent: OrchestraWorkerAgent,
    difficulty: OrchestraDifficulty
  ): Promise<string | null> {
    if (!this.deps.providerUsage) return null;
    const usage = await this.readUsage(session);
    const now = Date.now();
    const capacity = agentCapacity(usage, agent.providerId, now);
    if (!isSaturated(capacity)) return null;
    const alternatives = session.settings.workers.filter(
      (other) =>
        other.providerId !== agent.providerId &&
        !isSaturated(agentCapacity(usage, other.providerId, now)) &&
        (other.models.length === 0 ||
          recommendOrchestraModel(other.providerId, this.workerModels(session, other), difficulty))
    );
    const summary = saturationSummary(agent.name, capacity, now);
    if (alternatives.length > 0) {
      const names = alternatives.map((other) => `${other.providerId} (${other.name})`).join(', ');
      throw new Error(`${summary} Spawn this subtask on another agent instead: ${names}.`);
    }
    return `${summary} No other agent can take this subtask, so it was started anyway; keep its scope small.`;
  }

  private workerModels(
    session: SessionRecord,
    agent: OrchestraWorkerAgent
  ): OrchestraWorkerAgent['models'] {
    const live = this.liveModels.get(this.liveModelKey(session, agent.providerId));
    if (!live) return agent.models;
    return agent.models.filter((model) => findLiveModelOption(model, live) !== null);
  }

  /** Şefin yeniden deneyebileceği modeller; uygun model yoksa başka bir ajan önerir. */
  private usableModelsNote(
    session: SessionRecord,
    agent: OrchestraWorkerAgent,
    difficulty: OrchestraDifficulty
  ): string {
    const usable = capableOrchestraModels(
      agent.providerId,
      this.workerModels(session, agent),
      difficulty
    );
    if (usable.length === 0) {
      return `${agent.name} bu oturumda "${difficulty}" zorluğuna uygun bir model sunmuyor; başka bir ajan seçin.`;
    }
    const list = usable.map((model) => `${model.id} (${model.name})`).join(', ');
    return `Bu iş için kullanılabilir ${agent.name} modelleri: ${list}.`;
  }

  /** Başlatılamayan işçiyi kayıttan ve sohbetten (canlı oturumuyla birlikte) kaldırır. */
  private async discardWorker(session: SessionRecord, worker: WorkerRecord): Promise<void> {
    const index = session.workers.indexOf(worker);
    if (index >= 0) session.workers.splice(index, 1);
    this.unresolvedSince.delete(worker.workerId);
    await this.persist();
    try {
      await this.deps.deleteConversation({
        projectId: session.projectId,
        taskId: session.taskId,
        conversationId: worker.workerId,
      });
    } catch (error) {
      this.deps.logger.warn('Orkestra: başlatılamayan işçinin konuşması silinemedi', {
        worker: worker.workerId,
        error: String(error),
      });
    }
  }

  /** Düşünme seviyesini sağlayıcının en yakın seçeneğine ayarlar; oturum etkin olmalıdır. */
  private async applyEffort(
    conversationId: string,
    effort: OrchestraEffort,
    capAtHigh = true
  ): Promise<string | null> {
    if (!this.deps.setEffort) return null;
    try {
      return await this.deps.setEffort(conversationId, effort, capAtHigh);
    } catch (error) {
      this.deps.logger.warn('Orkestra: düşünme seviyesi ayarlanamadı', {
        conversationId,
        error: String(error),
      });
      if (capAtHigh) throw error;
      return null;
    }
  }

  private async messageAgent(session: SessionRecord, args: Record<string, unknown>) {
    const worker = requireWorker(session, args.worker_id);
    const message = requireString(args.message, 'message');
    const activation = await this.activateWorker(worker.workerId);
    if (!activation.ok) throw new Error(`İşçiye ulaşılamadı: ${activation.reason}`);
    // Oturum yeniden açıldıysa sağlayıcı modeli düşürmüş olabilir: model yeniden uygulanır, işçi
    // kurala aykırı bir modelle sürmez; kurala uygun başka bir modelde kaldıysa kayıt güncellenir.
    const agent = session.settings.workers.find(
      (candidate) => candidate.providerId === worker.providerId
    ) ?? { providerId: worker.providerId, name: worker.agentName, models: [] };
    const requested = worker.model
      ? (agent.models.find((model) => model.id === worker.model) ?? {
          id: worker.model,
          name: worker.modelName ?? worker.model,
        })
      : null;
    const resolved = await this.resolveWorkerModel(session, agent, worker.workerId, requested);
    const violation = worker.inheritedModel
      ? resolved.mismatch
      : modelRuleViolation(agent, resolved.effective, worker.difficulty ?? null);
    if (violation) {
      throw new Error(`İşçiye mesaj gönderilmedi: ${violation} Yeni bir işçi başlatın.`);
    }
    if (resolved.mismatch && resolved.effective) {
      worker.model = resolved.effective.id;
      worker.modelName = resolved.effective.name;
    }
    if (worker.requestedEffort)
      worker.effort = await this.applyEffort(
        worker.workerId,
        worker.requestedEffort,
        !(session.settings.teamBlueprint?.enabled && worker.requestedEffort === 'max')
      );
    await this.deliver(worker, message);
    return {
      worker_id: worker.workerId,
      status: 'running',
      ...(resolved.mismatch ? { note: resolved.mismatch } : {}),
    };
  }

  private async deliver(worker: WorkerRecord, text: string, hiddenContext?: string): Promise<void> {
    const promptId = randomUUID();
    const sent = await settleCall(() =>
      this.deps.sendPrompt({
        conversationId: worker.workerId,
        promptId,
        prompt: { text, ...(hiddenContext ? { hiddenContext } : {}) },
      })
    );
    if (!sent.ok) throw new Error(`İstem gönderilemedi: ${sent.reason}`);
    worker.lastPromptId = promptId;
    worker.lastPromptAt = Date.now();
    worker.lastPromptText = promptFingerprint(text);
    worker.settled = null;
    worker.settledAt = null;
    worker.report = null;
    worker.errorMessage = null;
    delete worker.lost;
    this.unresolvedSince.delete(worker.workerId);
    await this.persist();
    this.ensurePermissionWatcher();
  }

  /**
   * İşçinin turunu gerçekten durdurur: kuyruktaki istemleri siler (iptal edilen turun ardından
   * işçiyi yeniden başlatmasınlar), turu iptal eder ve oturum durana kadar bekler. Sağlayıcı
   * iptale uymazsa oturumu sonlandırır. Sonuç kayda yazılır.
   */
  private async cancelAgent(session: SessionRecord, worker: WorkerRecord) {
    if (!worker.lastPromptId || worker.settled !== null) {
      const state = await this.workerState(session, worker);
      return {
        worker_id: worker.workerId,
        cancelled: false,
        status: state.status,
        note: 'İşçinin çalışan bir görevi yok.',
      };
    }
    const before = await this.deps.sessionState(worker.workerId);
    const live = before !== null && !before.suspended && before.lifecycle !== 'closed';
    for (const id of before?.queuedPromptIds ?? []) {
      const removed = await settleCall(() =>
        this.deps.deleteQueuedPrompt({ conversationId: worker.workerId, id })
      );
      if (!removed.ok) {
        this.deps.logger.warn('Orkestra: işçinin kuyruktaki istemi silinemedi', {
          worker: worker.workerId,
          error: removed.reason,
        });
      }
    }
    const cancelled = await settleCall(() => this.deps.cancelTurn(worker.workerId));
    let terminated = false;
    if (!(await this.waitUntilStopped(worker.workerId))) {
      // Sağlayıcı iptale uymadı: işçi ortak worktree'de çalışmayı sürdürmesin diye oturumu kapat.
      const result = await settleCall(() => this.deps.terminate(worker.workerId));
      if (!result.ok) {
        throw new Error(
          `İşçi durdurulamadı: ${cancelled.ok ? result.reason : `${cancelled.reason}; ${result.reason}`}`
        );
      }
      terminated = true;
    }
    // Duran canlı oturumda iptal edilen turun kısmi çıktısı rapor olarak saklanır. Tur iptalden
    // hemen önce bittiyse gerçek sonucu yazılır.
    const observed = live && !terminated ? await this.observeTurn(worker) : null;
    if (worker.settled === null) {
      const outcome =
        observed && observed.status !== 'lost'
          ? observed
          : { status: 'cancelled' as const, report: observed?.report ?? null, errorMessage: null };
      await this.settle(session, worker, outcome);
    }
    const final = settledState(worker);
    return {
      worker_id: worker.workerId,
      cancelled: final.status === 'cancelled',
      status: final.status,
      ...(terminated
        ? {
            note: 'İşçi iptale yanıt vermediği için oturumu sonlandırıldı; message_agent ile yeniden kullanılabilir.',
          }
        : {}),
    };
  }

  /** İptalden sonra oturumun durmasını bekler; süre dolarken hâlâ çalışıyorsa false döner. */
  private async waitUntilStopped(conversationId: string): Promise<boolean> {
    const deadline = Date.now() + (this.deps.timing?.cancelGraceMs ?? CANCEL_GRACE_MS);
    for (;;) {
      const state = await this.deps.sessionState(conversationId);
      if (!state || !isBusy(state)) return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await delay(Math.min(CANCEL_POLL_MS, remaining));
    }
  }

  private async waitForAgents(session: SessionRecord, args: Record<string, unknown>) {
    const ids = Array.isArray(args.worker_ids)
      ? args.worker_ids.filter((id): id is string => typeof id === 'string')
      : [];
    const workers = ids.length
      ? ids.map((id) => requireWorker(session, id))
      : session.workers.filter((worker) => worker.lastPromptId !== null);
    if (workers.length === 0) return { workers: [], note: 'Beklenecek işçi yok.' };
    const mode = args.mode === 'any' ? 'any' : 'all';
    const timeoutSeconds = clampNumber(
      args.timeout_seconds,
      DEFAULT_WAIT_SECONDS,
      5,
      MAX_WAIT_SECONDS
    );
    const deadline = Date.now() + timeoutSeconds * 1000;
    let states = await Promise.all(workers.map((worker) => this.workerState(session, worker)));
    const finished = () => states.filter((state) => isTerminal(state.status)).length;
    while (
      Date.now() < deadline &&
      (mode === 'all' ? finished() < workers.length : finished() === 0)
    ) {
      await delay(Math.min(WAIT_POLL_MS, Math.max(0, deadline - Date.now())));
      states = await Promise.all(workers.map((worker) => this.workerState(session, worker)));
    }
    const allDone = finished() === workers.length;
    return {
      complete: mode === 'all' ? allDone : finished() > 0,
      workers: workers.map((worker, index) => formatWorker(worker, states[index]!, false)),
      ...(allDone
        ? {}
        : { note: 'Some workers are still running. Call wait_for_agents again to keep waiting.' }),
    };
  }

  private async describeWorker(
    session: SessionRecord,
    worker: WorkerRecord,
    full: boolean,
    brief = false
  ) {
    const state = await this.workerState(session, worker);
    const formatted = formatWorker(worker, state, full);
    if (brief) return { ...formatted, report: undefined };
    return formatted;
  }

  private async runningWorkers(session: SessionRecord): Promise<WorkerRecord[]> {
    const active = session.workers.filter(
      (worker) => worker.lastPromptId !== null && worker.settled === null
    );
    const states = await Promise.all(active.map((worker) => this.workerState(session, worker)));
    return active.filter((_, index) => !isTerminal(states[index]!.status));
  }

  /**
   * İşçinin son isteminin durumu. Kesinleşen sonuç (rapor dahil) ilk gözlendiğinde kayda yazılır;
   * sonraki okumalar geçmişi yeniden yüklemez, böylece oturum kapansa da sonuç kaybolmaz.
   */
  private async workerState(session: SessionRecord, worker: WorkerRecord): Promise<WorkerState> {
    if (!worker.lastPromptId) return { status: 'starting', report: null, errorMessage: null };
    if (worker.settled !== null) return settledState(worker);
    const promptId = worker.lastPromptId;
    const observed = await this.observeTurn(worker);
    if (worker.settled !== null) return settledState(worker);
    // Gözlem sürerken yeni bir istem gönderildiyse eski tur yeni istemi kesinleştirmesin.
    if (observed && worker.lastPromptId === promptId) {
      await this.settle(session, worker, observed);
      return settledState(worker);
    }
    const pending = await this.pendingAfterAutoApprove(session, worker.workerId);
    return {
      status: pending > 0 ? 'awaiting-permission' : 'running',
      report: null,
      errorMessage: null,
    };
  }

  /**
   * Son istemin turunu geçmişte arar. Tur bittiyse ya da sonucu belirlenemiyorsa kesin durumu,
   * hâlâ sürüyorsa null döndürür.
   */
  private async observeTurn(worker: WorkerRecord): Promise<WorkerState | null> {
    const history = await this.readHistory(worker.workerId);
    if (!history.ok) {
      if (history.missing) {
        return lostState(`İşçi konuşması bulunamadı (silinmiş olabilir). ${LOST_HINT}`);
      }
      return this.lostAfterGrace(
        worker.workerId,
        `İşçinin oturumuna ulaşılamadı (${history.reason}). ${LOST_HINT}`
      );
    }
    // Canlı oturumda tur, istem kimliğiyle kesin olarak bulunur.
    const live = history.turns.find((turn) =>
      turn.items.some((item) => isUserMessage(item) && item.promptId === worker.lastPromptId)
    );
    if (live?.outcome) return outcomeState(live, live.outcome);
    // Oturum yeniden açıldıysa (uygulama yeniden başladı, boşta kapatıldı, çöktü) geçmiş istem
    // kimliği ve tur sonucu olmadan yeniden oynatılır; tur istem metninden bulunur. Önceki
    // etkinleşmeye ait bir tur artık çalışıyor olamaz.
    const replayed = live ?? findReplayedTurn(history.turns, worker.lastPromptText);
    if (replayed) return replayedState(replayed);
    const state = await this.deps.sessionState(worker.workerId);
    if (!state) {
      return this.lostAfterGrace(worker.workerId, `İşçi oturumunun durumu okunamadı. ${LOST_HINT}`);
    }
    if (isBusy(state)) {
      // Tur sürüyor ya da istem kuyrukta.
      this.unresolvedSince.delete(worker.workerId);
      return null;
    }
    return lostState(`İşçinin son görevi oturum geçmişinde bulunamadı. ${LOST_HINT}`);
  }

  /**
   * İşçinin geçmişini okur. Uygulama yeniden başladıysa çalışma zamanı işçiyi henüz tanımıyor
   * olabilir ("not attached"): oturum bir kez yeniden bağlanıp geçmiş tekrar istenir.
   */
  private async readHistory(workerId: string): Promise<HistoryRead> {
    const first = await this.tryLoadHistory(workerId);
    if (first.ok || first.missing) return first;
    const attached = await settleCall(() => this.deps.attach(workerId));
    if (!attached.ok) return attached;
    return this.tryLoadHistory(workerId);
  }

  private async tryLoadHistory(workerId: string): Promise<HistoryRead> {
    const result = await settleCall(() => this.deps.loadHistory(workerId, HISTORY_TURNS));
    if (!result.ok) return result;
    if (result.data.unavailable) {
      return { ok: false, reason: 'oturum geçmişi şu an alınamıyor', missing: false };
    }
    return { ok: true, turns: result.data.turns };
  }

  /** Belirlenemeyen durum kısa bir süre sürerse işçi kayıp sayılır; geçici kopmalar affedilir. */
  private lostAfterGrace(workerId: string, message: string): WorkerState | null {
    const now = Date.now();
    const since = this.unresolvedSince.get(workerId) ?? now;
    this.unresolvedSince.set(workerId, since);
    const grace = this.deps.timing?.lostGraceMs ?? LOST_GRACE_MS;
    return now - since >= grace ? lostState(message) : null;
  }

  /**
   * ACP oturumlarında otomatik onay bir başlatma bayrağı değildir; izin istekleri oturuma düşer.
   * Otomatik onay açıkken istekler, sağlayıcıdan bağımsız olarak bir "izin ver" seçeneğiyle
   * yanıtlanır. Kalan (yanıtlanamayan) istek sayısını döndürür.
   */
  private async pendingAfterAutoApprove(
    session: SessionRecord,
    conversationId: string
  ): Promise<number> {
    const pending = await this.deps.pendingPermissions(conversationId);
    if (!pending?.length) return 0;
    if (!session.settings.autoApproveWorkers) return pending.length;
    let remaining = 0;
    for (const request of pending) {
      const option =
        request.options.find((candidate) => candidate.kind === 'allow_once') ??
        request.options.find((candidate) => candidate.kind === 'allow_always');
      if (!option) {
        remaining += 1;
        continue;
      }
      const result = await this.deps.resolvePermission({
        conversationId,
        requestId: request.requestId,
        optionId: option.optionId,
      });
      if (!result.success) remaining += 1;
    }
    return remaining;
  }

  /** Otomatik onaylı oturumlarda, şef beklemiyorken de işçilerin takılmamasını sağlar. */
  private ensurePermissionWatcher(): void {
    if (this.permissionWatcher) return;
    this.permissionWatcher = setInterval(() => {
      if (this.permissionSweep) return;
      this.permissionSweep = this.sweepPermissions()
        .catch((error) => {
          this.deps.logger.warn('Orkestra: izin taraması başarısız', { error: String(error) });
        })
        .finally(() => {
          this.permissionSweep = null;
        });
    }, PERMISSION_WATCH_MS);
    this.permissionWatcher.unref?.();
  }

  private async sweepPermissions(): Promise<void> {
    // Uzak tünellerin SSH yeniden bağlanınca tazelenmesi paylaşılan araç altyapısındadır.
    let active = 0;
    for (const session of Object.values(this.store.sessions)) {
      if (!session.settings.autoApproveWorkers) continue;
      // Şef, bu uygulama oturumunda MCP köprüsü verilmişse etkin kabul edilir.
      const targets = [
        ...(this.tokens.has(session.conversationId) ? [session.conversationId] : []),
        ...session.workers
          .filter((worker) => worker.lastPromptId !== null && worker.settled === null)
          .map((worker) => worker.workerId),
      ];
      active += targets.length;
      await Promise.all(
        targets.map((id) => this.pendingAfterAutoApprove(session, id).catch(() => 0))
      );
    }
    if (active === 0 && this.permissionWatcher) {
      clearInterval(this.permissionWatcher);
      this.permissionWatcher = null;
    }
  }

  /** Kesinleşen durumu raporuyla birlikte kayda yazar; ilk gözlem kazanır. */
  private async settle(
    session: SessionRecord,
    worker: WorkerRecord,
    state: WorkerState
  ): Promise<void> {
    const status = state.status;
    if (worker.settled !== null || !isTerminal(status)) return;
    const lost = status === 'lost';
    worker.settled = lost ? 'error' : status;
    if (lost) worker.lost = true;
    else delete worker.lost;
    worker.report = clampStoredReport(state.report);
    worker.errorMessage = state.errorMessage;
    worker.settledAt = Date.now();
    this.unresolvedSince.delete(worker.workerId);
    // Kayıp işçiler (yeniden başlatma, silinen konuşma) sağlayıcının başarı istatistiğini bozmaz.
    if (!lost) {
      const stats: ProviderStats = this.store.stats[worker.providerId] ?? {
        done: 0,
        error: 0,
        cancelled: 0,
        totalSeconds: 0,
      };
      if (status === 'done') stats.done += 1;
      else if (status === 'cancelled') stats.cancelled += 1;
      else stats.error += 1;
      stats.totalSeconds += Math.max(0, (Date.now() - (worker.lastPromptAt ?? Date.now())) / 1000);
      this.store.stats[worker.providerId] = stats;
    }
    // Blueprint canlı aşama güncellemesi: doğrulayıcı ve yazman bitince durum otomatik ilerler.
    const blueprint = session.settings.teamBlueprint?.enabled ? session.settings.teamBlueprint : null;
    if (blueprint && session.teamState && status === 'done') {
      if (worker.teamRole === 'verifier' && session.teamState.verifierStatus === 'running') {
        const parsed = parseVerifierReport(worker.report);
        if (parsed.proofSummary && !session.teamState.proofSummary) {
          session.teamState.proofSummary = parsed.proofSummary;
        }
        if (parsed.verdict === 'accepted') {
          session.teamState.verifierStatus = 'accepted';
          session.teamState.stage = blueprint.enableScribeLoop ? 'scribe' : 'ready';
        } else if (parsed.verdict === 'rejected') {
          session.teamState.verifierStatus = 'rejected';
          session.teamState.verifierFixRound += 1;
          session.teamState.stage = 'verifying';
        }
      } else if (worker.teamRole === 'scribe') {
        session.teamState.scribeStatus = 'done';
        session.teamState.stage = 'ready';
      }
    }
    this.deps.logger.info('Orkestra: işçi tamamlandı', {
      conductor: session.conversationId,
      worker: worker.workerId,
      provider: worker.providerId,
      status,
    });
    await this.persist();
  }
}

/** Paylaşılan altyapı verilmediğinde şefin önceki yerleşimiyle kendi köprü altyapısı. */
function createStandaloneAgentTools(deps: OrchestraServiceDeps): AgentToolsHost {
  const getProxy = deps.getSshProxy;
  return new AgentToolsHost({
    localDirectory: join(deps.dataDirectory, 'orchestra'),
    nodeExecutable: deps.electronExecutable,
    logger: deps.logger,
    ...(getProxy
      ? {
          remote: {
            getProxy,
            nodePath: (home: string) => posix.join(workspaceServerLayout(home).currentLink, 'node'),
            directory: '.orkestra/orchestra',
          },
        }
      : {}),
  });
}

function toSummary(worker: WorkerRecord): OrchestraWorkerSummary {
  const status: OrchestraWorkerStatus =
    worker.settled === 'done'
      ? 'done'
      : worker.settled === 'cancelled'
        ? 'cancelled'
        : worker.settled === 'error'
          ? worker.lost
            ? 'lost'
            : 'error'
          : worker.lastPromptId
            ? 'running'
            : 'starting';
  return {
    workerId: worker.workerId,
    providerId: worker.providerId,
    agentName: worker.agentName,
    model: worker.model,
    title: worker.title,
    role: worker.role,
    createdAt: worker.createdAt,
    modelName: worker.modelName ?? null,
    reason: worker.reason ?? null,
    difficulty: worker.difficulty ?? null,
    effort: worker.effort ?? worker.requestedEffort ?? null,
    description: worker.description ?? null,
    worktreePath: worker.worktreePath ?? null,
    branchName: worker.branchName ?? null,
    mergeStatus: worker.mergeStatus ?? null,
    teamRole: worker.teamRole ?? null,
    ...(worker.ownedPaths?.length ? { ownedPaths: worker.ownedPaths } : {}),
    ...(worker.readOnly ? { readOnly: true } : {}),
    ...(worker.offLimitsBlocked?.length ? { offLimitsBlocked: worker.offLimitsBlocked } : {}),
    status,
    settledAt: worker.settledAt ?? null,
    report: worker.report ?? null,
    errorMessage: worker.errorMessage ?? null,
  };
}

function formatWorker(worker: WorkerRecord, state: WorkerState, full: boolean) {
  const report =
    state.report && !full && state.report.length > MAX_REPORT_CHARS
      ? `${state.report.slice(0, MAX_REPORT_CHARS)}\n…[truncated; call get_agent_result with full=true]`
      : state.report;
  return {
    worker_id: worker.workerId,
    agent: worker.providerId,
    model: worker.model ?? 'default',
    model_name: worker.modelName ?? worker.model ?? 'default',
    title: worker.title,
    role: worker.role,
    ...(worker.teamRole ? { team_role: worker.teamRole } : {}),
    ...(worker.ownedPaths?.length ? { owned_paths: worker.ownedPaths } : {}),
    ...(worker.readOnly ? { read_only: true } : {}),
    reason: worker.reason ?? null,
    difficulty: worker.difficulty ?? null,
    effort: worker.effort ?? null,
    status: state.status,
    ...(worker.lastPromptAt
      ? {
          elapsed_minutes:
            Math.round((((worker.settledAt ?? Date.now()) - worker.lastPromptAt) / 60_000) * 10) /
            10,
        }
      : {}),
    ...(state.status === 'awaiting-permission'
      ? {
          note: `Waiting for the user to approve a permission in the "${worker.title}" conversation.`,
        }
      : {}),
    ...(state.errorMessage ? { error: state.errorMessage } : {}),
    report,
  };
}

/** Kayda yazılmış kesin durum. */
function settledState(worker: WorkerRecord): WorkerState {
  return {
    status: worker.lost ? 'lost' : (worker.settled ?? 'running'),
    report: worker.report ?? null,
    errorMessage: worker.errorMessage ?? null,
  };
}

function lostState(message: string): WorkerState {
  return { status: 'lost', report: null, errorMessage: message };
}

function isUserMessage(item: TurnItemLike): boolean {
  return item.kind === 'message' && item.role === 'user';
}

function assistantText(turn: TurnLike): string | null {
  const text = turn.items
    .filter((item) => item.kind === 'message' && item.role === 'assistant' && item.text)
    .map((item) => item.text)
    .join('\n\n')
    .trim();
  return text || null;
}

/** Canlı (istem kimliği taşıyan) turun açık sonucu. */
function outcomeState(turn: TurnLike, outcome: NonNullable<TurnLike['outcome']>): WorkerState {
  const report = assistantText(turn);
  switch (outcome.kind) {
    case 'done':
      return { status: 'done', report, errorMessage: null };
    case 'cancelled':
      return { status: 'cancelled', report, errorMessage: null };
    case 'interrupted':
      return {
        status: 'lost',
        report,
        errorMessage: `İşçinin turu yarıda kesildi (${outcome.reason ?? 'oturum kapandı'}).${report ? ' Kısmi çıktı raporda.' : ''} ${LOST_HINT}`,
      };
    default:
      return {
        status: 'error',
        report,
        errorMessage: outcome.message ?? outcome.reason ?? outcome.kind,
      };
  }
}

/**
 * Yeniden oynatılmış turun sonucu. Tur önceki bir etkinleşmeye aittir, artık çalışıyor olamaz:
 * işçinin son sözü bir yanıtsa tamamlanmış, değilse (araç çağrısında kalmışsa) yarıda kesilmiş
 * sayılır.
 */
function replayedState(turn: TurnLike): WorkerState {
  const report = assistantText(turn);
  const last = turn.items.at(-1);
  const answered =
    last !== undefined &&
    last.kind === 'message' &&
    last.role === 'assistant' &&
    Boolean(last.text?.trim());
  if (answered) return { status: 'done', report, errorMessage: null };
  return {
    status: 'lost',
    report,
    errorMessage: `İşçinin turu yarıda kesilmiş görünüyor; oturum yeniden açıldığı için tamamlandığı doğrulanamadı.${report ? ' Kısmi çıktı raporda.' : ''} ${LOST_HINT}`,
  };
}

/**
 * İstem kimliği taşımayan (yeniden oynatılmış) turlar arasında son istemin turunu, görünen
 * metninin özetiyle en yeniden eskiye doğru arar. Kimlik taşıyan turlar canlı etkinleşmeye aittir
 * ve kimlik eşleşmediyse bu isteme ait değildir.
 */
function findReplayedTurn(
  turns: readonly TurnLike[],
  fingerprint: string | null | undefined
): TurnLike | null {
  const replayed = turns.filter((turn) =>
    turn.items.some((item) => isUserMessage(item) && !item.promptId)
  );
  // Önceki sürümlerin kayıtlarında metin özeti yok: son yeniden oynatılmış kullanıcı turu en
  // iyi tahmindir.
  if (fingerprint === undefined) return replayed.at(-1) ?? null;
  if (!fingerprint) return null;
  for (let index = replayed.length - 1; index >= 0; index -= 1) {
    const turn = replayed[index]!;
    const text = normalizePromptText(
      turn.items
        .filter(isUserMessage)
        .map((item) => item.text ?? '')
        .join(' ')
    );
    if (text.includes(fingerprint)) return turn;
  }
  return null;
}

function normalizePromptText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function promptFingerprint(text: string): string | null {
  return normalizePromptText(text).slice(0, PROMPT_FINGERPRINT_CHARS) || null;
}

function clampStoredReport(report: string | null): string | null {
  if (!report || report.length <= MAX_STORED_REPORT_CHARS) return report;
  return `${report.slice(0, MAX_STORED_REPORT_CHARS)}\n…[kısaltıldı]`;
}

/** Oturum hâlâ çalışıyor mu: tur sürüyor, başlıyor/iptal ediliyor ya da kuyrukta istem var. */
function isBusy(state: WorkerSessionState): boolean {
  if (state.suspended) return false;
  return (
    BUSY_LIFECYCLES.has(state.lifecycle) || state.isGenerating || state.queuedPromptIds.length > 0
  );
}

/**
 * Etkin model ürün kurallarını çiğniyorsa açıklaması; uygunsa ya da bilinmiyorsa null. Seçenek
 * bir katalog modeline karşılık geliyorsa onun profili de denetlenir; karşılığı olmayan takma
 * adların ("default") hangi modele çözüldüğü yalnızca açıklamada yazar.
 */
function modelRuleViolation(
  agent: OrchestraWorkerAgent,
  effective: LiveModelOption | null,
  difficulty: OrchestraDifficulty | null
): string | null {
  if (!effective) return null;
  const catalogModel = findCatalogModel(agent.models, effective);
  const label =
    !catalogModel && effective.description
      ? `${effective.name} — ${effective.description}`
      : effective.name;
  const profiles = [orchestraModelProfile(agent.providerId, { id: effective.id, name: label })];
  if (catalogModel) profiles.push(orchestraModelProfile(agent.providerId, catalogModel));
  const opened = `${agent.name} oturumu ${catalogModel?.name ?? label} ile açıldı`;
  if (profiles.some((profile) => profile.role === 'excluded')) {
    return `${opened}; bu model işçi olarak hiçbir zaman kullanılmaz.`;
  }
  if (difficulty && profiles.some((profile) => isReservedForDifficulty(profile, difficulty))) {
    return `${opened}; bu model yalnızca kritik işlerde kullanılır.`;
  }
  return null;
}

function selectedOptions(state: WorkerModelState | null): LiveModelOption[] {
  const selected = selectedOption(state);
  return selected ? [selected] : [];
}

/** Oturumun seçili modeli; sunduğu seçeneklerdeki adı ve açıklamasıyla. */
function selectedOption(state: WorkerModelState | null): LiveModelOption | null {
  if (!state?.selected) return null;
  const selected = state.selected;
  return (
    state.available.find((option) => sameModel(option.id, selected)) ?? {
      id: selected,
      name: selected,
    }
  );
}

function sameModel(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function requireWorker(session: SessionRecord, id: unknown): WorkerRecord {
  const workerId = requireString(id, 'worker_id');
  const worker = session.workers.find((candidate) => candidate.workerId === workerId);
  if (!worker) throw new Error(`İşçi bulunamadı: ${workerId}`);
  return worker;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`"${field}" alanı gerekli.`);
  return value;
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, number));
}

function isTerminal(status: OrchestraWorkerStatus): status is TerminalStatus {
  return status === 'done' || status === 'error' || status === 'cancelled' || status === 'lost';
}

function summarizeTitle(task: string): string {
  const line = task.trim().split('\n')[0] ?? '';
  return line.length > 60 ? `${line.slice(0, 57)}…` : line || 'Görev';
}

/** Result döndüren ya da fırlatan bir bağımlılık çağrısını tek biçime indirger. */
async function settleCall<T>(
  call: () => Promise<Result<T, unknown>>
): Promise<{ ok: true; data: T } | CallFailure> {
  try {
    const result = await call();
    return result.success ? { ok: true, data: result.data } : callFailure(result.error);
  } catch (error) {
    return callFailure(error);
  }
}

function callFailure(error: unknown): CallFailure {
  return { ok: false, reason: describeError(error), missing: isMissingConversation(error) };
}

/** Konuşma silinmiş ya da hiç yok: denetleyici kaydı bulamadı veya çalışma zamanı tanımıyor. */
function isMissingConversation(error: unknown): boolean {
  if ((error as { type?: unknown } | null)?.type === 'conversation_not_found') return true;
  return /conversation '[^']*' was not found|conversation was deleted/i.test(describeError(error));
}

function describeError(error: unknown): string {
  if (error && typeof error === 'object') {
    const record = error as { message?: unknown; type?: unknown; cause?: { message?: unknown } };
    if (record.type === 'conversation_not_found') return 'konuşma bulunamadı';
    if (typeof record.message === 'string') return record.message;
    if (typeof record.type === 'string') {
      return typeof record.cause?.message === 'string'
        ? `${record.type}: ${record.cause.message}`
        : record.type;
    }
  }
  return String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
