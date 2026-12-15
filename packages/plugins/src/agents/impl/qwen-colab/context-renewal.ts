import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { LoadSessionRequest, NewSessionRequest, StopReason } from '@agentclientprotocol/sdk';
import { COLAB_AI_GATEWAY_URL, extractAnthropicResponseText } from './gateway';

/**
 * Açık kaynaklı Colab ajanları (DeepSeek V4/V4.1, Qwen 4) için kesintisiz otomatik bağlam
 * yenileme ve proje devam motoru.
 *
 * Amaç: Bağlam dolduğunda, özetleme başarısız olduğunda ya da yüksek bağlamda zaman aşımı
 * yaşandığında ajanın hata verip durmasını tamamen engellemek; geçmişi hızla özetleyip
 * aynı sohbet içinde şeffaf biçimde taze bir bağlama aktarmak ve projeyi kaldığı yerden
 * otomatik olarak devam ettirmek.
 */

/** Yeni tura başlamadan önce proaktif olarak taze bağlama geçme doluluk oranı (%85). */
export const COLAB_PROACTIVE_RENEW_RATIO = 0.85;

/** Zaman aşımı veya max_tokens sonucunun bağlam kaynaklı sayılacağı doluluk oranı (%78). */
export const COLAB_HIGH_CONTEXT_RATIO = 0.78;

/** Tek bir kesintisiz görev boyunca izin verilen en fazla otomatik bağlam yenilemesi. */
export const MAX_AUTO_RENEWALS_PER_TURN = 12;

/** Hiç ilerleme olmadan arka arkaya kaç yenilemeden sonra döngü güvenlik için durur. */
export const MAX_CONSECUTIVE_NO_PROGRESS_RENEWALS = 2;

const MAX_ROLLOVER_MAP_ENTRIES = 200;
const MAX_JSONL_TAIL_BYTES = 768 * 1024;
const MAX_DIGEST_CHARS = 14_000;
const SUMMARY_REQUEST_TIMEOUT_MS = 45_000;

export interface ContextUsageLike {
  used: number;
  size: number;
}

export function resolveColabClaudeConfigDir(
  env: Record<string, string | undefined> = process.env
): string {
  return join(env.HOME || homedir(), '.orkestra', 'qwen-colab-claude');
}

export function stripInjectedWrapperTags(text: string): string {
  return text
    .replace(/<orkestra_context>[\s\S]*?<\/orkestra_context>/gi, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .trim();
}

export function isContextOverflowErrorText(text: string): boolean {
  if (!text) return false;
  return (
    /prompt is too long/i.test(text) ||
    /automatic compaction failed/i.test(text) ||
    /summarization produced empty response/i.test(text) ||
    /exceed_context_size_error/i.test(text) ||
    /exceeds the available context size/i.test(text) ||
    /context_length_exceeded/i.test(text) ||
    /maximum context length/i.test(text) ||
    /context window.*(?:full|exceeded|limit)/i.test(text) ||
    /input is too long/i.test(text)
  );
}

export function isHighContextTimeoutErrorText(text: string): boolean {
  if (!text) return false;
  return (
    /ConnectionIdle/i.test(text) ||
    /No data arrived within the connection idle limit/i.test(text) ||
    /Request timed out/i.test(text)
  );
}

/**
 * Claude Code'un özetleme başarısız olduğunda ya da bağlam taştığında kullanıcıya sentetik
 * asistan mesajı olarak bastığı ham hata metinlerini saptar.
 */
export function isSyntheticContextErrorChunk(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 600) return false;
  return (
    /^Prompt is too long\b/i.test(trimmed) ||
    /automatic compaction failed/i.test(trimmed) ||
    /summarization produced empty response/i.test(trimmed) ||
    /exceeds the available context size/i.test(trimmed) ||
    /exceed_context_size_error/i.test(trimmed)
  );
}

export function contextUsageRatio(usage: ContextUsageLike | null | undefined): number {
  if (!usage || !Number.isFinite(usage.size) || usage.size <= 0) return 0;
  if (!Number.isFinite(usage.used) || usage.used <= 0) return 0;
  return Math.min(1.5, usage.used / usage.size);
}

export function shouldProactivelyRenewContext(usage: ContextUsageLike | null | undefined): boolean {
  return contextUsageRatio(usage) >= COLAB_PROACTIVE_RENEW_RATIO;
}

export interface DetectRenewalTriggerInput {
  thrownError: unknown;
  syntheticContextError: string | null;
  stopReason: StopReason | null;
  usage: ContextUsageLike | null | undefined;
}

export function errorMessageOf(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const rec = err as { message?: unknown; data?: unknown };
    const parts: string[] = [];
    if (typeof rec.message === 'string') parts.push(rec.message);
    if (rec.data !== undefined) {
      try {
        parts.push(typeof rec.data === 'string' ? rec.data : JSON.stringify(rec.data));
      } catch {
        // Yoksay.
      }
    }
    if (parts.length > 0) return parts.join(' ');
  }
  return '';
}

/**
 * Bir turun bağlam dolması yüzünden kesilip kesilmediğini saptar.
 * Kesildiyse kullanıcıya gösterilecek kısa Türkçe gerekçeyi, aksi halde null döndürür.
 */
export function detectRenewalTrigger(input: DetectRenewalTriggerInput): string | null {
  const ratio = contextUsageRatio(input.usage);
  if (input.syntheticContextError) {
    if (/summarization produced empty response|automatic compaction failed/i.test(input.syntheticContextError)) {
      return 'otomatik özetleme tamamlanamadı';
    }
    return 'bağlam sınırı doldu';
  }

  const errText = errorMessageOf(input.thrownError);
  if (errText) {
    if (isContextOverflowErrorText(errText)) {
      return 'bağlam sınırı aşıldı';
    }
    if (isHighContextTimeoutErrorText(errText) && ratio >= COLAB_HIGH_CONTEXT_RATIO) {
      return 'yüksek bağlamda zaman aşımı oluştu';
    }
  }

  if (input.stopReason === 'max_tokens' && ratio >= COLAB_HIGH_CONTEXT_RATIO) {
    return 'bağlam tavanına ulaşıldı';
  }

  return null;
}

/**
 * Dış (Sovra) oturum kimliğini en güncel taze iç (Claude Code) oturum kimliğine bağlar.
 * Uygulama kapansa ya da sohbet uyusa bile yeniden açılışta taşmış eski oturum yerine
 * son yenilenen taze oturum yüklenir.
 */
export class SessionRolloverStore {
  private readonly filePath: string;
  private cache: Record<string, string> | null = null;

  constructor(filePath?: string) {
    this.filePath = filePath ?? join(resolveColabClaudeConfigDir(), 'rollover-map.json');
  }

  private load(): Record<string, string> {
    if (this.cache) return this.cache;
    try {
      if (!existsSync(this.filePath)) {
        this.cache = {};
        return this.cache;
      }
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const clean: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === 'string' && k && v) clean[k] = v;
        }
        this.cache = clean;
        return this.cache;
      }
    } catch {
      // Bozuk dosya varsa temiz haritayla devam et.
    }
    this.cache = {};
    return this.cache;
  }

  private persist(map: Record<string, string>): void {
    const entries = Object.entries(map);
    const trimmed =
      entries.length > MAX_ROLLOVER_MAP_ENTRIES
        ? Object.fromEntries(entries.slice(-MAX_ROLLOVER_MAP_ENTRIES))
        : map;
    this.cache = trimmed;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp.${process.pid}`;
      writeFileSync(tmp, `${JSON.stringify(trimmed, null, 2)}\n`, 'utf8');
      renameSync(tmp, this.filePath);
    } catch {
      // Diske yazılamazsa bellek içi eşlemeyle devam et.
    }
  }

  resolve(externalSessionId: string): string {
    const map = this.load();
    let current = externalSessionId;
    const seen = new Set<string>();
    while (map[current] && !seen.has(current)) {
      seen.add(current);
      current = map[current]!;
    }
    return current;
  }

  set(externalSessionId: string, internalSessionId: string): void {
    const map = { ...this.load() };
    if (externalSessionId === internalSessionId) {
      delete map[externalSessionId];
    } else {
      map[externalSessionId] = internalSessionId;
    }
    this.persist(map);
  }

  delete(externalSessionId: string): void {
    const map = this.load();
    if (!(externalSessionId in map)) return;
    const next = { ...map };
    delete next[externalSessionId];
    this.persist(next);
  }
}

export interface TrackedSessionState {
  externalSessionId: string;
  activeInternalSessionId: string;
  cwd: string | null;
  mcpServers: NewSessionRequest['mcpServers'];
  sessionMeta?: NewSessionRequest['_meta'];
  model?: string;
  modeId?: string;
  initialGoal: string;
  recentUserPrompts: string[];
  recentAssistantNotes: string[];
  recentTools: string[];
  renewalCount: number;
}

const MAX_RECENT_PROMPTS = 8;
const MAX_RECENT_NOTES = 8;
const MAX_RECENT_TOOLS = 25;

export class SessionRenewalTracker {
  private readonly sessions = new Map<string, TrackedSessionState>();
  private readonly internalToExternal = new Map<string, string>();
  private readonly store: SessionRolloverStore;

  constructor(store?: SessionRolloverStore) {
    this.store = store ?? new SessionRolloverStore();
  }

  registerNewSession(
    sessionId: string,
    params: Pick<NewSessionRequest, 'cwd' | 'mcpServers' | '_meta'>
  ): void {
    const state: TrackedSessionState = {
      externalSessionId: sessionId,
      activeInternalSessionId: sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      sessionMeta: params._meta,
      initialGoal: '',
      recentUserPrompts: [],
      recentAssistantNotes: [],
      recentTools: [],
      renewalCount: 0,
    };
    this.sessions.set(sessionId, state);
    this.internalToExternal.set(sessionId, sessionId);
  }

  resolvePersistedInternalId(externalSessionId: string): string {
    return this.store.resolve(externalSessionId);
  }

  registerLoadedSession(
    externalSessionId: string,
    internalSessionId: string,
    params: Pick<LoadSessionRequest, 'cwd' | 'mcpServers' | '_meta'>
  ): void {
    const existing = this.sessions.get(externalSessionId);
    const state: TrackedSessionState = existing ?? {
      externalSessionId,
      activeInternalSessionId: internalSessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      sessionMeta: params._meta,
      initialGoal: '',
      recentUserPrompts: [],
      recentAssistantNotes: [],
      recentTools: [],
      renewalCount: 0,
    };
    state.activeInternalSessionId = internalSessionId;
    state.cwd = params.cwd;
    state.mcpServers = params.mcpServers;
    state.sessionMeta = params._meta;
    this.sessions.set(externalSessionId, state);
    this.internalToExternal.set(internalSessionId, externalSessionId);
    this.internalToExternal.set(externalSessionId, externalSessionId);
  }

  get(externalSessionId: string): TrackedSessionState | undefined {
    return this.sessions.get(externalSessionId);
  }

  getInternalSessionId(externalSessionId: string): string {
    return this.sessions.get(externalSessionId)?.activeInternalSessionId ?? externalSessionId;
  }

  toExternalSessionId(internalSessionId: string): string {
    return this.internalToExternal.get(internalSessionId) ?? internalSessionId;
  }

  canCreateFreshSession(externalSessionId: string): boolean {
    const state = this.sessions.get(externalSessionId);
    return Boolean(state?.cwd);
  }

  buildNewSessionRequest(externalSessionId: string): NewSessionRequest | null {
    const state = this.sessions.get(externalSessionId);
    if (!state?.cwd) return null;
    return {
      cwd: state.cwd,
      mcpServers: state.mcpServers ?? [],
      ...(state.sessionMeta !== undefined ? { _meta: state.sessionMeta } : {}),
    };
  }

  applyRollover(externalSessionId: string, newInternalSessionId: string): number {
    const state = this.sessions.get(externalSessionId);
    if (state) {
      state.activeInternalSessionId = newInternalSessionId;
      state.renewalCount += 1;
    }
    this.internalToExternal.set(newInternalSessionId, externalSessionId);
    this.store.set(externalSessionId, newInternalSessionId);
    return state?.renewalCount ?? 1;
  }

  setModel(externalSessionId: string, model: string): void {
    const state = this.sessions.get(externalSessionId);
    if (state) state.model = model;
  }

  setMode(externalSessionId: string, modeId: string): void {
    const state = this.sessions.get(externalSessionId);
    if (state) state.modeId = modeId;
  }

  recordUserPrompt(externalSessionId: string, rawText: string): void {
    const state = this.sessions.get(externalSessionId);
    if (!state) return;
    const cleaned = stripInjectedWrapperTags(rawText);
    if (!cleaned || /^\s*\//.test(cleaned)) return;
    if (!state.initialGoal) {
      state.initialGoal = cleaned.slice(0, 1_500);
    }
    state.recentUserPrompts.push(cleaned.slice(0, 800));
    if (state.recentUserPrompts.length > MAX_RECENT_PROMPTS) {
      state.recentUserPrompts.splice(0, state.recentUserPrompts.length - MAX_RECENT_PROMPTS);
    }
  }

  recordAssistantNote(externalSessionId: string, text: string): void {
    const state = this.sessions.get(externalSessionId);
    if (!state) return;
    const cleaned = text.trim();
    if (!cleaned || isSyntheticContextErrorChunk(cleaned)) return;
    state.recentAssistantNotes.push(cleaned.slice(0, 800));
    if (state.recentAssistantNotes.length > MAX_RECENT_NOTES) {
      state.recentAssistantNotes.splice(0, state.recentAssistantNotes.length - MAX_RECENT_NOTES);
    }
  }

  recordToolActivity(externalSessionId: string, label: string): void {
    const state = this.sessions.get(externalSessionId);
    if (!state) return;
    const cleaned = label.replace(/\s+/g, ' ').trim();
    if (!cleaned) return;
    const entry = cleaned.slice(0, 220);
    if (state.recentTools[state.recentTools.length - 1] === entry) return;
    state.recentTools.push(entry);
    if (state.recentTools.length > MAX_RECENT_TOOLS) {
      state.recentTools.splice(0, state.recentTools.length - MAX_RECENT_TOOLS);
    }
  }

  removeSession(externalSessionId: string): void {
    const state = this.sessions.get(externalSessionId);
    if (state) {
      this.sessions.delete(externalSessionId);
      for (const [internalId, extId] of this.internalToExternal.entries()) {
        if (extId === externalSessionId) this.internalToExternal.delete(internalId);
      }
    }
  }
}

function findSessionJsonlPath(internalSessionId: string, configDir: string): string | null {
  if (!internalSessionId) return null;
  const projectsDir = join(configDir, 'projects');
  if (!existsSync(projectsDir)) return null;
  const targetName = `${internalSessionId}.jsonl`;
  try {
    for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = join(projectsDir, entry.name, targetName);
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

function readTailText(filePath: string, maxBytes: number): string {
  const st = statSync(filePath);
  if (st.size <= maxBytes) return readFileSync(filePath, 'utf8');
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const firstNewline = text.indexOf('\n');
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : text;
  } finally {
    closeSync(fd);
  }
}

export interface JsonlTranscriptDigest {
  latestCompactSummary: string;
  userMessages: string[];
  assistantMessages: string[];
  toolActions: string[];
}

/**
 * Claude Code'un diske yazdığı `.jsonl` oturum kaydından son özetleme sınırından itibaren
 * kullanıcı hedeflerini, asistan notlarını ve araç geçmişini çıkarır.
 */
export function readRecentJsonlDigest(
  internalSessionId: string,
  configDir: string = resolveColabClaudeConfigDir()
): JsonlTranscriptDigest | null {
  const filePath = findSessionJsonlPath(internalSessionId, configDir);
  if (!filePath) return null;

  let lines: string[];
  try {
    lines = readTailText(filePath, MAX_JSONL_TAIL_BYTES)
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
  } catch {
    return null;
  }

  let startIndex = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i]!.includes('"compact_boundary"')) {
      startIndex = i;
      break;
    }
  }

  let latestCompactSummary = '';
  const userMessages: string[] = [];
  const assistantMessages: string[] = [];
  const toolActions: string[] = [];

  for (let i = startIndex; i < lines.length; i += 1) {
    let entry: Record<string, unknown>;
    try {
      const parsed = JSON.parse(lines[i]!) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      entry = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry.isApiErrorMessage === true) continue;
    const type = entry.type;
    if (type !== 'user' && type !== 'assistant') continue;
    const message = entry.message as { content?: unknown } | undefined;
    if (!message) continue;

    const extractTexts = (content: unknown): string => {
      if (typeof content === 'string') return content;
      if (!Array.isArray(content)) return '';
      return content
        .filter(
          (b): b is { type: string; text: string } =>
            Boolean(b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string')
        )
        .map((b) => b.text)
        .join('\n');
    };

    if (type === 'user') {
      const rawText = extractTexts(message.content);
      if (/^This session is being continued from a previous conversation/i.test(rawText.trim())) {
        latestCompactSummary = stripInjectedWrapperTags(rawText).slice(0, 5_000);
        continue;
      }
      if (/<local-command-caveat>|<command-name>/i.test(rawText)) continue;
      const cleaned = stripInjectedWrapperTags(rawText);
      if (cleaned && cleaned !== '[Request interrupted by user]') {
        userMessages.push(cleaned.slice(0, 600));
      }
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as { type?: unknown; content?: unknown; is_error?: unknown };
          if (b.type === 'tool_result' && b.is_error === true) {
            const errTxt =
              typeof b.content === 'string'
                ? b.content
                : Array.isArray(b.content)
                  ? extractTexts(b.content)
                  : '';
            const shortErr = errTxt.replace(/\s+/g, ' ').trim().slice(0, 180);
            if (shortErr) toolActions.push(`ERROR: ${shortErr}`);
          }
        }
      }
    } else if (type === 'assistant') {
      const text = extractTexts(message.content).trim();
      if (text && !isSyntheticContextErrorChunk(text) && text !== 'No response requested.') {
        assistantMessages.push(text.slice(0, 600));
      }
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as { type?: unknown; name?: unknown; input?: unknown };
          if (b.type !== 'tool_use' || typeof b.name !== 'string') continue;
          const inp =
            b.input && typeof b.input === 'object' ? (b.input as Record<string, unknown>) : null;
          const detail =
            typeof inp?.file_path === 'string'
              ? inp.file_path
              : typeof inp?.path === 'string'
                ? inp.path
                : typeof inp?.command === 'string'
                  ? inp.command.replace(/\s+/g, ' ').slice(0, 150)
                  : typeof inp?.pattern === 'string'
                    ? inp.pattern
                    : '';
          toolActions.push(detail ? `${b.name}: ${detail}` : b.name);
        }
      }
    }
  }

  return {
    latestCompactSummary,
    userMessages: userMessages.slice(-8),
    assistantMessages: assistantMessages.slice(-8),
    toolActions: toolActions.slice(-24),
  };
}

export interface RenewalSummaryInput {
  tracked: TrackedSessionState | undefined;
  jsonlDigest: JsonlTranscriptDigest | null;
  latestUserText: string;
}

/** Model özetlemesine gerek kalmadan (veya yedek olarak) deterministik proje devir özeti üretir. */
export function buildDeterministicRenewalSummary(input: RenewalSummaryInput): string {
  const { tracked, jsonlDigest, latestUserText } = input;
  const primaryGoal =
    tracked?.initialGoal ||
    jsonlDigest?.userMessages[0] ||
    stripInjectedWrapperTags(latestUserText) ||
    'Aktif projeyi tamamla.';

  const userHistory = dedupeTail(
    [...(jsonlDigest?.userMessages ?? []), ...(tracked?.recentUserPrompts ?? [])],
    6
  );
  const assistantHistory = dedupeTail(
    [...(jsonlDigest?.assistantMessages ?? []), ...(tracked?.recentAssistantNotes ?? [])],
    6
  );
  const tools = dedupeTail(
    [...(jsonlDigest?.toolActions ?? []), ...(tracked?.recentTools ?? [])],
    18
  );

  const lines: string[] = ['### Ana Hedef', primaryGoal];
  if (jsonlDigest?.latestCompactSummary) {
    lines.push('', '### Önceki Özet', jsonlDigest.latestCompactSummary.slice(0, 3_500));
  }
  if (userHistory.length > 0) {
    lines.push('', '### Son Kullanıcı İstekleri', ...userHistory.map((m) => `- ${m}`));
  }
  if (tools.length > 0) {
    lines.push('', '### Son Yapılan Araç İşlemleri ve Dosyalar', ...tools.map((t) => `- ${t}`));
  }
  if (assistantHistory.length > 0) {
    lines.push('', '### Son Ajan Notları ve İlerleme', ...assistantHistory.map((a) => `- ${a}`));
  }
  return lines.join('\n').slice(0, MAX_DIGEST_CHARS);
}

function dedupeTail(items: string[], maxItems: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out.slice(-maxItems);
}

export interface BuildProjectContinuationSummaryOptions extends RenewalSummaryInput {
  model: string;
  englishOnly: boolean;
  gatewayUrl?: string;
  abortSignal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

/**
 * Çalışan Colab llama-server'a temiz, hafif ve düşüncesiz tek bir özetleme isteği atarak
 * taze bağlama aktarılacak yüksek yoğunluklu proje devir özetini oluşturur.
 * Sunucu başarısız olursa anında deterministik özete düşer (asla hata fırlatmaz).
 */
export async function buildProjectContinuationSummary(
  options: BuildProjectContinuationSummaryOptions
): Promise<string> {
  const deterministic = buildDeterministicRenewalSummary(options);
  const gatewayUrl = options.gatewayUrl ?? COLAB_AI_GATEWAY_URL;
  const fetchFn = options.fetchImpl ?? fetch;

  const instruction = options.englishOnly
    ? 'Create a concise, concrete, execution-ready project handoff summary so a fresh coding agent session can immediately continue the exact same project without losing any work. Include: (1) Main goal & user constraints, (2) Exact completed work, file paths, commands and outputs, (3) Exact current state / blocker right before context rollover, (4) Immediate concrete next steps. Keep it under 900 words. Output plain Markdown only.'
    : 'Aşağıdaki konuşma dökümünü taze bir bağlama aktarılacak, hemen uygulanabilir ve net bir proje devir özetine çevir. Şunları mutlaka koru: (1) Kullanıcının ana hedefi ve kuralları, (2) Şimdiye kadar tamamlanan işler ve kesin dosya yolları/çıktıları, (3) Bağlam dolmadan hemen önceki mevcut durum, (4) Hiç durmadan şimdi yapılacak sıradaki adımlar. En fazla 900 kelime yaz, sadece sade Markdown çıktı ver.';

  const timeoutSignal = AbortSignal.timeout(SUMMARY_REQUEST_TIMEOUT_MS);
  const signal = options.abortSignal
    ? AbortSignal.any([options.abortSignal, timeoutSignal])
    : timeoutSignal;

  try {
    const res = await fetchFn(`${gatewayUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'x-api-key': 'colab-local-qwen4',
      },
      body: JSON.stringify({
        model: options.model,
        max_tokens: 2048,
        stream: false,
        thinking: { type: 'disabled' },
        extra_params: {
          thinking_budget_tokens: 0,
          chat_template_kwargs: { enable_thinking: false },
        },
        messages: [
          {
            role: 'user',
            content: `${instruction}\n\n---\n\n${deterministic}`,
          },
        ],
      }),
      signal,
    });
    if (!res.ok) return deterministic;
    const raw = await res.text();
    const isSse = String(res.headers.get('content-type') ?? '').includes('text/event-stream');
    const summary = extractAnthropicResponseText(raw, isSse);
    if (summary.length >= 40) return summary;
  } catch {
    // Zaman aşımı veya geçici sunucu hatasında deterministik özetle kesintisiz devam et.
  }

  return deterministic;
}

export interface BuildFreshContextContinuationPromptOptions {
  summary: string;
  latestUserText: string;
  renewalNumber: number;
  englishOnly: boolean;
  isProactiveUserTurn?: boolean;
}

/**
 * Yeni açılan taze bağlam oturumuna gönderilecek ilk devam mesajını oluşturur.
 */
export function buildFreshContextContinuationPrompt(
  options: BuildFreshContextContinuationPromptOptions
): string {
  const cleanUser = stripInjectedWrapperTags(options.latestUserText);
  if (options.englishOnly) {
    const header = options.isProactiveUserTurn
      ? `[Automatic Fresh Context Rollover #${options.renewalNumber}] The previous context was nearly full, so the session was automatically renewed with a summary of prior work.`
      : `[Automatic Fresh Context Rollover #${options.renewalNumber}] The previous context reached its limit mid-task, so the session was automatically renewed with a summary of prior work.`;
    const directive = options.isProactiveUserTurn
      ? 'Now handle the user request below immediately using the summary above as your full working history.'
      : 'Continue the project IMMEDIATELY from the exact point where the previous context stopped. Do NOT ask for confirmation, do NOT repeat finished work, and keep working until the task is complete.';
    return [
      header,
      '',
      '## Previous Context Summary',
      options.summary,
      ...(cleanUser ? ['', '## Latest User Request', cleanUser] : []),
      '',
      directive,
    ].join('\n');
  }

  const header = options.isProactiveUserTurn
    ? `[Otomatik Taze Bağlam Geçişi #${options.renewalNumber}] Önceki bağlam dolmaya yaklaştığı için geçmiş özetlenip otomatik olarak yeni bağlama aktarıldı.`
    : `[Otomatik Taze Bağlam Geçişi #${options.renewalNumber}] Önceki bağlam görev sırasında dolduğu için geçmiş özetlenip otomatik olarak yeni bağlama aktarıldı.`;
  const directive = options.isProactiveUserTurn
    ? 'Yukarıdaki geçmiş özetini temel alarak aşağıdaki kullanıcı isteğini hemen yerine getir.'
    : 'Yukarıdaki özet ve proje durumuna göre kullanıcıdan tekrar onay beklemeden, bitmiş işleri tekrar etmeden HEMEN kaldığın yerden projeye devam et ve görevi tamamla.';

  return [
    header,
    '',
    '## Önceki Bağlam Özeti',
    options.summary,
    ...(cleanUser ? ['', '## Son Kullanıcı İsteği', cleanUser] : []),
    '',
    directive,
  ].join('\n');
}
