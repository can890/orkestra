import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Logger } from '@orkestra/shared/logger';
import {
  DEFAULT_HEY_SOVRA_MODEL_ID,
  SUPPORTED_HEY_SOVRA_MODELS,
  type HeySovraMessage,
} from '@core/features/hey-sovra/api/contract';

export type HydrogenProjectRef = {
  readonly id: string;
  readonly name: string;
  readonly path: string;
};

export type HydrogenRouteDecision = {
  readonly intent: 'chat' | 'dispatch_project_task' | 'clarify';
  readonly reply: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly taskTitle?: string;
  readonly agentPrompt?: string;
};

export type HydrogenRunner = {
  ask(prompt: string, options?: { modelId?: string; timeoutMs?: number }): Promise<string>;
  dispose(): void;
};

export type SpawnAgyProcess = (
  command: string,
  args: readonly string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; stdio: ['pipe', 'pipe', 'pipe'] }
) => ChildProcessWithoutNullStreams;

export type WarmHydrogenRunnerOptions = {
  defaultModelId?: string;
  idleTimeoutMs?: number;
  requestTimeoutMs?: number;
  cwd?: string;
  resolveBinary?: () => string | null;
  spawnProcess?: SpawnAgyProcess;
  logger?: Pick<Logger, 'info' | 'warn' | 'debug'>;
};

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 40_000;
const MAX_LINE_BYTES = 2 * 1024 * 1024;

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function candidateSearchDirs(): string[] {
  const home = homedir();
  const pathDirs = (process.env.PATH ?? '').split(':').filter(Boolean);
  const extraDirs = [
    join(home, '.local', 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.antigravity', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ];
  return [...new Set([...pathDirs, ...extraDirs])];
}

export function resolveAgyBinary(): string | null {
  for (const dir of candidateSearchDirs()) {
    const full = join(dir, 'agy');
    if (isExecutable(full)) return full;
  }
  return null;
}

function buildAgyEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.PATH = candidateSearchDirs().join(':');
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.CLAUDE_CODE_SSE_PORT;
  return env;
}

export function normalizeHydrogenModelId(modelId?: string): string {
  const trimmed = modelId?.trim();
  if (
    trimmed &&
    (SUPPORTED_HEY_SOVRA_MODELS as readonly string[]).includes(trimmed)
  ) {
    return trimmed;
  }
  return DEFAULT_HEY_SOVRA_MODEL_ID;
}

function effortForModel(modelId: string): 'low' | 'medium' | 'high' {
  if (modelId.endsWith('-high')) return 'high';
  if (modelId.endsWith('-medium')) return 'medium';
  return 'low';
}

type PendingTurn = {
  resolve: (value: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  collectedText: string;
};

type WarmProcessState = {
  child: ChildProcessWithoutNullStreams;
  modelId: string;
  closed: boolean;
  pending: PendingTurn | null;
  stderrTail: string;
};

/**
 * Antigravity CLI (`agy`) sürecini stream-json modunda sıcak (kalıcı) tutar.
 * İlk konuşmadan sonra yeniden başlatma gecikmesi olmadan saniyeler içinde yanıt verir;
 * 15 dk boşta kalınca otomatik kapanır ve beklenmedik hata/zaman aşımında bir kez tazelenir.
 */
export class WarmHydrogenRunner implements HydrogenRunner {
  private readonly defaultModelId: string;
  private readonly idleTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly cwd?: string;
  private readonly resolveBinary: () => string | null;
  private readonly spawnProcess: SpawnAgyProcess;
  private readonly logger?: Pick<Logger, 'info' | 'warn' | 'debug'>;

  private proc: WarmProcessState | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;

  constructor(options: WarmHydrogenRunnerOptions = {}) {
    this.defaultModelId = normalizeHydrogenModelId(options.defaultModelId);
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.cwd = options.cwd;
    this.resolveBinary = options.resolveBinary ?? resolveAgyBinary;
    this.spawnProcess =
      options.spawnProcess ??
      ((command, args, spawnOptions) => spawn(command, [...args], spawnOptions));
    this.logger = options.logger;
  }

  ask(prompt: string, options?: { modelId?: string; timeoutMs?: number }): Promise<string> {
    const modelId = normalizeHydrogenModelId(options?.modelId ?? this.defaultModelId);
    const timeoutMs = options?.timeoutMs ?? this.requestTimeoutMs;
    const job = this.queue.then(() => this.runWithRetry(prompt, modelId, timeoutMs));
    this.queue = job.catch(() => {});
    return job;
  }

  dispose(): void {
    this.disposed = true;
    this.clearIdleTimer();
    this.terminateProcess('Hey Sovra oturumu kapatıldı.');
  }

  private async runWithRetry(prompt: string, modelId: string, timeoutMs: number): Promise<string> {
    if (this.disposed) {
      throw new Error('Hey Sovra yönlendiricisi kapatıldı.');
    }
    try {
      return await this.runOnce(prompt, modelId, timeoutMs);
    } catch (firstError) {
      if (this.disposed) throw firstError;
      this.logger?.warn('Hey Sovra sıcak agy oturumu hata verdi, bir kez yenileniyor', {
        modelId,
        error: firstError instanceof Error ? firstError.message : String(firstError),
      });
      this.terminateProcess('Sıcak oturum yeniden başlatılıyor.');
      return await this.runOnce(prompt, modelId, timeoutMs);
    }
  }

  private ensureProcess(modelId: string): WarmProcessState {
    if (this.proc && !this.proc.closed && this.proc.modelId === modelId) {
      return this.proc;
    }
    if (this.proc) {
      this.terminateProcess('Model değiştiği için sıcak oturum yenileniyor.');
    }
    const binary = this.resolveBinary();
    if (!binary) {
      throw new Error('Antigravity CLI (agy) bulunamadı.');
    }
    const args = [
      '--model',
      modelId,
      '--effort',
      effortForModel(modelId),
      '--disable-slash-commands',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
    ];
    const child = this.spawnProcess(binary, args, {
      cwd: this.cwd ?? homedir(),
      env: buildAgyEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const state: WarmProcessState = {
      child,
      modelId,
      closed: false,
      pending: null,
      stderrTail: '',
    };
    this.proc = state;

    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => this.handleStdoutLine(state, line));

    child.stderr.on('data', (chunk: Buffer | string) => {
      const next = state.stderrTail + chunk.toString();
      state.stderrTail = next.length > 2048 ? next.slice(-2048) : next;
    });

    child.stdin.on('error', () => {
      // Süreç kapanırken oluşabilecek EPIPE hatalarını yut; exit/error işleyicisi toparlar.
    });

    child.on('error', (error) => {
      state.closed = true;
      rl.close();
      if (this.proc === state) this.proc = null;
      this.rejectPending(state, error instanceof Error ? error : new Error(String(error)));
    });

    child.on('close', (code, signal) => {
      state.closed = true;
      rl.close();
      if (this.proc === state) this.proc = null;
      const suffix = state.stderrTail.trim() ? `: ${state.stderrTail.trim()}` : '';
      this.rejectPending(
        state,
        new Error(
          `Antigravity süreci kapandı (kod=${code ?? 'null'}${signal ? `, sinyal=${signal}` : ''})${suffix}`
        )
      );
    });

    return state;
  }

  private handleStdoutLine(state: WarmProcessState, line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (trimmed.length > MAX_LINE_BYTES) {
      this.rejectPending(state, new Error('Antigravity yanıt satırı çok büyük.'));
      state.child.kill('SIGTERM');
      return;
    }

    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    const pending = state.pending;
    if (!pending) return;

    // Bazı agy sürümleri metni step_update içinde de gönderebilir; yedek olarak topla.
    if (event.event === 'step_update' && event.step_update && typeof event.step_update === 'object') {
      const update = event.step_update as {
        step_type?: string;
        text?: string;
        delta?: string;
        response?: string;
      };
      if (typeof update.delta === 'string') {
        pending.collectedText += update.delta;
      } else if (typeof update.response === 'string' && update.response.trim()) {
        pending.collectedText = update.response;
      } else if (update.step_type === 'response' && typeof update.text === 'string') {
        pending.collectedText = update.text;
      }
      return;
    }

    if (event.event === 'result') {
      const result = (event.result ?? {}) as {
        status?: string;
        response?: unknown;
        error?: unknown;
      };
      state.pending = null;
      clearTimeout(pending.timer);
      this.armIdleTimer();

      if (result.status && result.status !== 'SUCCESS') {
        const errMsg =
          typeof result.error === 'string' && result.error.trim()
            ? result.error.trim()
            : `Antigravity yanıtı tamamlanamadı (${result.status}).`;
        pending.reject(new Error(errMsg));
        return;
      }

      const responseText =
        typeof result.response === 'string' && result.response.trim()
          ? result.response
          : pending.collectedText;
      pending.resolve(responseText.trim());
    }
  }

  private runOnce(prompt: string, modelId: string, timeoutMs: number): Promise<string> {
    this.clearIdleTimer();
    const state = this.ensureProcess(modelId);

    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (state.pending?.timer === timer) {
          state.pending = null;
          this.terminateProcess('Antigravity yanıt zaman aşımına uğradı.');
          reject(new Error(`Antigravity yanıtı ${timeoutMs}ms içinde gelmedi.`));
        }
      }, timeoutMs);
      timer.unref();

      state.pending = {
        resolve,
        reject,
        timer,
        collectedText: '',
      };

      const payload = `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
      try {
        state.child.stdin.write(payload, 'utf8', (writeError) => {
          if (writeError && state.pending?.timer === timer) {
            state.pending = null;
            clearTimeout(timer);
            reject(writeError);
          }
        });
      } catch (error) {
        if (state.pending?.timer === timer) {
          state.pending = null;
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
  }

  private rejectPending(state: WarmProcessState, error: Error): void {
    const pending = state.pending;
    if (!pending) return;
    state.pending = null;
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.disposed || this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.terminateProcess('Boşta kalma süresi doldu.');
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private terminateProcess(reason: string): void {
    this.clearIdleTimer();
    const current = this.proc;
    this.proc = null;
    if (!current) return;
    this.rejectPending(current, new Error(reason));
    if (!current.closed) {
      current.closed = true;
      try {
        current.child.stdin.end();
      } catch {
        // yoksay
      }
      try {
        current.child.kill('SIGTERM');
      } catch {
        // yoksay
      }
    }
  }
}

/** Türkçe/fonetik/slug karşılaştırması için metni tek biçime sokar. */
function foldProjectText(raw: string): string {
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
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function compactProjectKey(raw: string): string {
  return foldProjectText(raw).replace(/\s+/g, '');
}

function phoneticCompactKey(raw: string): string {
  return compactProjectKey(raw)
    .replace(/shopify/g, 'shopfy')
    .replace(/sopify/g, 'shopfy')
    .replace(/sopy/g, 'shopfy')
    .replace(/sovra/g, 'orkestra')
    .replace(/eyay/g, 'ai')
    .replace(/eai/g, 'ai')
    .replace(/v/g, 'v')
    .replace(/y/g, 'i');
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;

  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = curr[j]!;
  }
  return prev[b.length]!;
}

function projectAliases(project: HydrogenProjectRef): string[] {
  const pathSegments = project.path.split(/[\\/]+/).filter(Boolean);
  const folderName = pathSegments[pathSegments.length - 1] ?? '';
  const aliases = new Set<string>([project.name, folderName]);

  // "Orkestra-ana" / "orkestra" projesi kullanıcı dilinde "Sovra" olarak da anılır.
  const foldedName = compactProjectKey(project.name);
  const foldedFolder = compactProjectKey(folderName);
  if (foldedName.includes('orkestra') || foldedFolder.includes('orkestra')) {
    aliases.add('orkestra');
    aliases.add('sovra');
  }

  return [...aliases].filter(Boolean);
}

function scoreCandidate(query: string, project: HydrogenProjectRef): number {
  const qCompact = compactProjectKey(query);
  const qPhonetic = phoneticCompactKey(query);
  if (!qCompact) return 0;

  let best = 0;
  for (const alias of projectAliases(project)) {
    const aFold = foldProjectText(alias);
    const aCompact = compactProjectKey(alias);
    const aPhonetic = phoneticCompactKey(alias);
    if (!aCompact) continue;

    if (qCompact === aCompact) return 1.0;
    if (qPhonetic === aPhonetic) best = Math.max(best, 0.97);

    // "shopfy-app" gibi "-app" / "-ana" ekli proje adlarında kök eşleşmesi
    const aRoot = aFold.replace(/\b(app|ana|web|api|mobile|desktop|project|projesi)\b/g, '').replace(/\s+/g, '');
    if (aRoot.length >= 3 && (qCompact === aRoot || qPhonetic === phoneticCompactKey(aRoot))) {
      best = Math.max(best, 0.94);
    }

    // Sorgu tam proje adını kelime veya bitişik biçimde içeriyorsa
    if (aCompact.length >= 4 && (qCompact.includes(aCompact) || aCompact.includes(qCompact))) {
      const ratio = Math.min(qCompact.length, aCompact.length) / Math.max(qCompact.length, aCompact.length);
      best = Math.max(best, 0.72 + ratio * 0.22);
    }

    // Fonetik kapsama
    if (
      aPhonetic.length >= 4 &&
      (qPhonetic.includes(aPhonetic) || aPhonetic.includes(qPhonetic))
    ) {
      const ratio =
        Math.min(qPhonetic.length, aPhonetic.length) /
        Math.max(qPhonetic.length, aPhonetic.length);
      best = Math.max(best, 0.7 + ratio * 0.22);
    }

    // Fonetik Levenshtein benzerliği (örn. "şopify" vs "shopfyapp" / "shopfy")
    const targets = aRoot.length >= 3 ? [aPhonetic, phoneticCompactKey(aRoot)] : [aPhonetic];
    for (const target of targets) {
      if (!target) continue;
      const dist = levenshteinDistance(qPhonetic, target);
      const maxLen = Math.max(qPhonetic.length, target.length);
      const sim = maxLen > 0 ? 1 - dist / maxLen : 0;
      if (sim >= 0.72) {
        best = Math.max(best, sim * 0.92);
      }
    }
  }
  return best;
}

/**
 * Türkçe okunuş, tire/boşluk ve yazım farklarına rağmen proje adını listedeki gerçek projeyle eşleştirir.
 * Örn: "can seller ai" -> `cansellerai`, "şopify" -> `shopfy-app`, "tv kontrol" -> `tv-kontrol`, "sovra" -> `orkestra`.
 */
export function matchProjectByName(
  query: string,
  projects: readonly HydrogenProjectRef[]
): HydrogenProjectRef | null {
  if (!query.trim() || projects.length === 0) return null;

  const scored = projects
    .map((project) => ({ project, score: scoreCandidate(query, project) }))
    .sort((a, b) => b.score - a.score);

  const top = scored[0];
  if (!top || top.score < 0.72) return null;

  const second = scored[1];
  if (second && top.score - second.score < 0.05 && top.score < 0.95) {
    return null;
  }

  return top.project;
}

function buildRouterPrompt(input: {
  userText: string;
  history: readonly Pick<HeySovraMessage, 'role' | 'text'>[];
  projects: readonly HydrogenProjectRef[];
}): string {
  const recentHistory = input.history.slice(-8);
  const historyLines =
    recentHistory.length > 0
      ? recentHistory
          .map((item) => `${item.role === 'user' ? 'Kullanıcı' : 'Sovra'}: ${item.text}`)
          .join('\n')
      : '(Henüz önceki mesaj yok)';

  const projectLines =
    input.projects.length > 0
      ? input.projects.map((p) => `- id: "${p.id}" | name: "${p.name}" | path: "${p.path}"`).join('\n')
      : '(Henüz kayıtlı proje yok)';

  return [
    'Sen "Hey Sovra" mini sesli ve yazılı asistan yönlendiricisisin.',
    'Görevin kullanıcının mesajını anlayıp YALNIZCA geçerli tek bir JSON nesnesi döndürmektir.',
    'Hiçbir açıklama, markdown kod bloğu veya fazladan metin ekleme; sadece ham JSON ver.',
    '',
    'Karar kuralları:',
    '1. Kullanıcı normal sohbet ediyor, soru soruyor, fikir danışıyor veya selamlaşıyorsa `intent: "chat"` seç. Yeni görev AÇMA.',
    '2. Kullanıcı belirli bir projede kod yazılmasını, hata çözülmesini, test çalıştırılmasını, düzenleme/analiz yapılmasını veya bir görev başlatılmasını istiyorsa ve hedef proje listede kesin olarak belli ise `intent: "dispatch_project_task"` seç.',
    '3. Kullanıcı bir proje görevi istiyor ama hangi projede çalışılacağı belirsizse `intent: "clarify"` seç ve nazikçe hangi projeyi kastettiğini sor.',
    '4. `reply`: Kullanıcıya söylenecek kısa, samimi, sade günlük Türkçe yanıt. Sesli okunmaya uygun olsun; markdown, kod bloğu, dosya yolu veya teknik terim yığını kullanma.',
    '5. `agentPrompt` (yalnızca `dispatch_project_task` için): YALNIZCA kullanıcının aktif ajana iletmek istediği işi sade, net ve eksiksiz ifade eden metin yaz. Ekstra adım, yorum, tavsiye veya çözüm planı UYDURMA; sadece kullanıcının dediğini ilet!',
    '6. `taskTitle` (yalnızca `dispatch_project_task` için): 3-6 kelimelik kısa Türkçe görev başlığı.',
    '7. `projectId` ve `projectName` (yalnızca `dispatch_project_task` için): Aşağıdaki listedeki gerçek `id` ve `name` değerlerini kullan.',
    '',
    'Beklenen JSON biçimi:',
    '{',
    '  "intent": "chat" | "dispatch_project_task" | "clarify",',
    '  "reply": "Kısa günlük Türkçe yanıt",',
    '  "projectId": "opsiyonel",',
    '  "projectName": "opsiyonel",',
    '  "taskTitle": "opsiyonel",',
    '  "agentPrompt": "opsiyonel"',
    '}',
    '',
    'Mevcut Sovra projeleri:',
    projectLines,
    '',
    'Son mini sohbet geçmişi:',
    historyLines,
    '',
    `Kullanıcının son mesajı: ${input.userText}`,
  ].join('\n');
}

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced?.[1]) return fenced[1].trim();
  return trimmed;
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = stripCodeFences(raw);
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // İlk `{` ile son `}` arasını dene
  }

  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(cleaned.slice(start, end + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function cleanSpokenReply(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function deriveShortTaskTitle(prompt: string): string {
  const words = prompt
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return 'Yeni görev';
  return words.slice(0, 6).join(' ');
}

export function parseHydrogenRouterResponse(
  rawResponse: string,
  userText: string,
  projects: readonly HydrogenProjectRef[]
): HydrogenRouteDecision {
  const parsed = extractJsonObject(rawResponse);
  if (!parsed) {
    const fallbackReply = cleanSpokenReply(stripCodeFences(rawResponse));
    return {
      intent: 'chat',
      reply: fallbackReply || 'Seni duydum, bunu biraz daha açar mısın?',
    };
  }

  const rawIntent = parsed.intent;
  const intent: 'chat' | 'dispatch_project_task' | 'clarify' =
    rawIntent === 'dispatch_project_task' || rawIntent === 'clarify' || rawIntent === 'chat'
      ? rawIntent
      : 'chat';

  const rawReply = typeof parsed.reply === 'string' ? cleanSpokenReply(parsed.reply) : '';

  if (intent !== 'dispatch_project_task') {
    return {
      intent,
      reply:
        rawReply ||
        (intent === 'clarify'
          ? 'Hangi projede işlem yapmamı istediğini söyler misin?'
          : 'Tamamdır, nasıl yardımcı olabilirim?'),
    };
  }

  // Hedef projeyi gerçek proje listesinde doğrula (önce kesin ID, sonra ad, sonra kullanıcı metni)
  const rawProjectId = typeof parsed.projectId === 'string' ? parsed.projectId.trim() : '';
  const rawProjectName = typeof parsed.projectName === 'string' ? parsed.projectName.trim() : '';

  let matchedProject: HydrogenProjectRef | undefined = projects.find((p) => p.id === rawProjectId);
  if (!matchedProject && rawProjectName) {
    matchedProject = matchProjectByName(rawProjectName, projects) ?? undefined;
  }
  if (!matchedProject && rawProjectId) {
    matchedProject = matchProjectByName(rawProjectId, projects) ?? undefined;
  }
  if (!matchedProject) {
    matchedProject = matchProjectByName(userText, projects) ?? undefined;
  }

  if (!matchedProject) {
    return {
      intent: 'clarify',
      reply:
        rawReply ||
        'Bu işi hangi projede başlatmamı istediğini tam çıkaramadım, proje adını söyleyebilir misin?',
    };
  }

  const agentPrompt =
    typeof parsed.agentPrompt === 'string' && parsed.agentPrompt.trim()
      ? parsed.agentPrompt.trim()
      : userText.trim();

  const taskTitle =
    typeof parsed.taskTitle === 'string' && parsed.taskTitle.trim()
      ? parsed.taskTitle.trim().slice(0, 120)
      : deriveShortTaskTitle(agentPrompt);

  return {
    intent: 'dispatch_project_task',
    reply: rawReply || `Tamam, ${matchedProject.name} projesinde bu işi hemen başlattım.`,
    projectId: matchedProject.id,
    projectName: matchedProject.name,
    taskTitle,
    agentPrompt,
  };
}

export class HydrogenRouter {
  constructor(private readonly runner: HydrogenRunner) {}

  async route(input: {
    userText: string;
    history: readonly Pick<HeySovraMessage, 'role' | 'text'>[];
    projects: readonly HydrogenProjectRef[];
    modelId?: string;
    timeoutMs?: number;
  }): Promise<HydrogenRouteDecision> {
    const prompt = buildRouterPrompt({
      userText: input.userText,
      history: input.history,
      projects: input.projects,
    });
    const raw = await this.runner.ask(prompt, {
      modelId: input.modelId,
      timeoutMs: input.timeoutMs,
    });
    return parseHydrogenRouterResponse(raw, input.userText, input.projects);
  }

  dispose(): void {
    this.runner.dispose();
  }
}
