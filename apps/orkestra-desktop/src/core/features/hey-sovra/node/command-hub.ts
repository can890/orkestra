import { randomUUID } from 'node:crypto';
import type { Logger } from '@orkestra/shared/logger';
import type {
  HeySovraChannel,
  HeySovraClientAction,
  HeySovraDispatchAgentOption,
  HeySovraDispatchedTask,
  HeySovraDispatchPermissionMode,
  HeySovraPendingConfirmation,
  HeySovraPendingPermission,
  HeySovraSetSettingsInput,
} from '@core/features/hey-sovra/api/contract';
import type { OrchestraSettings } from '@core/features/orchestra/api/orchestra';
import {
  resolveTeamBlueprintPreset,
  type TeamCandidateAgent,
} from '@core/features/orchestra/api/orchestra-team-blueprint';
import type { ProviderUsage } from '@core/features/usage-limits/api/usage-limits';
import {
  HUAWEI_GUI_ENV,
  HUAWEI_SSH_HOST,
  normalizeComputerTarget,
  type ComputerTarget,
  type HeySovraDeviceActions,
  type MacMediaVolumeAction,
  type PersistedImageAttachment,
  type PhoneActionRequest,
} from './device-actions';
import {
  DEFAULT_TV_ADB_TARGET,
  HeySovraEcosystemActions,
  type MediaGenerateKind,
  type SystemCockpitTarget,
  TV_CONTROL_ACTIONS,
  type TvControlAction,
} from './ecosystem-actions';
import {
  VACUUM_CONTROL_ACTIONS,
  type VacuumControlAction,
  type VacuumFanLevel,
  type VacuumMopMode,
  type VacuumWaterLevel,
} from './vacuum-control';
import {
  SMART_HOME_ACTION_KINDS,
  SMART_HOME_DEVICE_KINDS,
  type SmartHomeActionKind,
  type SmartHomeDeviceKind,
} from './smart-home-control';
import {
  buildConfirmationQuestion,
  requiresSafetyConfirmation,
  type PendingConfirmationRecord,
  type SafetyConfirmationGate,
} from './safety-gate';

const attachedEcosystemActions = new WeakMap<HeySovraDeviceActions, HeySovraEcosystemActions>();

/**
 * Bir `HeySovraDeviceActions` örneğine yapılandırılmış ekosistem bağlayıcılarını bağlar;
 * `HeySovraCommandHub` kurulumunda açıkça geçilmediyse bu bağlamı devralır.
 */
export function attachEcosystemActions(
  deviceActions: HeySovraDeviceActions,
  ecosystemActions: HeySovraEcosystemActions
): void {
  attachedEcosystemActions.set(deviceActions, ecosystemActions);
}

export type CommandHubActionName =
  | 'list_active_chats'
  | 'read_chat'
  | 'steer_chat'
  | 'cancel_chat'
  | 'resolve_permission'
  | 'dispatch_free_chat'
  | 'create_project'
  | 'schedule_reminder'
  | 'create_automation'
  | 'get_usage_limits'
  | 'update_voice_setting'
  | 'mac_open_app'
  | 'mac_open_url'
  | 'mac_media_volume'
  | 'mac_clipboard_read'
  | 'capture_screen'
  | 'chrome_tabs'
  | 'chrome_open'
  | 'phone_action'
  | 'web_lookup'
  | 'atlas_note'
  | 'atlas_add_open_item'
  | 'atlas_close_open_item'
  | 'atlas_handoff_status'
  | 'atlas_ruya_search'
  | 'tv_control'
  | 'vacuum_control'
  | 'smart_home_control'
  | 'system_cockpit'
  | 'gmail_triage'
  | 'calendar_today'
  | 'drive_find'
  | 'media_generate'
  | 'hermes_bridge'
  | 'youtube_play'
  | 'computer_task';

export const COMMAND_HUB_ACTION_NAMES: ReadonlySet<CommandHubActionName> = new Set([
  'list_active_chats',
  'read_chat',
  'steer_chat',
  'cancel_chat',
  'resolve_permission',
  'dispatch_free_chat',
  'create_project',
  'schedule_reminder',
  'create_automation',
  'get_usage_limits',
  'update_voice_setting',
  'mac_open_app',
  'mac_open_url',
  'mac_media_volume',
  'mac_clipboard_read',
  'capture_screen',
  'chrome_tabs',
  'chrome_open',
  'phone_action',
  'web_lookup',
  'atlas_note',
  'atlas_add_open_item',
  'atlas_close_open_item',
  'atlas_handoff_status',
  'atlas_ruya_search',
  'tv_control',
  'vacuum_control',
  'smart_home_control',
  'system_cockpit',
  'gmail_triage',
  'calendar_today',
  'drive_find',
  'media_generate',
  'hermes_bridge',
  'youtube_play',
  'computer_task',
]);

export type CommandHubChatSummary = {
  readonly id: string;
  readonly taskId?: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly title: string;
  readonly provider: string;
  readonly status: 'running' | 'awaiting-permission' | 'completed' | 'error' | 'idle';
  readonly updatedAt: number;
  readonly snippet?: string;
};

export type CommandHubChatMessage = {
  readonly role: 'user' | 'assistant';
  readonly text: string;
};

export type CommandHubPersistedReminder = {
  readonly id: string;
  readonly channel: HeySovraChannel;
  readonly text: string;
  readonly triggerAt: number;
  readonly createdAt: number;
};

export type CommandHubConfirmationPayload = {
  readonly feeding?: { readonly deviceId: string; readonly portions: number };
  readonly action: CommandHubActionName;
  readonly args: Record<string, unknown>;
};

export type CommandHubActionCall = {
  readonly action: CommandHubActionName;
  readonly args: Record<string, unknown>;
  readonly requiresConfirmation?: boolean;
};

export type CommandHubExecutionContext = {
  readonly channel: HeySovraChannel;
  readonly userText: string;
  readonly projects: ReadonlyArray<{ readonly id: string; readonly name: string }>;
};

export type CommandHubExecutionResult = {
  readonly ok: boolean;
  readonly summary: string;
  readonly data?: Record<string, unknown>;
  readonly imageAttachment?: PersistedImageAttachment;
  readonly pendingConfirmation?: HeySovraPendingConfirmation;
  readonly clientAction?: HeySovraClientAction;
  readonly dispatchedTask?: HeySovraDispatchedTask;
  readonly stopLoop?: boolean;
};

export type CommandHubPorts = {
  readonly listActiveChats?: () => Promise<readonly CommandHubChatSummary[]>;
  readonly readChatMessages?: (
    conversationId: string,
    limit: number
  ) => Promise<readonly CommandHubChatMessage[]>;
  readonly steerChat?: (
    conversationId: string,
    prompt: string,
    hiddenContext?: string
  ) => Promise<{ ok: boolean; error?: string }>;
  readonly cancelChat?: (conversationId: string) => Promise<{ ok: boolean; error?: string }>;
  readonly listPendingPermissionsForConversation?: (
    conversationId: string
  ) => Promise<
    ReadonlyArray<{
      readonly requestId: string;
      readonly title?: string;
      readonly detail?: string;
      readonly options: ReadonlyArray<{ readonly optionId: string; readonly kind: string }>;
    }>
  >;
  readonly resolveAgentPermission?: (input: {
    conversationId: string;
    requestId: string;
    approved: boolean;
  }) => Promise<{ ok: boolean; error?: string }>;
  readonly dispatchFreeChat?: (input: {
    title: string;
    prompt: string;
    channel: HeySovraChannel;
    provider?: string;
    model?: string;
    effort?: string;
    permissionMode?: HeySovraDispatchPermissionMode;
    useAgentTeam?: boolean;
    teamPresetId?: string;
  }) => Promise<
    { ok: true; task: HeySovraDispatchedTask } | { ok: false; error: string }
  >;
  readonly onChatSteered?: (input: {
    conversationId: string;
    taskId?: string;
    projectId: string;
    projectName: string;
    taskTitle: string;
    provider: string;
    prompt: string;
    channel: HeySovraChannel;
  }) => void | Promise<void>;
  readonly registerAgentTeam?: (input: {
    conversationId: string;
    projectId: string;
    taskId: string;
    settings: OrchestraSettings;
  }) => Promise<void>;
  readonly createLocalProject?: (input: {
    name: string;
    initGitRepository?: boolean;
  }) => Promise<{ ok: true; project: { id: string; name: string } } | { ok: false; error: string }>;
  readonly createAutomation?: (input: {
    projectId: string;
    name: string;
    cronExpr: string;
    prompt: string;
    provider?: string;
    model?: string;
  }) => Promise<{ ok: true; automationId: string; name: string } | { ok: false; error: string }>;
  readonly getUsageLimits?: () => Promise<Record<string, ProviderUsage | null>>;
  readonly updateSettings?: (input: HeySovraSetSettingsInput) => Promise<void>;
  readonly listDispatchAgents?: () => readonly HeySovraDispatchAgentOption[];
  readonly getReminders?: () => Promise<readonly CommandHubPersistedReminder[]>;
  readonly setReminders?: (reminders: readonly CommandHubPersistedReminder[]) => Promise<void>;
  readonly onReminderTriggered?: (reminder: CommandHubPersistedReminder) => void | Promise<void>;
  readonly getPendingPermissions?: () => readonly HeySovraPendingPermission[];
  readonly resolveLatestPermission?: (input: {
    channel: HeySovraChannel;
    approved: boolean;
    conversationId?: string;
    requestId?: string;
  }) => Promise<{ ok: boolean; summary: string }>;
};

export type HeySovraCommandHubDeps = {
  readonly ports: CommandHubPorts;
  readonly deviceActions: HeySovraDeviceActions;
  readonly ecosystemActions?: HeySovraEcosystemActions;
  readonly safetyGate: SafetyConfirmationGate<CommandHubConfirmationPayload>;
  readonly now?: () => number;
  readonly randomId?: () => string;
  readonly logger?: Pick<Logger, 'info' | 'warn' | 'debug'>;
};

const MAX_REMINDERS = 24;
const MISSED_REMINDER_GRACE_MS = 15 * 60 * 1000;
const MAX_REMINDER_DELAY_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SETTIMEOUT_MS = 2_147_000_000;

function foldText(raw: string): string {
  return raw
    .replace(/İ/g, 'i')
    .replace(/I/g, 'i')
    .toLocaleLowerCase('tr-TR')
    .replace(/ı/g, 'i')
    .replace(/ç/g, 'c')
    .replace(/ğ/g, 'g')
    .replace(/ö/g, 'o')
    .replace(/ş/g, 's')
    .replace(/ü/g, 'u')
    .replace(/\u0307/g, '')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const DESTRUCTIVE_COMPUTER_GOAL_RE =
  /\b(sil|silin|sile|kaldir|bosalt|formatla|format at|satin al|ode|odeme|para gonder|havale|eft|mesaj gonder|mail gonder|e posta gonder|eposta gonder|mail at|tweet|paylas|yeniden baslat|kapat bilgisayari|bilgisayari kapat|rm|sudo|delete|remove|uninstall|purchase|buy)\b/;

function foldGoal(raw: string): string {
  return raw
    .replace(/İ/g, 'i')
    .replace(/I/g, 'i')
    .toLocaleLowerCase('tr-TR')
    .replace(/ı/g, 'i')
    .replace(/ç/g, 'c')
    .replace(/ğ/g, 'g')
    .replace(/ö/g, 'o')
    .replace(/ş/g, 's')
    .replace(/ü/g, 'u')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Silme, satın alma, mesaj gönderme gibi geri alınamaz bilgisayar görevleri sesli onay ister. */
export function isDestructiveComputerGoal(goal: string): boolean {
  return DESTRUCTIVE_COMPUTER_GOAL_RE.test(foldGoal(goal));
}

/** Sesli bilgisayar görevi için ajana verilen kısa, eylem odaklı yönerge. */
export function buildComputerTaskPrompt(target: ComputerTarget, goal: string): string {
  const common = [
    `Selim'in sesli komutu: "${goal}"`,
    '',
    'Bu bir sesli asistan görevi: soru sorma, plan anlatma, hemen yap ve olabildiğince hızlı bitir.',
    'Selim\'in dosyalarını silme, satın alma yapma, mesaj/e-posta gönderme gibi geri alınamaz işler yapma.',
    'İş bitince yalnızca tek kısa Türkçe cümleyle ne yaptığını yaz (sesli okunacak).',
  ];
  if (target === 'tv') {
    return [
      "Sen Selim'in evdeki TCL Google TV televizyonunu (Android 14) kumanda eden bir operatörsün.",
      ...common,
      '',
      'Nasıl yapılır:',
      `- TV'ye kablosuz ADB ile bağlısın: her komutu \`adb -s ${DEFAULT_TV_ADB_TARGET} ...\` ile çalıştır; bağlantı yoksa önce \`adb connect ${DEFAULT_TV_ADB_TARGET}\`.`,
      "- TV uyuyorsa önce `shell input keyevent KEYCODE_WAKEUP`.",
      '- Ekranı görmek için `exec-out screencap -p > /tmp/sovra-tv.png` al ve görüntüyü oku; her adımdan sonra yeniden bak.',
      '- Gezinme: `shell input keyevent KEYCODE_DPAD_UP|DOWN|LEFT|RIGHT|DPAD_CENTER|BACK|HOME`; medya: KEYCODE_MEDIA_PLAY_PAUSE / NEXT / PREVIOUS; ses: KEYCODE_VOLUME_UP / DOWN / MUTE.',
      "- Uygulama açma: `shell monkey -p <paket> -c android.intent.category.LEANBACK_LAUNCHER 1` (YouTube com.google.android.youtube.tv, YouTube Music com.google.android.youtube.tvmusic, Netflix com.netflix.ninja, Prime com.amazon.amazonvideo.livingroom, Disney+ com.disney.disneyplus, Spotify com.spotify.tv.android, Exxen com.exxen.android, TOD com.beonetv.tod, beIN com.digiturk.iq.mobil, S Sport com.ssportplus.dice, TV+ com.turkcell.ott, canlı TV com.tcl.tv).",
      "- YouTube videosu için `shell am start -a android.intent.action.VIEW -d 'https://www.youtube.com/watch?v=<id>' com.google.android.youtube.tv`; \"Kim izliyor\" ekranı çıkarsa DPAD_CENTER.",
      '- Arama kutusuna yazı: `shell input text <metin>` (boşluk yerine %s, yalnız ASCII).',
    ].join('\n');
  }
  if (target === 'mac') {
    return [
      "Sen Selim'in Mac bilgisayarını yöneten bir operatörsün; görev Mac'in kendi ekranında yapılacak.",
      ...common,
      '',
      'Nasıl yapılır:',
      '- Uygulama açmak için kabukta `open -a "Uygulama Adı"` kullan (ör. `open -a YaSel`, `open -a "Google Chrome"`).',
      '- Uygulamanın içindeki adımlar (menü, kütüphane, arama, film/video seçme, oynatma, tam ekran) için orkestra-computer araçlarını kullan: önce screenshot al, sonra click / type_text / key ile ilerle ve her adımdan sonra yeni screenshot ile doğrula.',
      '- Web işleri (YouTube, site açma, arama) için orkestra-chrome araçlarını tercih et; YouTube videosunu tam ekran yapmak için oynatıcıdayken "f" tuşuna bas.',
      '- Tam ekran: video oynatıcılarda genelde "f" tuşu veya çift tıklama, pencereler için Control+Command+F.',
      '- Ekran kontrolü izni yoksa bunu tek cümleyle söyle ve dur.',
    ].join('\n');
  }
  return [
    "Sen Selim'in evdeki Huawei Linux bilgisayarını (Ubuntu, GNOME Wayland masaüstü) yöneten bir operatörsün.",
    ...common,
    '',
    'Nasıl yapılır:',
    `- Huawei'ye \`ssh ${HUAWEI_SSH_HOST}\` ile bağlan (Mac'ten parolasız çalışır). Zaten Huawei üzerindeysen komutları doğrudan çalıştır.`,
    `- Masaüstünde pencere/uygulama açacak her komuttan önce şu ortamı ver: \`${HUAWEI_GUI_ENV}\` ve uygulamayı \`nohup ... >/dev/null 2>&1 &\` ile arka planda başlat.`,
    '- Uygulama açmak için `gtk-launch <masaüstü-dosyası>` (ör. `gtk-launch firefox`) veya doğrudan komutu kullan; web için `firefox --new-window <adres>`, tam ekran web için Firefox kapalıyken `firefox --kiosk <adres>`.',
    '- Dosya, servis, betik ve terminal işlerini doğrudan kabukta yap; sunucudaki çalışan servisleri durdurma.',
    '- Wayland oturumunda fare/klavye otomasyonu yoktur; tıklama gerektiren bir adımı yapamıyorsan en yakın komut satırı yolunu kullan ve bunu söyle.',
  ].join('\n');
}

function readStringArg(args: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return '';
}

function readNumberArg(args: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && val.trim()) {
      const parsed = Number(val.trim());
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

const PHONE_ACTION_SUBACTION_KEYS = [
  'phoneAction',
  'operation',
  'subAction',
  'type',
  'command',
  'action',
] as const;

const VALID_PHONE_ACTIONS: ReadonlySet<PhoneActionRequest['action']> = new Set([
  'open_app',
  'dial_contact',
  'set_alarm',
  'set_timer',
  'navigate',
  'device_control',
  'read_notifications',
  'screenshot',
  'list_apps',
  'ui_tree',
]);

function resolvePhoneSubAction(
  args: Record<string, unknown>
): { action: PhoneActionRequest['action']; matchedKey: string } | null {
  for (const key of PHONE_ACTION_SUBACTION_KEYS) {
    const val = readStringArg(args, key);
    if (val && VALID_PHONE_ACTIONS.has(val as PhoneActionRequest['action'])) {
      return { action: val as PhoneActionRequest['action'], matchedKey: key };
    }
  }
  return null;
}

function readBooleanArg(args: Record<string, unknown>, ...keys: string[]): boolean | undefined {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === 'boolean') return val;
  }
  return undefined;
}

function matchChatCandidate(
  chats: readonly CommandHubChatSummary[],
  conversationId: string,
  query: string
): CommandHubChatSummary | null {
  if (conversationId) {
    const exact = chats.find((c) => c.id === conversationId);
    if (exact) return exact;
  }
  if (!query) {
    return chats.find((c) => c.status === 'running' || c.status === 'awaiting-permission') ?? chats[0] ?? null;
  }
  const needle = foldText(query);
  if (!needle) return chats[0] ?? null;

  let best: { chat: CommandHubChatSummary; score: number } | null = null;
  for (const chat of chats) {
    const hay = `${foldText(chat.projectName)} ${foldText(chat.title)} ${foldText(chat.provider)}`;
    let score = 0;
    if (foldText(chat.projectName) === needle || foldText(chat.title) === needle) {
      score = 100;
    } else if (hay.includes(needle)) {
      score = 80;
    } else {
      const tokens = needle.split(' ').filter((t) => t.length >= 2);
      const hits = tokens.filter((t) => hay.includes(t)).length;
      if (tokens.length > 0 && hits > 0) {
        score = Math.round((hits / tokens.length) * 65);
      }
    }
    if (score > 0) {
      if (chat.status === 'running' || chat.status === 'awaiting-permission') {
        score += 10;
      }
      if (!best || score > best.score || (score === best.score && chat.updatedAt > best.chat.updatedAt)) {
        best = { chat, score };
      }
    }
  }
  return best?.chat ?? null;
}

function chatStatusLabelTr(status: CommandHubChatSummary['status']): string {
  switch (status) {
    case 'running':
      return 'çalışıyor';
    case 'awaiting-permission':
      return 'izin bekliyor';
    case 'completed':
      return 'tamamlandı';
    case 'error':
      return 'hata';
    default:
      return 'boşta';
  }
}

function formatProviderDisplayName(providerId: string): string {
  switch (providerId.toLowerCase()) {
    case 'antigravity':
      return 'Antigravity';
    case 'claude':
      return 'Claude';
    case 'codex':
      return 'Codex';
    case 'kimi':
      return 'Kimi';
    case 'grok':
      return 'Grok';
    case 'glm':
      return 'GLM';
    default:
      return providerId;
  }
}

/**
 * Kurulmuş ajan listesi ve tercih edilen şablon kimliğinden geçerli bir Ajan Takımı
 * (`OrchestraSettings`) nesnesi üretir.
 */
export function buildAgentTeamSettingsForHeySovra(input: {
  agents: readonly HeySovraDispatchAgentOption[];
  conductorProviderId: string;
  conductorModel: string | null;
  presetId?: string;
}): OrchestraSettings {
  const candidates: TeamCandidateAgent[] =
    input.agents.length > 0
      ? input.agents.map((agent) => ({
          providerId: agent.id,
          name: agent.name,
          models: agent.models.map((m) => ({ id: m.id, name: m.name })),
        }))
      : [
          {
            providerId: input.conductorProviderId,
            name: formatProviderDisplayName(input.conductorProviderId),
            models: input.conductorModel
              ? [{ id: input.conductorModel, name: input.conductorModel }]
              : [{ id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }],
          },
        ];

  const blueprint = resolveTeamBlueprintPreset(input.presetId || 'gemini-4-trinity', candidates);
  return {
    conductorProviderId: blueprint.lead.providerId || input.conductorProviderId,
    conductorModel: blueprint.lead.modelId || input.conductorModel,
    workers: candidates.map((c) => ({
      providerId: c.providerId,
      name: c.name,
      models: c.models.map((m) => ({ id: m.id, name: m.name })),
    })),
    maxParallel: 3,
    autoApproveWorkers: true,
    isolateWorktrees: true,
    routingNotes:
      'Hey Sovra sesli komutla başlatılan 3 katmanlı Ajan Takımı oturumu. Kullanıcının adı Selim\'dir; Atlas notlarına erişim dikkate alınmalıdır.',
    teamBlueprint: blueprint,
  };
}

/**
 * Hey Sovra'nın tam orkestrasyon komut merkezi:
 * - Canlı sohbet listeleme, okuma, yönlendirme (steer) ve iptal (güvenlik onaylı)
 * - Sesli ajan izni onaylama/reddetme
 * - Serbest sohbet, Ajan Takımı (Orchestra) başlatma, yeni yerel proje oluşturma
 * - Kalıcı sesli hatırlatıcılar ve zamanlanmış otomasyonlar
 * - Sağlayıcı kullanım limitleri ve sesli ayar güncelleme
 * - Mac, Chrome, ekran/pano, web araması ve telefon eylemleri
 */
export class HeySovraCommandHub {
  private readonly now: () => number;
  private readonly randomId: () => string;
  private readonly ecosystem: HeySovraEcosystemActions;
  private reminders: CommandHubPersistedReminder[] = [];
  private readonly reminderTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private remindersHydrated = false;
  private disposed = false;

  constructor(private readonly deps: HeySovraCommandHubDeps) {
    this.now = deps.now ?? Date.now;
    this.randomId = deps.randomId ?? randomUUID;
    this.ecosystem =
      deps.ecosystemActions ??
      attachedEcosystemActions.get(deps.deviceActions) ??
      new HeySovraEcosystemActions({ logger: deps.logger });
  }

  get deviceActions(): HeySovraDeviceActions {
    return this.deps.deviceActions;
  }

  get ecosystemActions(): HeySovraEcosystemActions {
    return this.ecosystem;
  }

  /** En son TV kumanda eylemi zamanı (TV modu: sonraki kısa komutlar TV'ye gider). */
  lastTvActionAt = 0;
  /** Numarası sorulan kanal adı ve geçerlilik süresi. */
  pendingTvChannel: { name: string; until: number } | null = null;

  /** Öğrenilmiş TV kanal adları (hızlı yol "ATV'yi aç" gibi komutları tanısın diye). */
  async listTvChannelNames(): Promise<string[]> {
    return this.ecosystem.listTvChannelNames().catch(() => []);
  }

  get safetyGate(): SafetyConfirmationGate<CommandHubConfirmationPayload> {
    return this.deps.safetyGate;
  }

  /** KV deposundaki kalıcı hatırlatıcıları yükler ve bekleyen zamanlayıcıları kurar. */
  async hydrateReminders(): Promise<void> {
    if (this.remindersHydrated || this.disposed) return;
    this.remindersHydrated = true;
    if (!this.deps.ports.getReminders) return;
    try {
      const stored = await this.deps.ports.getReminders();
      const currentNow = this.now();
      const kept: CommandHubPersistedReminder[] = [];
      const toFireNow: CommandHubPersistedReminder[] = [];

      for (const item of stored) {
        if (!item || typeof item.id !== 'string' || typeof item.text !== 'string') continue;
        if (item.triggerAt <= currentNow) {
          if (currentNow - item.triggerAt <= MISSED_REMINDER_GRACE_MS) {
            toFireNow.push(item);
          }
          continue;
        }
        kept.push(item);
      }

      this.reminders = kept.slice(0, MAX_REMINDERS);
      for (const reminder of this.reminders) {
        this.armReminderTimer(reminder);
      }
      if (this.reminders.length !== stored.length) {
        await this.persistReminders();
      }
      for (const due of toFireNow) {
        void Promise.resolve(this.deps.ports.onReminderTriggered?.(due)).catch(() => {});
      }
    } catch (error) {
      this.deps.logger?.warn('Hey Sovra hatırlatıcıları yüklenemedi', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  listReminders(): readonly CommandHubPersistedReminder[] {
    return this.reminders.map((r) => ({ ...r }));
  }

  /** Yeni başlatılan görev için Ajan Takımı (Orchestra Blueprint) kaydını kurar. */
  async registerAgentTeamForTask(input: {
    conversationId: string;
    projectId: string;
    taskId: string;
    conductorProviderId: string;
    conductorModel: string | null;
    presetId?: string;
  }): Promise<boolean> {
    if (!this.deps.ports.registerAgentTeam) return false;
    try {
      const agents = this.deps.ports.listDispatchAgents?.() ?? [];
      const settings = buildAgentTeamSettingsForHeySovra({
        agents,
        conductorProviderId: input.conductorProviderId,
        conductorModel: input.conductorModel,
        presetId: input.presetId,
      });
      await this.deps.ports.registerAgentTeam({
        conversationId: input.conversationId,
        projectId: input.projectId,
        taskId: input.taskId,
        settings,
      });
      return true;
    } catch (error) {
      this.deps.logger?.warn('Hey Sovra Ajan Takımı kaydı yapılamadı', {
        conversationId: input.conversationId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /**
   * Hydrogen yönlendiricisinden gelen yapısal eylemi yürütür.
   * Riskli eylemleri doğrudan yürütmek yerine `safety-gate` kuyruğuna alır.
   */
  async executeAction(
    call: CommandHubActionCall,
    context: CommandHubExecutionContext,
    options?: { bypassConfirmation?: boolean }
  ): Promise<CommandHubExecutionResult> {
    const bypass = options?.bypassConfirmation === true;
    let feeding: CommandHubConfirmationPayload['feeding'];
    let feedingQuestion: string | undefined;
    if (call.action === 'smart_home_control' &&
        ['pet_feeder', 'feeder', 'mama_kabi'].includes(readStringArg(call.args, 'target', 'device', 'kind').toLowerCase()) &&
        ['feed', 'mama'].includes(readStringArg(call.args, 'action', 'command', 'operation').toLowerCase())) {
      const count = readNumberArg(call.args, 'portions', 'count');
      if (count === undefined && (call.args.portions != null || call.args.count != null)) {
        return { ok: false, summary: 'Porsiyon sayısını anlayamadım. Mama verilmedi.', stopLoop: true };
      }
      const portions = count ?? 1;
      const ready = await this.ecosystem.smartHome.prepareFeeding(portions, readStringArg(call.args, 'deviceName'));
      if (!ready.ok) return { ...ready, stopLoop: true };
      feeding = { deviceId: ready.deviceId, portions };
      feedingQuestion = ready.summary;
    }
    const effectiveActionType = feeding
      ? 'pet_feed'
      : call.action === 'smart_home_control' &&
          readStringArg(call.args, 'action', 'command', 'operation').toLowerCase() === 'reset_filter'
        ? 'delete_action'
        : this.resolveRiskActionType(call);

    if (
      !bypass &&
      requiresSafetyConfirmation(effectiveActionType, {
        requiresConfirmation: Boolean(feeding) || call.requiresConfirmation,
      })
    ) {
      const summary = feedingQuestion ?? this.describePendingAction(call, context);
      const record = this.deps.safetyGate.queue({
        channel: context.channel,
        actionType: effectiveActionType,
        summary,
        question: buildConfirmationQuestion(summary),
        payload: { action: call.action, args: call.args, ...(feeding ? { feeding } : {}) },
      });
      return {
        ok: true,
        summary: record.question,
        pendingConfirmation: {
          id: record.id,
          actionType: record.actionType,
          summary: record.summary,
          createdAt: record.createdAt,
          expiresAt: record.expiresAt,
        },
        stopLoop: true,
      };
    }

    switch (call.action) {
      case 'list_active_chats':
        return this.handleListActiveChats();
      case 'read_chat':
        return this.handleReadChat(call.args);
      case 'steer_chat':
        return this.handleSteerChat(call.args, context.channel);
      case 'cancel_chat':
        return this.handleCancelChat(call.args);
      case 'resolve_permission':
        return this.handleResolvePermission(call.args, context.channel);
      case 'dispatch_free_chat':
        return this.handleDispatchFreeChat(call.args, context);
      case 'create_project':
        return this.handleCreateProject(call.args);
      case 'schedule_reminder':
        return this.handleScheduleReminder(call.args, context.channel);
      case 'create_automation':
        return this.handleCreateAutomation(call.args, context);
      case 'get_usage_limits':
        return this.handleGetUsageLimits();
      case 'update_voice_setting':
        return this.handleUpdateVoiceSetting(call.args, context.channel);
      case 'youtube_play': {
        const query = readStringArg(call.args, 'query', 'video', 'search', 'title', 'text');
        const target = normalizeComputerTarget(readStringArg(call.args, 'target', 'device', 'host'));
        const fullscreen = readBooleanArg(call.args, 'fullscreen', 'fullScreen') === true;
        if (target === 'tv') {
          this.lastTvActionAt = Date.now();
          const tvRes = await this.ecosystem.tvControl({ action: 'youtube_play', query });
          return { ok: tvRes.ok, summary: tvRes.summary, ...(tvRes.data ? { data: tvRes.data } : {}), stopLoop: true };
        }
        const res = await this.deps.deviceActions.youtubePlay({ query, target, fullscreen });
        return { ok: res.ok, summary: res.summary, ...(res.data ? { data: res.data } : {}), stopLoop: true };
      }
      case 'computer_task':
        return this.handleComputerTask(call.args, context);
      case 'mac_open_app': {
        const appName = readStringArg(call.args, 'appName', 'app', 'name');
        const res = await this.deps.deviceActions.macOpenApp(appName);
        return { ok: res.ok, summary: res.summary, ...(res.data ? { data: res.data } : {}), stopLoop: true };
      }
      case 'mac_open_url': {
        const url = readStringArg(call.args, 'url', 'href');
        const res = await this.deps.deviceActions.macOpenUrl(url);
        return { ok: res.ok, summary: res.summary, ...(res.data ? { data: res.data } : {}), stopLoop: true };
      }
      case 'mac_media_volume': {
        const rawAction = readStringArg(call.args, 'control', 'action', 'mode') || 'play_pause';
        const validActions: readonly MacMediaVolumeAction[] = [
          'up',
          'down',
          'set',
          'mute',
          'unmute',
          'play_pause',
          'next',
          'previous',
        ];
        const action: MacMediaVolumeAction = validActions.includes(rawAction as MacMediaVolumeAction)
          ? (rawAction as MacMediaVolumeAction)
          : 'play_pause';
        const level = readNumberArg(call.args, 'level', 'volume', 'percent');
        const res = await this.deps.deviceActions.macMediaVolume({
          action,
          ...(level !== undefined ? { level } : {}),
        });
        return { ok: res.ok, summary: res.summary, stopLoop: true };
      }
      case 'mac_clipboard_read': {
        const res = await this.deps.deviceActions.macClipboardRead();
        return { ok: res.ok, summary: res.summary, ...(res.data ? { data: res.data } : {}) };
      }
      case 'capture_screen': {
        const captured = await this.deps.deviceActions.captureScreenContext();
        if (!captured.ok || !captured.attachment) {
          return {
            ok: false,
            summary: captured.error ?? 'Ekran görüntüsü alınamadı.',
            stopLoop: true,
          };
        }
        const prepared = await this.deps.deviceActions.prepareAttachmentsContext([captured.attachment]);
        const imageAttachment = prepared.images[0];
        return {
          ok: true,
          summary: imageAttachment
            ? `Mac ekran görüntüsü yakalandı (dosya: ${imageAttachment.filePath}). Şimdi bu ekrandaki içeriği kullanıcıya açıkla.`
            : 'Ekran görüntüsü yakalandı.',
          ...(imageAttachment ? { imageAttachment } : {}),
        };
      }
      case 'chrome_tabs': {
        const res = await this.deps.deviceActions.chromeTabs();
        return { ok: res.ok, summary: res.summary };
      }
      case 'chrome_open': {
        const url = readStringArg(call.args, 'url', 'href');
        const res = await this.deps.deviceActions.chromeOpen(url);
        return { ok: res.ok, summary: res.summary, ...(res.data ? { data: res.data } : {}), stopLoop: true };
      }
      case 'phone_action':
        return this.handlePhoneAction(call.args, context.channel);
      case 'web_lookup': {
        const query = readStringArg(call.args, 'query', 'q') || context.userText;
        const res = await this.deps.deviceActions.webLookup(query);
        return { ok: res.ok, summary: res.summary };
      }
      case 'atlas_note': {
        const text = readStringArg(call.args, 'text', 'note', 'content', 'summary');
        const rawTarget = readStringArg(call.args, 'target', 'destination', 'kind').toLowerCase();
        const target = rawTarget === 'inbox' || rawTarget === 'gelen' ? 'inbox' : 'card';
        const tag = readStringArg(call.args, 'tag', 'etiket') || undefined;
        const projectName = readStringArg(call.args, 'projectName', 'project') || undefined;
        const res = await this.ecosystem.atlasNote({
          text,
          target,
          ...(tag ? { tag } : {}),
          ...(projectName ? { projectName } : {}),
        });
        return { ok: res.ok, summary: res.summary, ...(res.data ? { data: res.data } : {}), stopLoop: true };
      }
      case 'atlas_add_open_item': {
        const text = readStringArg(call.args, 'text', 'title', 'item');
        const note = readStringArg(call.args, 'note', 'detail') || undefined;
        const res = await this.ecosystem.atlasAddOpenItem({
          text,
          ...(note ? { note } : {}),
        });
        return { ok: res.ok, summary: res.summary, ...(res.data ? { data: res.data } : {}), stopLoop: true };
      }
      case 'atlas_close_open_item': {
        const id = readStringArg(call.args, 'id', 'itemId', 'konuId', 'code');
        const result = readStringArg(call.args, 'result', 'sonuc', 'note') || undefined;
        const res = await this.ecosystem.atlasCloseOpenItem({
          id,
          ...(result ? { result } : {}),
        });
        return { ok: res.ok, summary: res.summary, ...(res.data ? { data: res.data } : {}), stopLoop: true };
      }
      case 'atlas_handoff_status': {
        const rawMode = readStringArg(call.args, 'mode', 'action', 'type').toLowerCase();
        const isWrite =
          rawMode === 'write' ||
          rawMode === 'prepare' ||
          rawMode === 'create' ||
          readBooleanArg(call.args, 'write', 'create') === true;
        const summary = readStringArg(call.args, 'summary', 'text', 'ozet') || undefined;
        const target = readStringArg(call.args, 'target', 'hedef') || undefined;
        const project = readStringArg(call.args, 'project', 'projectName') || undefined;
        const res = await this.ecosystem.atlasHandoffStatus({
          mode: isWrite ? 'write' : 'status',
          ...(summary ? { summary } : {}),
          ...(target ? { target } : {}),
          ...(project ? { project } : {}),
        });
        return {
          ok: res.ok,
          summary: res.summary,
          ...(res.data ? { data: res.data } : {}),
          ...(isWrite ? { stopLoop: true } : {}),
        };
      }
      case 'atlas_ruya_search': {
        const query = readStringArg(call.args, 'query', 'q', 'term') || context.userText;
        const project = readStringArg(call.args, 'project', 'projectName') || undefined;
        const provider = readStringArg(call.args, 'provider') || undefined;
        const limit = readNumberArg(call.args, 'limit', 'max');
        const res = await this.ecosystem.atlasRuyaSearch({
          query,
          ...(project ? { project } : {}),
          ...(provider ? { provider } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return { ok: res.ok, summary: res.summary, ...(res.data ? { data: res.data } : {}) };
      }
      case 'tv_control': {
        this.lastTvActionAt = Date.now();
        const rawAction = readStringArg(call.args, 'tvAction', 'action', 'command', 'mode') || 'health';
        const action: TvControlAction = TV_CONTROL_ACTIONS.has(rawAction as TvControlAction)
          ? (rawAction as TvControlAction)
          : 'health';
        const app = readStringArg(call.args, 'app', 'appName', 'name') || undefined;
        const query = readStringArg(call.args, 'query', 'search', 'video', 'song', 'title') || undefined;
        const text = readStringArg(call.args, 'text', 'value') || undefined;
        const level = readNumberArg(call.args, 'level', 'volume', 'percent');
        const repeat = readNumberArg(call.args, 'repeat', 'times', 'count', 'steps');
        const res = await this.ecosystem.tvControl({
          action,
          ...(app ? { app } : {}),
          ...(query ? { query } : {}),
          ...(text ? { text } : {}),
          ...(level !== undefined ? { level } : {}),
          ...(repeat !== undefined ? { repeat } : {}),
        });
        const needsNumber = res.data?.['needsChannelNumber'];
        this.pendingTvChannel =
          typeof needsNumber === 'string' && needsNumber
            ? { name: needsNumber, until: Date.now() + 90_000 }
            : action === 'channel' || action === 'channel_number'
              ? null
              : this.pendingTvChannel;
        return { ok: res.ok, summary: res.summary, ...(res.data ? { data: res.data } : {}), stopLoop: true };
      }
      case 'system_cockpit': {
        const rawTarget = readStringArg(call.args, 'target', 'service', 'scope').toLowerCase() || 'all';
        const validTargets: ReadonlySet<SystemCockpitTarget> = new Set([
          'all',
          'huawei',
          'cansellerai',
          'dropnio',
          'merce',
          'hermes',
        ]);
        const target: SystemCockpitTarget = validTargets.has(rawTarget as SystemCockpitTarget)
          ? (rawTarget as SystemCockpitTarget)
          : 'all';
        const res = await this.ecosystem.systemCockpit(target);
        return { ok: res.ok, summary: res.summary, ...(res.data ? { data: res.data } : {}) };
      }
      case 'gmail_triage': {
        const query = readStringArg(call.args, 'query', 'q', 'filter') || undefined;
        const limit = readNumberArg(call.args, 'limit', 'max');
        const res = await this.ecosystem.gmailTriage({
          ...(query ? { query } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return { ok: res.ok, summary: res.summary, ...(res.data ? { data: res.data } : {}) };
      }
      case 'calendar_today': {
        const res = await this.ecosystem.calendarToday();
        return { ok: res.ok, summary: res.summary, ...(res.data ? { data: res.data } : {}) };
      }
      case 'drive_find': {
        const query = readStringArg(call.args, 'query', 'q', 'name') || context.userText;
        const limit = readNumberArg(call.args, 'limit', 'max');
        const res = await this.ecosystem.driveFind({
          query,
          ...(limit !== undefined ? { limit } : {}),
        });
        return { ok: res.ok, summary: res.summary, ...(res.data ? { data: res.data } : {}) };
      }
      case 'media_generate': {
        const rawKind = readStringArg(call.args, 'kind', 'type', 'mediaType').toLowerCase() || 'image';
        const kind: MediaGenerateKind =
          rawKind === 'music' || rawKind === 'video' ? rawKind : 'image';
        const prompt = readStringArg(call.args, 'prompt', 'description', 'style', 'text');
        const aspect = readStringArg(call.args, 'aspect', 'aspectRatio') || undefined;
        const title = readStringArg(call.args, 'title') || undefined;
        const instrumental = readBooleanArg(call.args, 'instrumental');
        const model = readStringArg(call.args, 'model') || undefined;
        const res = await this.ecosystem.mediaGenerate({
          kind,
          prompt,
          ...(aspect ? { aspect } : {}),
          ...(title ? { title } : {}),
          ...(instrumental !== undefined ? { instrumental } : {}),
          ...(model ? { model } : {}),
        });
        return { ok: res.ok, summary: res.summary, ...(res.data ? { data: res.data } : {}), stopLoop: true };
      }
      case 'hermes_bridge': {
        const rawMode = readStringArg(call.args, 'mode', 'action', 'subAction').toLowerCase() || 'status';
        const isForward = rawMode === 'forward_note' || rawMode === 'forward' || rawMode === 'send';
        const text = readStringArg(call.args, 'text', 'note', 'message', 'summary') || undefined;
        const res = await this.ecosystem.hermesBridge({
          mode: isForward ? 'forward_note' : 'status',
          ...(text ? { text } : {}),
        });
        return {
          ok: res.ok,
          summary: res.summary,
          ...(res.data ? { data: res.data } : {}),
          ...(isForward ? { stopLoop: true } : {}),
        };
      }
      case 'vacuum_control': {
        const rawAction = readStringArg(call.args, 'action', 'command', 'subAction', 'operation')
          .toLowerCase()
          .replace(/[\s-]+/g, '_');
        const actionAliases: Readonly<Record<string, VacuumControlAction>> = {
          start: 'start',
          sweep: 'start',
          clean: 'start',
          resume: 'start',
          baslat: 'start',
          calistir: 'start',
          supur: 'start',
          pause: 'pause',
          duraklat: 'pause',
          stop: 'stop',
          durdur: 'stop',
          kapat: 'stop',
          dock: 'dock',
          charge: 'dock',
          return: 'dock',
          home: 'dock',
          sarj: 'dock',
          sarja_don: 'dock',
          status: 'status',
          durum: 'status',
          battery: 'battery',
          pil: 'battery',
          set_fan: 'set_fan',
          fan: 'set_fan',
          suction: 'set_fan',
          power: 'set_fan',
          set_mop: 'set_mop',
          mop: 'set_mop',
          water: 'set_mop',
          paspas: 'set_mop',
          locate: 'locate',
          find: 'locate',
          bul: 'locate',
          inspect: 'inspect',
          detail: 'inspect',
          detay: 'inspect',
          query: 'inspect',
          consumables: 'consumables',
          maintenance: 'consumables',
          bakim: 'consumables',
          filtre: 'consumables',
          firca: 'consumables',
          history: 'history',
          gecmis: 'history',
          rooms: 'rooms',
          maps: 'rooms',
          odalar: 'rooms',
          clean_room: 'clean_room',
          room_clean: 'clean_room',
          oda_temizle: 'clean_room',
          set_volume: 'set_volume',
          volume: 'set_volume',
          ses: 'set_volume',
          set_repeat: 'set_repeat',
          repeat: 'set_repeat',
          twice: 'set_repeat',
          cift_gecis: 'set_repeat',
          set_mop_route: 'set_mop_route',
          mop_route: 'set_mop_route',
          route: 'set_mop_route',
          rota: 'set_mop_route',
          set_dnd: 'set_dnd',
          dnd: 'set_dnd',
          rahatsiz_etme: 'set_dnd',
        };
        const resolvedAction: VacuumControlAction = VACUUM_CONTROL_ACTIONS.has(
          rawAction as VacuumControlAction
        )
          ? (rawAction as VacuumControlAction)
          : (actionAliases[rawAction] ?? 'status');

        const rawFan = readStringArg(call.args, 'fanLevel', 'fan', 'power', 'mode', 'level').toLowerCase();
        const fanAliases: Readonly<Record<string, VacuumFanLevel>> = {
          quiet: 'quiet',
          silent: 'quiet',
          sessiz: 'quiet',
          eco: 'quiet',
          low: 'quiet',
          standard: 'standard',
          normal: 'standard',
          standart: 'standard',
          medium: 'standard',
          strong: 'strong',
          guclu: 'strong',
          high: 'strong',
          turbo: 'turbo',
          max: 'turbo',
          maksimum: 'turbo',
        };
        const fanLevel = fanAliases[rawFan];

        const rawMop = readStringArg(call.args, 'mopMode', 'mop', 'sweepMode', 'mode').toLowerCase();
        const mopAliases: Readonly<Record<string, VacuumMopMode>> = {
          sweep: 'sweep',
          vacuum: 'sweep',
          supur: 'sweep',
          mop: 'mop',
          paspas: 'mop',
          sweep_and_mop: 'sweep_and_mop',
          both: 'sweep_and_mop',
          karma: 'sweep_and_mop',
        };
        const mopMode = mopAliases[rawMop];

        const rawWater = readStringArg(call.args, 'waterLevel', 'water', 'su').toLowerCase();
        const waterAliases: Readonly<Record<string, VacuumWaterLevel>> = {
          low: 'low',
          dusuk: 'low',
          az: 'low',
          medium: 'medium',
          orta: 'medium',
          normal: 'medium',
          high: 'high',
          yuksek: 'high',
          cok: 'high',
        };
        const waterLevel = waterAliases[rawWater];

        const volume = readNumberArg(call.args, 'volume', 'level');
        const enabled = readBooleanArg(call.args, 'enabled', 'on', 'active');
        const rawRoute = readStringArg(call.args, 'mopRoute', 'route').toLowerCase();
        const mopRoute = rawRoute === 'y' || rawRoute === 's' ? rawRoute : undefined;
        const roomName = readStringArg(call.args, 'roomName', 'room') || undefined;
        const roomId = readNumberArg(call.args, 'roomId');
        const dndStartHour = readNumberArg(call.args, 'dndStartHour', 'startHour');
        const dndStartMinute = readNumberArg(call.args, 'dndStartMinute', 'startMinute');
        const dndEndHour = readNumberArg(call.args, 'dndEndHour', 'endHour');
        const dndEndMinute = readNumberArg(call.args, 'dndEndMinute', 'endMinute');

        const res = await this.ecosystem.vacuumControl({
          action: resolvedAction,
          ...(fanLevel ? { fanLevel } : {}),
          ...(mopMode ? { mopMode } : {}),
          ...(waterLevel ? { waterLevel } : {}),
          ...(volume !== undefined ? { volume } : {}),
          ...(enabled !== undefined ? { enabled } : {}),
          ...(mopRoute ? { mopRoute } : {}),
          ...(roomName ? { roomName } : {}),
          ...(roomId !== undefined ? { roomId } : {}),
          ...(dndStartHour !== undefined ? { dndStartHour } : {}),
          ...(dndStartMinute !== undefined ? { dndStartMinute } : {}),
          ...(dndEndHour !== undefined ? { dndEndHour } : {}),
          ...(dndEndMinute !== undefined ? { dndEndMinute } : {}),
        });
        const isDeepQuery =
          resolvedAction === 'inspect' ||
          resolvedAction === 'consumables' ||
          resolvedAction === 'history' ||
          resolvedAction === 'rooms';
        return {
          ok: res.ok,
          summary: res.summary,
          ...(res.data ? { data: res.data } : {}),
          ...(isDeepQuery ? {} : { stopLoop: true }),
        };
      }
      case 'smart_home_control': {
        const rawTarget = readStringArg(call.args, 'target', 'device', 'kind').toLowerCase();
        const targetAliases: Readonly<Record<string, SmartHomeDeviceKind | 'all'>> = {
          all: 'all',
          home: 'all',
          ev: 'all',
          air_purifier: 'air_purifier',
          purifier: 'air_purifier',
          hava_temizleyici: 'air_purifier',
          cat_litter_box: 'cat_litter_box',
          litter: 'cat_litter_box',
          kedi_tuvaleti: 'cat_litter_box',
          pet_feeder: 'pet_feeder',
          feeder: 'pet_feeder',
          mama_kabi: 'pet_feeder',
          refrigerator: 'refrigerator',
          fridge: 'refrigerator',
          buzdolabi: 'refrigerator',
          washer: 'washer',
          camasir: 'washer',
          dryer: 'dryer',
          kurutma: 'dryer',
          dishwasher: 'dishwasher',
          bulasik: 'dishwasher',
        };
        const target: SmartHomeDeviceKind | 'all' =
          rawTarget === 'all'
            ? 'all'
            : SMART_HOME_DEVICE_KINDS.has(rawTarget as SmartHomeDeviceKind)
              ? (rawTarget as SmartHomeDeviceKind)
              : (targetAliases[rawTarget] ?? 'all');

        const rawAction = readStringArg(call.args, 'action', 'command', 'operation')
          .toLowerCase()
          .replace(/[\s-]+/g, '_');
        const actionAliases: Readonly<Record<string, SmartHomeActionKind>> = {
          status: 'status',
          durum: 'status',
          inspect: 'inspect',
          detail: 'inspect',
          detay: 'inspect',
          query: 'inspect',
          history: 'history',
          gecmis: 'history',
          maintenance: 'maintenance',
          bakim: 'maintenance',
          list_programs: 'list_programs',
          programs: 'list_programs',
          programlar: 'list_programs',
          list_scenes: 'list_scenes',
          scenes: 'list_scenes',
          sahneler: 'list_scenes',
          trigger_scene: 'trigger_scene',
          scene: 'trigger_scene',
          home_status: 'home_status',
          turn_on: 'turn_on',
          on: 'turn_on',
          ac: 'turn_on',
          turn_off: 'turn_off',
          off: 'turn_off',
          kapat: 'turn_off',
          start: 'start',
          baslat: 'start',
          calistir: 'start',
          pause: 'pause',
          duraklat: 'pause',
          resume: 'resume',
          devam: 'resume',
          stop: 'stop',
          durdur: 'stop',
          clean: 'clean',
          temizle: 'clean',
          empty: 'empty',
          bosalt: 'empty',
          deodorize: 'deodorize',
          koku: 'deodorize',
          uv: 'deodorize',
          sterilize: 'deodorize',
          feed: 'feed',
          mama: 'feed',
          set_mode: 'set_mode',
          mode: 'set_mode',
          set_fan: 'set_fan',
          fan: 'set_fan',
          set_fan_level: 'set_fan_level',
          fan_speed: 'set_fan_level',
          set_temperature: 'set_temperature',
          temp: 'set_temperature',
          rapid_cool_on: 'rapid_cool_on',
          rapid_cool_off: 'rapid_cool_off',
          rapid_freeze_on: 'rapid_freeze_on',
          rapid_freeze_off: 'rapid_freeze_off',
          set_child_lock: 'set_child_lock',
          child_lock: 'set_child_lock',
          cocuk_kilidi: 'set_child_lock',
          set_display: 'set_display',
          display: 'set_display',
          screen: 'set_display',
          ekran: 'set_display',
          set_sound: 'set_sound',
          sound: 'set_sound',
          alarm: 'set_sound',
          ses: 'set_sound',
          set_light: 'set_light',
          light: 'set_light',
          isik: 'set_light',
          set_auto_clean: 'set_auto_clean',
          auto_clean: 'set_auto_clean',
          otomatik_temizle: 'set_auto_clean',
          set_delay: 'set_delay',
          delay: 'set_delay',
          gecikme: 'set_delay',
          set_vacation_mode: 'set_vacation_mode',
          vacation: 'set_vacation_mode',
          tatil: 'set_vacation_mode',
          set_door_alarm: 'set_door_alarm',
          door_alarm: 'set_door_alarm',
          kapi_alarmi: 'set_door_alarm',
          set_energy_saving: 'set_energy_saving',
          energy_saving: 'set_energy_saving',
          enerji_tasarrufu: 'set_energy_saving',
          self_check: 'self_check',
          diagnostics: 'self_check',
          kendi_testi: 'self_check',
          reset_filter: 'reset_filter',
        };
        const action: SmartHomeActionKind = SMART_HOME_ACTION_KINDS.has(
          rawAction as SmartHomeActionKind
        )
          ? (rawAction as SmartHomeActionKind)
          : (actionAliases[rawAction] ?? (target === 'all' ? 'home_status' : 'status'));

        const mode = readStringArg(call.args, 'mode');
        const rawFan = readStringArg(call.args, 'fanLevel', 'fan').toLowerCase();
        const fanLevel =
          rawFan === 'low' || rawFan === 'medium' || rawFan === 'high' ? rawFan : undefined;
        const fanSpeed = readNumberArg(call.args, 'fanSpeed', 'speed', 'level');
        const portions = readNumberArg(call.args, 'portions', 'count');
        const rawZone = readStringArg(call.args, 'zone').toLowerCase();
        const zone = rawZone === 'freezer' || rawZone === 'fridge' ? rawZone : undefined;
        const temperature = readNumberArg(call.args, 'temperature', 'temp');
        const enabled = readBooleanArg(call.args, 'enabled', 'on', 'active');
        const rawDisplay = readStringArg(call.args, 'displayLevel', 'brightness').toLowerCase();
        const displayLevel =
          rawDisplay === 'off' || rawDisplay === 'dim' || rawDisplay === 'bright'
            ? rawDisplay
            : undefined;
        const rawLightLevel = readStringArg(call.args, 'lightLevel', 'brightness').toLowerCase();
        const lightLevel =
          rawLightLevel === 'low' || rawLightLevel === 'medium' || rawLightLevel === 'high'
            ? rawLightLevel
            : undefined;
        const rawLightSetting = readStringArg(call.args, 'lightSetting', 'setting').toLowerCase();
        const lightSetting =
          rawLightSetting === 'interior' ||
          rawLightSetting === 'night' ||
          rawLightSetting === 'gradual'
            ? rawLightSetting
            : undefined;
        const delaySeconds = readNumberArg(call.args, 'delaySeconds', 'seconds');
        const delayMinutes = readNumberArg(call.args, 'delayMinutes', 'minutes');
        const alarmSound = readNumberArg(call.args, 'alarmSound', 'soundTone');
        const energyLevel = readNumberArg(call.args, 'energyLevel');
        const program = readStringArg(call.args, 'program', 'programName') || undefined;
        const spinSpeed = readNumberArg(call.args, 'spinSpeed', 'spin');
        const dryLevel = readStringArg(call.args, 'dryLevel') || undefined;
        const steam = readBooleanArg(call.args, 'steam');
        const antiCrease = readBooleanArg(call.args, 'antiCrease');
        const sceneName = readStringArg(call.args, 'sceneName', 'scene') || undefined;

        const deviceName = readStringArg(call.args, 'deviceName');
        const res = await this.ecosystem.smartHomeControl({
          target,
          action,
          ...(deviceName ? { deviceName } : {}),
          ...(mode ? { mode } : {}),
          ...(fanLevel ? { fanLevel } : {}),
          ...(fanSpeed !== undefined ? { fanSpeed } : {}),
          ...(portions !== undefined ? { portions } : {}),
          ...(zone ? { zone } : {}),
          ...(temperature !== undefined ? { temperature } : {}),
          ...(enabled !== undefined ? { enabled } : {}),
          ...(displayLevel ? { displayLevel } : {}),
          ...(lightLevel ? { lightLevel } : {}),
          ...(lightSetting ? { lightSetting } : {}),
          ...(delaySeconds !== undefined ? { delaySeconds } : {}),
          ...(delayMinutes !== undefined ? { delayMinutes } : {}),
          ...(alarmSound !== undefined ? { alarmSound } : {}),
          ...(energyLevel !== undefined ? { energyLevel } : {}),
          ...(program ? { program } : {}),
          ...(spinSpeed !== undefined ? { spinSpeed } : {}),
          ...(dryLevel ? { dryLevel } : {}),
          ...(steam !== undefined ? { steam } : {}),
          ...(antiCrease !== undefined ? { antiCrease } : {}),
          ...(sceneName ? { sceneName } : {}),
        });

        const isDeepQuery =
          action === 'inspect' ||
          action === 'history' ||
          action === 'maintenance' ||
          action === 'list_programs' ||
          action === 'list_scenes';

        return {
          ok: res.ok,
          summary: res.summary,
          ...(res.data ? { data: res.data } : {}),
          ...(isDeepQuery ? {} : { stopLoop: true }),
        };
      }
    }
  }

  /** Kullanıcı onayladığında bekleyen güvenlik kapısı eylemini yürütür. */
  async executeConfirmedRecord(
    record: PendingConfirmationRecord<CommandHubConfirmationPayload>,
    projects: ReadonlyArray<{ readonly id: string; readonly name: string }>
  ): Promise<CommandHubExecutionResult> {
    if (record.actionType === 'pet_feed' && record.payload.feeding) {
      const { deviceId, portions } = record.payload.feeding;
      const result = await this.ecosystem.smartHome.confirmFeeding(deviceId, portions);
      return { ...result, stopLoop: true };
    }
    return this.executeAction(
      {
        action: record.payload.action,
        args: record.payload.args,
      },
      {
        channel: record.channel,
        userText: record.summary,
        projects,
      },
      { bypassConfirmation: true }
    );
  }

  dispose(): void {
    this.disposed = true;
    this.ecosystem.dispose();
    for (const timer of this.reminderTimers.values()) {
      clearTimeout(timer);
    }
    this.reminderTimers.clear();
  }

  private resolveRiskActionType(call: CommandHubActionCall): string {
    if (call.action === 'phone_action') {
      const resolved = resolvePhoneSubAction(call.args);
      if (resolved?.action === 'dial_contact') return 'dial_contact';
    }
    if (call.action === 'atlas_handoff_status') {
      const rawMode = readStringArg(call.args, 'mode', 'action', 'type').toLowerCase();
      if (
        rawMode === 'write' ||
        rawMode === 'prepare' ||
        rawMode === 'create' ||
        readBooleanArg(call.args, 'write', 'create') === true
      ) {
        return 'atlas_handoff_write';
      }
    }
    if (call.action === 'media_generate') {
      const rawKind = readStringArg(call.args, 'kind', 'type', 'mediaType').toLowerCase();
      if (rawKind === 'video') return 'media_generate_video';
      if (readBooleanArg(call.args, 'usesCredits', 'creditBearing') === true) {
        return 'media_generate_credit';
      }
    }
    if (call.action === 'computer_task') {
      const goal = readStringArg(call.args, 'goal', 'task', 'text', 'prompt', 'agentPrompt');
      if (isDestructiveComputerGoal(goal)) return 'mac_shell_action';
    }
    if (call.action === 'hermes_bridge') {
      const rawMode = readStringArg(call.args, 'mode', 'action', 'subAction').toLowerCase();
      if (rawMode === 'forward_note' || rawMode === 'forward' || rawMode === 'send') {
        return 'hermes_forward_note';
      }
    }
    return call.action;
  }

  private describePendingAction(
    call: CommandHubActionCall,
    context: CommandHubExecutionContext
  ): string {
    if (call.action === 'cancel_chat') {
      const target = readStringArg(call.args, 'projectName', 'title', 'query', 'conversationId');
      return target
        ? `${target} sohbetindeki çalışan ajanı durdurmak istiyorum.`
        : 'Aktif çalışan ajan turunu durdurmak istiyorum.';
    }
    if (call.action === 'create_project') {
      const name = readStringArg(call.args, 'name', 'projectName') || 'yeni proje';
      return `Bilgisayarda "${name}" adında yeni bir yerel proje klasörü oluşturmak istiyorum.`;
    }
    if (call.action === 'phone_action') {
      const resolved = resolvePhoneSubAction(call.args);
      if (resolved?.action === 'dial_contact') {
        const target =
          readStringArg(call.args, 'target', 'contact', 'name', 'phone', 'number') || 'bu kişiyi';
        return `Telefonunda ${target} için arama başlatmak istiyorum.`;
      }
    }
    if (call.action === 'atlas_close_open_item') {
      const id = readStringArg(call.args, 'id', 'itemId', 'konuId', 'code').toUpperCase() || 'bu';
      return `Atlas açık konular listesindeki ${id} maddesini kapatmak istiyorum.`;
    }
    if (call.action === 'atlas_handoff_status') {
      const summary = readStringArg(call.args, 'summary', 'text', 'ozet').slice(0, 80);
      return summary
        ? `Atlas üzerinde "${summary}" özetiyle iş devri bırakmak istiyorum.`
        : 'Mac ve Huawei arası yeni iş devri kaydı oluşturmak istiyorum.';
    }
    if (call.action === 'media_generate') {
      const rawKind = readStringArg(call.args, 'kind', 'type', 'mediaType').toLowerCase();
      const label = rawKind === 'video' ? 'video' : rawKind === 'music' ? 'müzik' : 'medya';
      const prompt = readStringArg(call.args, 'prompt', 'description', 'style', 'text').slice(0, 80);
      return prompt
        ? `Google Flow üzerinden kredi kullanabilecek "${prompt}" ${label} üretimini başlatmak istiyorum.`
        : `Google Flow üzerinden kredi kullanabilecek ${label} üretimini başlatmak istiyorum.`;
    }
    if (call.action === 'hermes_bridge') {
      const text = readStringArg(call.args, 'text', 'note', 'message', 'summary').slice(0, 80);
      return text
        ? `Hermes Telegram kanalına "${text}" notunu iletmek istiyorum.`
        : 'Hermes Telegram kanalına not iletmek istiyorum.';
    }
    return `İstediğin "${context.userText.slice(0, 100)}" işlemini yürütmek istiyorum.`;
  }

  private async handleListActiveChats(): Promise<CommandHubExecutionResult> {
    if (!this.deps.ports.listActiveChats) {
      return { ok: false, summary: 'Aktif sohbet listesi şu an okunamıyor.' };
    }
    const chats = await this.deps.ports.listActiveChats();
    if (chats.length === 0) {
      return { ok: true, summary: 'Şu an kayıtlı aktif veya yakın tarihli bir sohbet görünmüyor.' };
    }
    const sorted = [...chats]
      .sort((a, b) => {
        const aActive = a.status === 'running' || a.status === 'awaiting-permission' ? 1 : 0;
        const bActive = b.status === 'running' || b.status === 'awaiting-permission' ? 1 : 0;
        if (aActive !== bActive) return bActive - aActive;
        return b.updatedAt - a.updatedAt;
      })
      .slice(0, 12);

    const lines = sorted.map((chat) => {
      const snippetPart = chat.snippet ? ` | özet: ${chat.snippet.slice(0, 120)}` : '';
      return `- [${chat.id}] ${chat.projectName} / ${chat.title} (${formatProviderDisplayName(chat.provider)}, ${chatStatusLabelTr(chat.status)})${snippetPart}`;
    });

    return {
      ok: true,
      summary: `Güncel sohbetler (${sorted.length} adet):\n${lines.join('\n')}`,
      data: { count: sorted.length },
    };
  }

  private async handleReadChat(args: Record<string, unknown>): Promise<CommandHubExecutionResult> {
    if (!this.deps.ports.listActiveChats || !this.deps.ports.readChatMessages) {
      return { ok: false, summary: 'Sohbet geçmişi okuma şu an kullanılamıyor.' };
    }
    const chats = await this.deps.ports.listActiveChats();
    const convId = readStringArg(args, 'conversationId', 'id');
    const query = readStringArg(args, 'query', 'projectName', 'title');
    const matched = matchChatCandidate(chats, convId, query);
    if (!matched) {
      return { ok: false, summary: 'Eşleşen bir sohbet bulunamadı.' };
    }
    const messages = await this.deps.ports.readChatMessages(matched.id, 4);
    if (messages.length === 0) {
      return {
        ok: true,
        summary: `${matched.projectName} projesindeki "${matched.title}" sohbetinde henüz mesaj görünmüyor.`,
      };
    }
    const formatted = messages
      .slice(-4)
      .map((m) => `${m.role === 'user' ? 'Kullanıcı' : 'Ajan'}: ${m.text.slice(0, 420)}`)
      .join('\n');
    return {
      ok: true,
      summary: `${matched.projectName} / ${matched.title} son mesajları:\n${formatted}`,
      data: { conversationId: matched.id },
    };
  }

  private async handleSteerChat(
    args: Record<string, unknown>,
    channel: HeySovraChannel
  ): Promise<CommandHubExecutionResult> {
    if (!this.deps.ports.listActiveChats || !this.deps.ports.steerChat) {
      return { ok: false, summary: 'Sohbet yönlendirme şu an kullanılamıyor.' };
    }
    const prompt = readStringArg(args, 'prompt', 'message', 'text', 'instruction');
    if (!prompt) {
      return { ok: false, summary: 'Mevcut sohbete ne yazmamı istediğini söyler misin?' };
    }
    const chats = await this.deps.ports.listActiveChats();
    const convId = readStringArg(args, 'conversationId', 'id');
    const query = readStringArg(args, 'query', 'projectName', 'title');
    const matched = matchChatCandidate(chats, convId, query);
    if (!matched) {
      return { ok: false, summary: 'Yönlendirilecek mevcut bir sohbet bulamadım.' };
    }
    const res = await this.deps.ports.steerChat(matched.id, prompt);
    if (!res.ok) {
      return {
        ok: false,
        summary: `${matched.projectName} sohbetine mesaj iletilemedi: ${res.error ?? 'bilinmeyen hata'}`,
        stopLoop: true,
      };
    }
    await Promise.resolve(
      this.deps.ports.onChatSteered?.({
        conversationId: matched.id,
        ...(matched.taskId ? { taskId: matched.taskId } : {}),
        projectId: matched.projectId,
        projectName: matched.projectName,
        taskTitle: matched.title,
        provider: matched.provider,
        prompt,
        channel,
      })
    ).catch(() => {});
    return {
      ok: true,
      summary: `${matched.projectName} projesindeki "${matched.title}" sohbetine yönlendirmeni ilettim.`,
      data: { conversationId: matched.id },
      stopLoop: true,
    };
  }

  private async handleCancelChat(args: Record<string, unknown>): Promise<CommandHubExecutionResult> {
    if (!this.deps.ports.listActiveChats || !this.deps.ports.cancelChat) {
      return { ok: false, summary: 'Sohbet durdurma şu an kullanılamıyor.', stopLoop: true };
    }
    const chats = await this.deps.ports.listActiveChats();
    const convId = readStringArg(args, 'conversationId', 'id');
    const query = readStringArg(args, 'query', 'projectName', 'title');
    const matched = matchChatCandidate(chats, convId, query);
    if (!matched) {
      return { ok: false, summary: 'Durdurulacak aktif bir sohbet bulunamadı.', stopLoop: true };
    }
    const res = await this.deps.ports.cancelChat(matched.id);
    if (!res.ok) {
      return {
        ok: false,
        summary: `${matched.projectName} sohbeti durdurulamadı: ${res.error ?? 'bilinmeyen hata'}`,
        stopLoop: true,
      };
    }
    return {
      ok: true,
      summary: `${matched.projectName} projesindeki "${matched.title}" sohbetinin aktif turunu durdurdum.`,
      data: { conversationId: matched.id },
      stopLoop: true,
    };
  }

  private async handleResolvePermission(
    args: Record<string, unknown>,
    channel: HeySovraChannel
  ): Promise<CommandHubExecutionResult> {
    if (!this.deps.ports.resolveLatestPermission) {
      return { ok: false, summary: 'Ajan izin yönetimi şu an kullanılamıyor.', stopLoop: true };
    }
    const approved = readBooleanArg(args, 'approved', 'allow') ?? true;
    const conversationId = readStringArg(args, 'conversationId') || undefined;
    const requestId = readStringArg(args, 'requestId') || undefined;
    const result = await this.deps.ports.resolveLatestPermission({
      channel,
      approved,
      ...(conversationId ? { conversationId } : {}),
      ...(requestId ? { requestId } : {}),
    });
    return {
      ok: result.ok,
      summary: result.summary,
      stopLoop: true,
    };
  }

  /**
   * "Mac'te / Huawei'de şunu yap" sesli komutu: ekranı görüp tıklayabilen (orkestra-computer +
   * Chrome köprüsü) ya da Huawei'ye SSH ile bağlanan bir ajan görevini izin sormadan başlatır.
   * Bitince izlenen görev duyurusuyla sonucu sesli bildirir.
   */
  private async handleComputerTask(
    args: Record<string, unknown>,
    context: CommandHubExecutionContext
  ): Promise<CommandHubExecutionResult> {
    if (!this.deps.ports.dispatchFreeChat) {
      return { ok: false, summary: 'Bilgisayar görevi başlatma şu an kullanılamıyor.', stopLoop: true };
    }
    const goal = (readStringArg(args, 'goal', 'task', 'text', 'prompt', 'agentPrompt') || context.userText)
      .replace(/\s+/g, ' ')
      .trim();
    if (!goal) {
      return { ok: false, summary: 'Bilgisayarda ne yapmamı istersin?', stopLoop: true };
    }
    const target = normalizeComputerTarget(readStringArg(args, 'target', 'device', 'host'));
    if (target === 'tv') {
      // TV için asla yeni sohbet/ajan açılmaz: kumanda gibi anında Google TV araması yapılır.
      this.lastTvActionAt = Date.now();
      const res = await this.ecosystem.tvControl({ action: 'search', query: goal });
      return { ok: res.ok, summary: res.summary, ...(res.data ? { data: res.data } : {}), stopLoop: true };
    }
    if (target === 'mac' && !this.deps.deviceActions.isMacHost()) {
      return {
        ok: false,
        summary: "Mac'i şu an bu bilgisayardan yönetemiyorum; telefonun Mac'e bağlıyken tekrar söyle.",
        stopLoop: true,
      };
    }
    const label = target === 'mac' ? 'Mac' : 'Huawei';
    const dispatched = await this.deps.ports.dispatchFreeChat({
      title: `${label}: ${goal.slice(0, 56)}`,
      prompt: buildComputerTaskPrompt(target, goal),
      channel: context.channel,
      // Sesli komutta kimse izin düğmesine basamaz; riskli hedefler zaten güvenlik kapısından geçer.
      permissionMode: 'bypass',
    });
    if (!dispatched.ok) {
      return {
        ok: false,
        summary: `${label} görevini başlatamadım: ${dispatched.error}`,
        stopLoop: true,
      };
    }
    return {
      ok: true,
      summary: `Tamam, ${target === 'mac' ? "Mac'te" : "Huawei'de"} hallediyorum. Bitince haber veririm.`,
      dispatchedTask: dispatched.task,
      stopLoop: true,
    };
  }

  private async handleDispatchFreeChat(
    args: Record<string, unknown>,
    context: CommandHubExecutionContext
  ): Promise<CommandHubExecutionResult> {
    if (!this.deps.ports.dispatchFreeChat) {
      return { ok: false, summary: 'Serbest sohbet başlatma şu an kullanılamıyor.', stopLoop: true };
    }
    const prompt = readStringArg(args, 'agentPrompt', 'prompt', 'text') || context.userText;
    const title = readStringArg(args, 'taskTitle', 'title') || prompt.slice(0, 60);
    const provider = readStringArg(args, 'provider') || undefined;
    const model = readStringArg(args, 'model') || undefined;
    const effort = readStringArg(args, 'effort') || undefined;
    const rawPerm = readStringArg(args, 'permissionMode');
    const permissionMode = (
      ['default', 'acceptEdits', 'plan', 'auto', 'bypass'].includes(rawPerm) ? rawPerm : undefined
    ) as HeySovraDispatchPermissionMode | undefined;
    const useAgentTeam = readBooleanArg(args, 'useAgentTeam');
    const teamPresetId = readStringArg(args, 'teamPresetId') || undefined;

    const dispatched = await this.deps.ports.dispatchFreeChat({
      title,
      prompt,
      channel: context.channel,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(useAgentTeam ? { useAgentTeam } : {}),
      ...(teamPresetId ? { teamPresetId } : {}),
    });
    if (!dispatched.ok) {
      return {
        ok: false,
        summary: `Serbest sohbet başlatılırken sorun çıktı: ${dispatched.error}`,
        stopLoop: true,
      };
    }
    return {
      ok: true,
      summary: useAgentTeam
        ? `Serbest sohbette Ajan Takımıyla "${dispatched.task.taskTitle}" görevini başlattım.`
        : `Serbest sohbette "${dispatched.task.taskTitle}" görevini başlattım.`,
      dispatchedTask: dispatched.task,
      stopLoop: true,
    };
  }

  private async handleCreateProject(args: Record<string, unknown>): Promise<CommandHubExecutionResult> {
    if (!this.deps.ports.createLocalProject) {
      return { ok: false, summary: 'Yeni proje oluşturma şu an kullanılamıyor.', stopLoop: true };
    }
    const name = readStringArg(args, 'name', 'projectName');
    if (!name) {
      return { ok: false, summary: 'Yeni projenin adını söyler misin?', stopLoop: true };
    }
    const initGitRepository = readBooleanArg(args, 'initGitRepository') ?? true;
    const created = await this.deps.ports.createLocalProject({ name, initGitRepository });
    if (!created.ok) {
      return {
        ok: false,
        summary: `Proje oluşturulamadı: ${created.error}`,
        stopLoop: true,
      };
    }
    return {
      ok: true,
      summary: `"${created.project.name}" projesi oluşturuldu ve listene eklendi.`,
      data: { projectId: created.project.id, projectName: created.project.name },
      stopLoop: true,
    };
  }

  private async handleScheduleReminder(
    args: Record<string, unknown>,
    channel: HeySovraChannel
  ): Promise<CommandHubExecutionResult> {
    await this.hydrateReminders();
    const text = readStringArg(args, 'text', 'message', 'reminder', 'label');
    if (!text) {
      return { ok: false, summary: 'Neyi hatırlatmamı istediğini söyler misin?', stopLoop: true };
    }
    const minutes = readNumberArg(args, 'delayMinutes', 'minutes');
    const seconds = readNumberArg(args, 'delaySeconds', 'seconds');
    const delayMs =
      seconds !== undefined && seconds > 0
        ? Math.round(seconds * 1000)
        : minutes !== undefined && minutes > 0
          ? Math.round(minutes * 60 * 1000)
          : 0;
    if (delayMs < 5_000 || delayMs > MAX_REMINDER_DELAY_MS) {
      return {
        ok: false,
        summary: 'Hatırlatıcı süresi en az 5 saniye, en fazla 7 gün olabilir.',
        stopLoop: true,
      };
    }

    const createdAt = this.now();
    const reminder: CommandHubPersistedReminder = {
      id: this.randomId(),
      channel,
      text: text.slice(0, 400),
      triggerAt: createdAt + delayMs,
      createdAt,
    };
    this.reminders = [...this.reminders, reminder]
      .sort((a, b) => a.triggerAt - b.triggerAt)
      .slice(0, MAX_REMINDERS);
    this.armReminderTimer(reminder);
    await this.persistReminders();

    const humanDelay =
      delayMs >= 3_600_000
        ? `${Math.round((delayMs / 3_600_000) * 10) / 10} saat`
        : delayMs >= 60_000
          ? `${Math.round(delayMs / 60_000)} dakika`
          : `${Math.round(delayMs / 1000)} saniye`;

    return {
      ok: true,
      summary: `Tamam, ${humanDelay} sonra "${reminder.text}" diye hatırlatacağım.`,
      data: { reminderId: reminder.id, triggerAt: reminder.triggerAt },
      stopLoop: true,
    };
  }

  private async handleCreateAutomation(
    args: Record<string, unknown>,
    context: CommandHubExecutionContext
  ): Promise<CommandHubExecutionResult> {
    if (!this.deps.ports.createAutomation) {
      return { ok: false, summary: 'Zamanlanmış otomasyon servisi şu an kullanılamıyor.', stopLoop: true };
    }
    const cronExpr = readStringArg(args, 'cronExpr', 'cron', 'schedule');
    const prompt = readStringArg(args, 'prompt', 'agentPrompt', 'task');
    const rawProject = readStringArg(args, 'projectId', 'projectName');
    const matchedProject =
      context.projects.find((p) => p.id === rawProject) ??
      context.projects.find((p) => foldText(p.name) === foldText(rawProject)) ??
      context.projects.find((p) => foldText(p.name).includes(foldText(rawProject)) && rawProject.length >= 3);

    if (!matchedProject) {
      return {
        ok: false,
        summary: 'Bu otomasyonu hangi proje için kurmamı istediğini söyler misin?',
        stopLoop: true,
      };
    }
    if (!cronExpr || !prompt) {
      return {
        ok: false,
        summary: 'Otomasyon için zaman planı ve yapılacak iş bilgisini biraz daha net söyler misin?',
        stopLoop: true,
      };
    }

    const name = readStringArg(args, 'name', 'title') || `${matchedProject.name} otomasyonu`;
    const provider = readStringArg(args, 'provider') || undefined;
    const model = readStringArg(args, 'model') || undefined;

    const created = await this.deps.ports.createAutomation({
      projectId: matchedProject.id,
      name,
      cronExpr,
      prompt,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
    });
    if (!created.ok) {
      return {
        ok: false,
        summary: `Otomasyon oluşturulamadı: ${created.error}`,
        stopLoop: true,
      };
    }
    return {
      ok: true,
      summary: `${matchedProject.name} projesi için "${created.name}" otomasyonunu kurdum.`,
      data: { automationId: created.automationId },
      stopLoop: true,
    };
  }

  private async handleGetUsageLimits(): Promise<CommandHubExecutionResult> {
    if (!this.deps.ports.getUsageLimits) {
      return { ok: false, summary: 'Kullanım limitleri servisi şu an erişilebilir değil.' };
    }
    const snapshot = await this.deps.ports.getUsageLimits();
    const lines: string[] = [];
    for (const [providerId, usage] of Object.entries(snapshot)) {
      if (!usage || usage.status !== 'available' || usage.windows.length === 0) continue;
      const windowSummary = usage.windows
        .slice(0, 2)
        .map((w) => {
          const remaining = Math.max(0, Math.round(100 - w.usedPercent));
          return `${w.label} yüzde ${remaining} kalan`;
        })
        .join(', ');
      lines.push(`${formatProviderDisplayName(providerId)}: ${windowSummary}`);
    }
    if (lines.length === 0) {
      return {
        ok: true,
        summary: 'Şu an aktif kota verisi okunabilen bir sağlayıcı görünmüyor.',
      };
    }
    return {
      ok: true,
      summary: `Güncel sağlayıcı kotaları: ${lines.join('; ')}.`,
      data: { providers: lines.length },
    };
  }

  private async handleUpdateVoiceSetting(
    args: Record<string, unknown>,
    channel: HeySovraChannel
  ): Promise<CommandHubExecutionResult> {
    if (!this.deps.ports.updateSettings) {
      return { ok: false, summary: 'Ayar güncelleme şu an kullanılamıyor.', stopLoop: true };
    }
    const patch: HeySovraSetSettingsInput = { channel };
    const changes: string[] = [];

    const autoSpeak = readBooleanArg(args, 'autoSpeakReplies', 'autoSpeak');
    if (autoSpeak !== undefined) {
      patch.autoSpeakReplies = autoSpeak;
      changes.push(autoSpeak ? 'otomatik sesli okuma açıldı' : 'otomatik sesli okuma kapatıldı');
    }
    const mediaDuck = readBooleanArg(args, 'mediaDuckOnWake', 'mediaDuck');
    if (mediaDuck !== undefined) {
      patch.mediaDuckOnWake = mediaDuck;
      changes.push(mediaDuck ? 'uyandırmada medya kısma açıldı' : 'uyandırmada medya kısma kapatıldı');
    }
    const announceTasks = readBooleanArg(args, 'announceTaskCompletions', 'announceTasks');
    if (announceTasks !== undefined) {
      patch.announceTaskCompletions = announceTasks;
      changes.push(announceTasks ? 'biten görev anonsları açıldı' : 'biten görev anonsları kapatıldı');
    }
    const rawAnnounceMode = readStringArg(args, 'taskAnnouncementMode', 'announcementMode', 'notifyMode')
      .toLowerCase()
      .replace(/\s+/g, '-');
    if (rawAnnounceMode) {
      if (
        rawAnnounceMode === 'voice-and-notification' ||
        rawAnnounceMode === 'both' ||
        rawAnnounceMode === 'ikisi' ||
        rawAnnounceMode === 'sesli-ve-bildirim'
      ) {
        patch.taskAnnouncementMode = 'voice-and-notification';
        patch.announceTaskCompletions = true;
        changes.push('biten görevler hem sesli hem bildirimle haber verilecek');
      } else if (
        rawAnnounceMode === 'voice' ||
        rawAnnounceMode === 'sesli' ||
        rawAnnounceMode === 'audio'
      ) {
        patch.taskAnnouncementMode = 'voice';
        patch.announceTaskCompletions = true;
        changes.push('biten görevler yalnızca sesli haber verilecek');
      } else if (
        rawAnnounceMode === 'notification' ||
        rawAnnounceMode === 'bildirim' ||
        rawAnnounceMode === 'silent' ||
        rawAnnounceMode === 'sessiz'
      ) {
        patch.taskAnnouncementMode = 'notification';
        patch.announceTaskCompletions = true;
        changes.push('biten görevler yalnızca bildirimle haber verilecek');
      }
    }
    const atlasAccess = readBooleanArg(args, 'atlasAccessEnabled', 'atlasAccess');
    if (atlasAccess !== undefined) {
      patch.atlasAccessEnabled = atlasAccess;
      changes.push(atlasAccess ? 'Atlas erişimi açıldı' : 'Atlas erişimi kapatıldı');
    }
    const dispatchProvider = readStringArg(args, 'dispatchProvider', 'provider');
    if (dispatchProvider) {
      patch.dispatchProvider = dispatchProvider.toLowerCase();
      changes.push(`varsayılan görev ajanı ${formatProviderDisplayName(dispatchProvider)} yapıldı`);
    }
    const dispatchEffort = readStringArg(args, 'dispatchEffort', 'effort');
    if (dispatchEffort) {
      patch.dispatchEffort = dispatchEffort.toLowerCase();
      changes.push(`varsayılan efor ${dispatchEffort} yapıldı`);
    }
    const rawPerm = readStringArg(args, 'dispatchPermissionMode', 'permissionMode');
    if (rawPerm && ['default', 'acceptEdits', 'plan', 'auto', 'bypass'].includes(rawPerm)) {
      patch.dispatchPermissionMode = rawPerm as HeySovraDispatchPermissionMode;
      changes.push(`varsayılan izin modu ${rawPerm} yapıldı`);
    }

    if (changes.length === 0) {
      return {
        ok: false,
        summary: 'Hangi Hey Sovra ayarını değiştirmemi istediğini tam anlayamadım.',
        stopLoop: true,
      };
    }

    await this.deps.ports.updateSettings(patch);
    return {
      ok: true,
      summary: `Tamam, ${changes.join(', ')}.`,
      stopLoop: true,
    };
  }

  private async handlePhoneAction(
    args: Record<string, unknown>,
    channel: HeySovraChannel
  ): Promise<CommandHubExecutionResult> {
    const resolved = resolvePhoneSubAction(args);
    if (!resolved) {
      return {
        ok: false,
        summary: 'Desteklenen bir telefon eylemi belirtilmedi.',
        stopLoop: true,
      };
    }
    const { action, matchedKey } = resolved;
    const params: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(args)) {
      if (k === matchedKey || k === 'phoneAction' || k === 'operation' || k === 'subAction') {
        continue;
      }
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        params[k] = v;
      }
    }

    const res = await this.deps.deviceActions.phoneAction({
      channel,
      action,
      params,
    });

    const isInspectStep =
      channel === 'desktop' && (action === 'screenshot' || action === 'list_apps' || action === 'ui_tree');

    return {
      ok: res.ok,
      summary: res.summary,
      ...(res.clientAction ? { clientAction: res.clientAction } : {}),
      ...(res.imageAttachment ? { imageAttachment: res.imageAttachment } : {}),
      ...(!isInspectStep ? { stopLoop: true } : {}),
    };
  }

  private armReminderTimer(reminder: CommandHubPersistedReminder): void {
    const existing = this.reminderTimers.get(reminder.id);
    if (existing) clearTimeout(existing);

    const remaining = Math.max(0, reminder.triggerAt - this.now());
    const stepDelay = Math.min(remaining, MAX_SETTIMEOUT_MS);
    const timer = setTimeout(() => {
      this.reminderTimers.delete(reminder.id);
      if (this.disposed) return;
      if (this.now() + 50 < reminder.triggerAt) {
        this.armReminderTimer(reminder);
        return;
      }
      this.reminders = this.reminders.filter((r) => r.id !== reminder.id);
      void this.persistReminders().catch(() => {});
      void Promise.resolve(this.deps.ports.onReminderTriggered?.(reminder)).catch(() => {});
    }, stepDelay);
    timer.unref();
    this.reminderTimers.set(reminder.id, timer);
  }

  private async persistReminders(): Promise<void> {
    if (!this.deps.ports.setReminders) return;
    await this.deps.ports.setReminders(this.reminders);
  }
}
