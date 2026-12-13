import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpServer as AcpMcpServer } from '@agentclientprotocol/sdk';
import type { McpServerRegistration } from '#primitives/mcp/api';
import { SUBAGENT_ROUTING_SOURCE } from '#runtimes/acp/api/subagent-routing';

export const BUILTIN_SUBAGENTS_MCP_NAME = 'orkestra-subagents';
export const BUILTIN_SUBAGENTS_BRIDGE_FILENAME = 'orkestra-subagents-mcp.mjs';

export interface ResolveBuiltinSubagentsBridgeOptions {
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  /**
   * Alt ajanları başlatan (ebeveyn) konuşmanın sağlayıcısı. Limit farkındalıklı yönlendirme
   * "ebeveynin kıt modelini başlatma" kuralında kullanır; ayar kapalıyken etkisizdir.
   */
  parentProvider?: string;
  parentConfigurationPath?: string;
}

export const SUBAGENTS_MCP_BRIDGE_SOURCE = String.raw`import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const STATE_DIR =
  process.env.ORKESTRA_SUBAGENTS_DIR || join(homedir(), '.local', 'state', 'orkestra', 'subagents');

// Colab: Sovra'da Colab işlem gücü açıkken alt ajanlar da ağır komutları bu makinede değil
// Colab'da çalıştırmalı. Durum dosyaları masaüstünün yazdığı dosyalardır.
const COLAB_STATE_FILE =
  process.env.SOVRA_COLAB_STATE_FILE ||
  join(homedir(), '.local', 'share', 'sovra-colab-qwen4', 'runtime-state.json');
const COLAB_WORK_STATE_FILE =
  process.env.SOVRA_COLAB_WORK_STATE_FILE || join(dirname(COLAB_STATE_FILE), 'work-slot.json');

function readJsonFile(path) {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function normalizeColabOffloadMode(status) {
  if (status && typeof status.offloadMode === 'string') {
    const normalized = status.offloadMode.trim().toLowerCase();
    if (normalized === 'hybrid' || normalized === 'colab_all' || normalized === 'off') {
      return normalized;
    }
  }
  return status && status.autoOffloadEnabled === false ? 'off' : 'hybrid';
}

function readColabOffloadMode() {
  const raw = readJsonFile(COLAB_STATE_FILE);
  const status = raw && raw.status && typeof raw.status === 'object' ? raw.status : null;
  const mode = normalizeColabOffloadMode(status);
  if (status && mode === 'off') return null;
  if (status) {
    const phase = String(status.phase || '').toLowerCase();
    const inactive = phase === 'stopped' || phase === 'stopping' || phase === 'error';
    if (!inactive && (status.activeSession === true || phase === 'running' || phase === 'compute_only')) {
      return mode;
    }
  }
  const work = readJsonFile(COLAB_WORK_STATE_FILE);
  if (!work || typeof work !== 'object') return null;
  const slots = Array.isArray(work.slots) ? work.slots : [work];
  return slots.some((slot) => Boolean(slot) && slot.active === true) ? mode : null;
}

// Ebeveyn sohbetin orkestra-colab sunucusu; masaüstü verirse alt ajana da bağlanır.
function readChildColabServer() {
  const raw = process.env.ORKESTRA_SUBAGENTS_COLAB_MCP;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.type === 'http' && typeof parsed.url === 'string' && parsed.url) {
      const headers = {};
      if (parsed.headers && typeof parsed.headers === 'object') {
        for (const [key, value] of Object.entries(parsed.headers)) {
          if (typeof key === 'string' && key.trim() && typeof value === 'string') headers[key] = value;
        }
      }
      return { type: 'http', url: parsed.url, headers };
    }
    if (typeof parsed.command !== 'string' || !parsed.command) return null;
    const env = {};
    if (parsed.env && typeof parsed.env === 'object') {
      for (const [key, value] of Object.entries(parsed.env)) {
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === 'string') env[key] = value;
      }
    }
    return {
      type: 'stdio',
      command: parsed.command,
      args: Array.isArray(parsed.args) ? parsed.args.filter((arg) => typeof arg === 'string') : [],
      env,
    };
  } catch {
    return null;
  }
}

function colabChildPreamble(hasTools, mode = 'hybrid') {
  if (mode === 'colab_all') {
    return [
      '[Sovra] Google Colab compute is ACTIVE (mode: colab_all). Run EVERY shell command on Colab — tests, type checks, linters, formatters, builds, package installs, scripts, dev servers, benchmarks, codebase searches (grep/rg/find), and media or ML jobs. Never run a shell command locally just because it is small.',
      hasTools
        ? 'Use the orkestra-colab MCP tools: colab_project_run (pass your working directory as local_dir), colab_exec / colab_job_start for other work, colab_upload / colab_download for files. Fire independent commands in parallel in the same turn instead of queuing them sequentially, and use background: true (or colab_job_start) for commands over ~90s.'
        : 'You do not have the Colab tools in this run: do not run shell commands yourself; finish the rest of the task and list in your final answer exactly which commands still need to run (the parent agent runs them on Colab).',
      'Only reading/editing files with file tools and tiny git status/diff/log commands may stay local.',
    ].join(' ');
  }
  return [
    '[Sovra] Google Colab compute is ACTIVE (mode: hybrid). Run quick file reads/edits, codebase/file searches (rg, grep, fd, find), and tiny git commands (status, diff, log, show) locally (fast, near-zero load).',
    'For authorized SSH projects such as Huawei, send all portable computation including single-thread tasks through unpinned colab_project_run. Keep edits and system changes on the source. On local projects keep short and single-threaded work on this computer. Use colab_route or unpinned colab_project_run for parallel builds, tests and renders. If executed=false and target=local use the normal project shell once. If target=wait do other work. G4 then v6e CPUs are preferred for parallel builds. Pin a compatible NVIDIA workspace for CUDA. Never restart live work.',
    hasTools
      ? 'Use the orkestra-colab MCP tools: colab_project_run with local_dir, colab_exec / colab_job_start for remote commands and colab_upload / colab_download for files. Run independent tasks in parallel and use background: true for commands over ~90s.'
      : 'You do not have the Colab tools in this run: do not run heavy commands yourself; finish the rest of the task and list in your final answer exactly which commands still need to run (the parent agent runs them on Colab).',
  ].join(' ');
}

function tomlInlineTable(values) {
  return '{' + Object.entries(values).map(([key, value]) => key + ' = ' + JSON.stringify(value)).join(', ') + '}';
}

// Limit farkındalıklı yönlendirme: masaüstü ayar açıkken bu dosyayı yazar, kapalıyken siler.
// Dosya yoksa ya da geçersizse köprü bugünkü davranışı aynen sürdürür.
const ROUTING_FILE =
  process.env.ORKESTRA_SUBAGENTS_ROUTING_FILE || join(dirname(STATE_DIR), 'subagent-routing.json');
const COOLDOWNS_FILE =
  process.env.ORKESTRA_SUBAGENTS_COOLDOWNS_FILE || join(dirname(ROUTING_FILE), 'subagent-cooldowns.json');
const COOLDOWN_MS = 15 * 60 * 1000;

function readRoutingSnapshot() {
  try {
    if (!existsSync(ROUTING_FILE)) return null;
    const snapshot = JSON.parse(readFileSync(ROUTING_FILE, 'utf8'));
    if (!snapshot || snapshot.version !== 1 || snapshot.enabled !== true) return null;
    if (!snapshot.policy || !Array.isArray(snapshot.policy.tiers)) return null;
    return snapshot;
  } catch {
    return null;
  }
}

function readCooldowns(now) {
  try {
    if (!existsSync(COOLDOWNS_FILE)) return {};
    const parsed = JSON.parse(readFileSync(COOLDOWNS_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return {};
    const active = {};
    for (const [provider, entry] of Object.entries(parsed)) {
      if (entry && typeof entry.until === 'number' && entry.until > now) {
        active[provider] = entry;
      }
    }
    return active;
  } catch {
    return {};
  }
}

function tripCooldown(provider, reason) {
  if (!provider) return;
  try {
    const now = Date.now();
    const active = readCooldowns(now);
    active[provider] = { until: now + COOLDOWN_MS, reason: truncate(String(reason || 'rate-limit'), 180) };
    mkdirSync(dirname(COOLDOWNS_FILE), { recursive: true, mode: 0o700 });
    const temp = COOLDOWNS_FILE + '.' + randomUUID() + '.tmp';
    writeFileSync(temp, JSON.stringify(active), { mode: 0o600 });
    renameSync(temp, COOLDOWNS_FILE);
  } catch {
    /* ignore */
  }
}

function isQuotaOrAuthFailure(text) {
  if (!text) return false;
  return /\b429\b|rate[\s_-]*limit|too\s+many\s+requests|quota|usage\s+limit|hit\s+your\s+limit|resource[\s_-]*exhausted|insufficient_quota|credit\s+balance|oauth\s+session\s+expired|failed\s+to\s+authenticate|not\s+logged\s+in|capacity\s+exhausted|overloaded_error/i.test(
    String(text)
  );
}
${SUBAGENT_ROUTING_SOURCE}

const CLAUDE_MODELS = [
  { slug: 'claude-fable-5-2', name: 'Claude Fable 5.2', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { slug: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { slug: 'claude-opus-5-6', name: 'Claude Opus 5.6', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { slug: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { slug: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', efforts: ['low', 'medium', 'high'] },
  { slug: 'claude-fable-5-1', name: 'Claude Fable 5.1', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { slug: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', efforts: ['low', 'medium', 'high'] },
  { slug: 'claude-opus-5', name: 'Claude Opus 5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { slug: 'claude-sonnet-5', name: 'Claude Sonnet 5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { slug: 'claude-fable-5', name: 'Claude Fable 5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { slug: 'claude-opus-4-8', name: 'Claude Opus 4.8', efforts: ['low', 'medium', 'high', 'max'] },
  { slug: 'claude-opus-4-7', name: 'Claude Opus 4.7', efforts: ['low', 'medium', 'high', 'max'] },
  { slug: 'claude-opus-4-6', name: 'Claude Opus 4.6', efforts: ['low', 'medium', 'high', 'max'] },
  { slug: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', efforts: ['low', 'medium', 'high'] },
  { slug: 'claude-mythos-5-2', name: 'Claude Mythos 5.2', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { slug: 'claude-mythos-5-1', name: 'Claude Mythos 5.1', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
];

const FALLBACK_AGY_MODELS = [
  { slug: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
  { slug: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
  { slug: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
  { slug: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
  { slug: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
  { slug: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
  { slug: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
  { slug: 'gemini-4-argon-high', name: 'Gemini 4 Argon (High)' },
  { slug: 'gemini-4-argon-medium', name: 'Gemini 4 Argon (Medium)' },
  { slug: 'gemini-4-argon-low', name: 'Gemini 4 Argon (Low)' },
  { slug: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
  { slug: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
  { slug: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
  { slug: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
  { slug: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
  { slug: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
  { slug: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
  { slug: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High)' },
  { slug: 'gemini-3.8-flash-medium', name: 'Gemini 3.8 Flash (Medium)' },
  { slug: 'gemini-3.8-flash-low', name: 'Gemini 3.8 Flash (Low)' },
  { slug: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
  { slug: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
  { slug: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
  { slug: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)' },
  { slug: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)' },
  { slug: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)' },
  { slug: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
];

const FALLBACK_CODEX_MODELS = [
  { slug: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] },
  { slug: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-6-astra', name: 'GPT-6 Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-6-sol', name: 'GPT-6 Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-6-luna', name: 'GPT-6 Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { slug: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
];

const FALLBACK_KIMI_MODELS = [
  { slug: 'kimi-code/k3.1-pro', name: 'Kimi K3.1 Pro', efforts: ['low', 'high', 'max'] },
  { slug: 'kimi-code/k3.1-pro-highspeed', name: 'Kimi K3.1 Pro Highspeed', efforts: ['low', 'high', 'max'] },
  { slug: 'kimi-code/k3', name: 'Kimi K3', efforts: ['low', 'high', 'max'] },
  { slug: 'kimi-code/k3-256k', name: 'Kimi K3 (256k)', efforts: ['low', 'high', 'max'] },
  { slug: 'kimi-code/kimi-for-coding', name: 'Kimi K2.8 Preview', efforts: ['low', 'high', 'max'] },
  { slug: 'kimi-code/kimi-for-coding-highspeed', name: 'Kimi K2.7 Code Highspeed', efforts: ['low', 'high'] },
];

const GROK_MODELS = [
  { slug: 'grok-4.7', name: 'Grok 4.7' },
  { slug: 'grok-4.7-build-fast', name: 'Grok 4.7 Fast' },
  { slug: 'grok-4.6', name: 'Grok 4.6' },
  { slug: 'grok-4.5', name: 'Grok 4.5' },
];

const GEMINI_MODELS = [
  { slug: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
  { slug: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash' },
  { slug: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro Preview' },
  { slug: 'gemini-3-pro-preview', name: 'Gemini 3 Pro Preview' },
  { slug: 'gemini-3-flash-preview', name: 'Gemini 3 Flash Preview' },
  { slug: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
  { slug: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
  { slug: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash Lite' },
];

const ALL_PROVIDERS = ['antigravity', 'codex', 'claude', 'kimi', 'grok', 'gemini'];

const TOOLS = [
  {
    name: 'list_subagent_models',
    description:
      'Sistemde kurulu tüm yapay zeka sağlayıcılarını (antigravity, codex, claude, kimi, grok, gemini) ve kullanılabilir model + efor listesini döner.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: {
          type: 'string',
          enum: ALL_PROVIDERS,
          description: 'İsteğe bağlı: yalnızca tek bir sağlayıcının modellerini listeler.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'run_subagent',
    description:
      'İstenen herhangi bir yapay zeka sağlayıcısı (antigravity, codex, claude, kimi, grok, gemini), gerçek bir alt ajan çalıştırır ve sonucunu döndürür. Varsayılan olarak ana konuşmanın sağlayıcısı, modeli ve high ile sınırlı eforu kullanılır. Kullanıcı belirli bir model, efor veya harici yapay zeka (Codex, Claude, Kimi, Grok, Gemini) istediğinde yerleşik invoke_subagent yerine MUTLAKA bu aracı kullan. Birden fazla alt ajan istendiğinde paralel çağırabilirsin.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: {
          type: 'string',
          enum: ALL_PROVIDERS,
          description:
            'Alt ajanı çalıştıracak sağlayıcı (antigravity, codex, claude, kimi, grok, gemini). Belirtilmezse ana konuşmanın sağlayıcısı kullanılır; model açıkça verilirse sağlayıcı modelden çıkarılabilir.',
        },
        model: {
          type: 'string',
          description:
            'Model slug veya doğal adı (örn. "gpt-6.3-astra", "gpt-6.2-sol", "claude-opus-5-5", "claude-sonnet-5-5", "gemini-4-neon-high", "kimi-code/k3.1-pro", "grok-4.7").',
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
          description: 'Ana konuşmanın düşünme eforu devralınır; efor bilinmiyorsa bu seçenek kullanılır.',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'self'],
          description:
            'auto (varsayılan, kullanıcı alt ajan istediğinde): görev zorluğu ve limitlere göre tüm yapay zekalardan en uygun son-nesil modeli seçer. self (otonom öz-alt ajan): yalnızca ana oturumun kendi sağlayıcısını, aktif modelini ve aktif eforunu (xhigh/max/ultra dahil kırpmadan) kullanır.',
        },
        role: {
          type: 'string',
          description: 'Alt ajanın sağ panelde görünecek kısa rol/başlık adı (örn. "Hydrogen Analizci", "Kimi K3").',
        },
        prompt: {
          type: 'string',
          description: 'Alt ajana verilecek görev/prompt metni.',
        },
        cwd: {
          type: 'string',
          description: 'Çalışma dizini (belirtilmezse mevcut çalışma dizini kullanılır).',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
];

function ensureStateDir() {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
}

function writeRunState(runId, state) {
  try {
    ensureStateDir();
    const target = join(STATE_DIR, runId + '.json');
    const temp = target + '.' + randomUUID() + '.tmp';
    writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
    renameSync(temp, target);
  } catch {
    /* ignore */
  }
}

function truncate(text, max = 360) {
  if (typeof text !== 'string') return '';
  const cleaned = text.trim();
  return cleaned.length <= max ? cleaned : cleaned.slice(0, max - 1) + '…';
}

function resolveBinary(names) {
  const pathDirs = [
    join(homedir(), '.local', 'bin'),
    join(homedir(), '.kimi-code', 'bin'),
    join(homedir(), '.grok', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...(process.env.PATH || '').split(':'),
  ].filter(Boolean);
  for (const name of names) {
    if (name.includes('/') && existsSync(name)) return name;
    for (const dir of pathDirs) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function fetchAgyModels() {
  return new Promise((resolve) => {
    const bin = resolveBinary([process.env.ORKESTRA_AGY_EXECUTABLE || 'agy', 'agy']);
    if (!bin) return resolve(FALLBACK_AGY_MODELS);
    execFile(bin, ['models'], { timeout: 10000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) return resolve(FALLBACK_AGY_MODELS);
      const list = stdout
        .split('\n')
        .map((l) => l.trim().split(/\t+/))
        .filter((p) => p.length >= 2 && /^[a-z0-9][a-z0-9._-]+$/.test(p[0]))
        .map(([slug, name]) => ({ slug, name }));
      resolve(list.length ? list : FALLBACK_AGY_MODELS);
    });
  });
}

function fetchCodexModels() {
  try {
    const cachePath = join(homedir(), '.codex', 'models_cache.json');
    if (!existsSync(cachePath)) return FALLBACK_CODEX_MODELS;
    const raw = JSON.parse(readFileSync(cachePath, 'utf8'));
    const models = Array.isArray(raw) ? raw : raw?.models || [];
    const visible = models
      .filter((m) => m && typeof m.slug === 'string' && m.visibility === 'list')
      .map((m) => ({
        slug: m.slug,
        name: m.display_name || m.slug,
        efforts: Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels.map((r) => r.effort).filter(Boolean)
          : ['low', 'medium', 'high', 'xhigh', 'max'],
      }));
    return visible.length ? visible : FALLBACK_CODEX_MODELS;
  } catch {
    return FALLBACK_CODEX_MODELS;
  }
}

function fetchKimiModels() {
  try {
    const cfgPath = join(homedir(), '.kimi-code', 'config.toml');
    if (!existsSync(cfgPath)) return FALLBACK_KIMI_MODELS;
    const text = readFileSync(cfgPath, 'utf8');
    const results = [];
    const sections = text.split(/^\[models\."([^"]+)"\]/gm);
    for (let i = 1; i < sections.length; i += 2) {
      const slug = sections[i];
      const body = sections[i + 1] || '';
      const dnMatch = /display_name\s*=\s*"([^"]+)"/.exec(body);
      const effMatch = /support_efforts\s*=\s*\[([^\]]*)\]/.exec(body);
      const efforts = effMatch
        ? effMatch[1]
            .split(',')
            .map((s) => s.replace(/["'\s]/g, ''))
            .filter(Boolean)
        : undefined;
      results.push({
        slug,
        name: dnMatch ? 'Kimi ' + dnMatch[1] : slug,
        ...(efforts?.length ? { efforts } : {}),
      });
    }
    return results.length ? results : FALLBACK_KIMI_MODELS;
  } catch {
    return FALLBACK_KIMI_MODELS;
  }
}

function normalizeEffort(effort) {
  if (!effort || typeof effort !== 'string') return undefined;
  const e = effort.trim().toLowerCase();
  if (['low', 'düşük', 'dusuk'].includes(e)) return 'low';
  if (['medium', 'orta', 'med'].includes(e)) return 'medium';
  if (['high', 'yüksek', 'yuksek'].includes(e)) return 'high';
  if (['xhigh', 'x-high', 'extra-high', 'extra high', 'çok yüksek', 'cok yuksek'].includes(e)) return 'xhigh';
  if (['max', 'maximum', 'maks', 'highest', 'en yüksek'].includes(e)) return 'max';
  if (e === 'ultra') return 'ultra';
  if (['persistent', 'sürekli', 'surekli', 'kalıcı', 'kalici'].includes(e)) return 'persistent';
  return undefined;
}

function capEffort(value) {
  const effort = normalizeEffort(value);
  return effort === 'max' || effort === 'xhigh' || effort === 'ultra' || effort === 'persistent'
    ? 'high'
    : effort;
}

function readParentConfiguration() {
  const provider = process.env.ORKESTRA_SUBAGENTS_PARENT_PROVIDER;
  const filename = process.env.ORKESTRA_SUBAGENTS_PARENT_CONFIG;
  const fallback = { provider, model: process.env.ORKESTRA_SUBAGENTS_PARENT_MODEL };
  if (!filename) return fallback;
  try {
    return { ...JSON.parse(readFileSync(filename, 'utf8')), provider };
  } catch {
    return fallback;
  }
}

function inheritSubagentConfiguration(args, parent, preserveFullEffort = true) {
  const pickEffort = preserveFullEffort ? normalizeEffort : capEffort;
  const selfOnly = args.mode === 'self';
  const model = selfOnly
    ? parent.model || (typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined)
    : typeof args.model === 'string' && args.model.trim()
      ? args.model.trim()
      : undefined;
  const provider = selfOnly
    ? parent.provider || (ALL_PROVIDERS.includes(args.provider) ? args.provider : inferProvider(undefined, model))
    : ALL_PROVIDERS.includes(args.provider)
      ? args.provider
      : model
        ? inferProvider(undefined, model)
        : parent.provider;
  const selected = model || (provider === parent.provider ? parent.model : undefined);
  const effort =
    pickEffort(parent.effort) ||
    (parent.provider === 'antigravity' ? pickEffort(extractEffortFromSlug(parent.model || '')) : undefined) ||
    pickEffort(args.effort) ||
    (provider === 'antigravity' ? pickEffort(extractEffortFromSlug(selected || '')) : undefined);
  return {
    ...args,
    provider,
    model:
      provider === 'antigravity' && !preserveFullEffort
        ? selected?.replace(/-(xhigh|max|ultra|persistent)$/i, '-high')
        : selected,
    effort,
  };
}

function inferProvider(providerArg, modelArg) {
  if (ALL_PROVIDERS.includes(providerArg)) {
    return providerArg;
  }
  const m = (modelArg || '').toLowerCase();
  if (/(kimi|k3|k2\.8|k2\.7)/.test(m)) return 'kimi';
  if (/(grok)/.test(m)) return 'grok';
  if (/(codex|gpt[\s-]|astra|terra|luna|\bsol\b|^o[1-9])/.test(m)) return 'codex';
  if (/(claude|opus|sonnet|haiku|fable|mythos)/.test(m)) {
    // If model explicitly has Antigravity effort suffix (-low/-medium/-high), route to Antigravity
    if (/-(low|medium|high|thinking)$/.test(m)) return 'antigravity';
    return resolveBinary(['claude']) ? 'claude' : 'antigravity';
  }
  if (/gemini-2\./.test(m) && resolveBinary(['gemini'])) return 'gemini';
  return 'antigravity';
}

function resolveModelSlug(provider, modelArg, effort, catalog) {
  const raw = (modelArg || '').trim().toLowerCase();
  if (!raw) {
    return (
      catalog[0]?.slug ||
      (provider === 'codex'
        ? 'gpt-6.2-sol'
        : provider === 'kimi'
          ? 'kimi-code/k3.1-pro'
          : provider === 'claude'
            ? 'claude-sonnet-5-5'
            : provider === 'grok'
              ? 'grok-4.7'
              : 'gemini-4-neon-high')
    );
  }
  const exact = catalog.find((m) => m.slug.toLowerCase() === raw);
  if (exact) {
    if (provider === 'antigravity' && effort) {
      const base = exact.slug.replace(/-(low|medium|high|xhigh)$/i, '');
      const variant = catalog.find((m) => m.slug.toLowerCase() === base + '-' + effort);
      if (variant) return variant.slug;
    }
    return exact.slug;
  }
  const normalized = raw
    .replace(/hidrojen/g, 'hydrogen')
    .replace(/karbon/g, 'carbon')
    .replace(/yüksek|yuksek/g, 'high')
    .replace(/orta/g, 'medium')
    .replace(/düşük|dusuk/g, 'low');
  const tokens = normalized.split(/[\s_/,-]+/).filter(Boolean);
  let best = null;
  let bestScore = 0;
  for (const item of catalog) {
    const hay = (item.slug + ' ' + (item.name || '')).toLowerCase();
    let score = 0;
    for (const tok of tokens) {
      if (hay.includes(tok)) score += tok.length >= 4 ? 3 : 2;
    }
    if (effort && hay.includes(effort)) score += 2;
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  if (best && bestScore >= 2) return best.slug;
  return modelArg.trim();
}

function formatModelLabel(slug) {
  if (!slug) return '';
  const stripped = slug
    .replace(/^kimi-code\//i, '')
    .replace(/-(low|medium|high|xhigh|max|ultra|persistent)$/i, '');
  if (/^k3$/i.test(stripped)) return 'Kimi K3';
  if (/^kimi-for-coding$/i.test(stripped)) return 'Kimi K2.8 Preview';
  if (/^kimi-for-coding-highspeed$/i.test(stripped)) return 'Kimi K2.7 Highspeed';
  return stripped
    .split('-')
    .map((part) => {
      if (/^gpt$/i.test(part)) return 'GPT';
      if (/^\d+(\.\d+)?$/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

function extractEffortFromSlug(slug) {
  const match = /-(low|medium|high|xhigh|max|ultra|persistent)$/i.exec(slug || '');
  return match ? match[1].toLowerCase() : undefined;
}

function providerTitle(provider) {
  const map = {
    antigravity: 'Antigravity',
    codex: 'Codex',
    claude: 'Claude',
    kimi: 'Kimi',
    grok: 'Grok',
    gemini: 'Gemini',
  };
  return map[provider] || provider;
}

function installedProviders() {
  return {
    antigravity: Boolean(resolveBinary([process.env.ORKESTRA_AGY_EXECUTABLE || 'agy', 'agy'])),
    codex: Boolean(resolveBinary(['codex'])),
    claude: Boolean(resolveBinary(['claude'])),
    kimi: Boolean(resolveBinary(['kimi'])),
    grok: Boolean(resolveBinary(['grok'])),
    gemini: Boolean(resolveBinary(['gemini'])),
  };
}

async function fetchAllCatalogSlugs() {
  const agy = await fetchAgyModels();
  return {
    antigravity: agy.map((m) => m.slug),
    codex: fetchCodexModels().map((m) => m.slug),
    claude: CLAUDE_MODELS.map((m) => m.slug),
    kimi: fetchKimiModels().map((m) => m.slug),
    grok: GROK_MODELS.map((m) => m.slug),
    gemini: GEMINI_MODELS.map((m) => m.slug),
  };
}

/** Ayar açıksa isteği politika + görev zorluğu + canlı katalog + kalan kapasiteye göre yönlendirir; kapalıysa null döner. */
function routeSubagentRequest(args, snapshot, parent, catalogs, cooldowns) {
  if (!snapshot) return null;
  const explicitModel = typeof args.model === 'string' && args.model.trim().length > 0;
  const requestedProvider =
    explicitModel || ALL_PROVIDERS.includes(args.provider)
      ? inferProvider(args.provider, args.model)
      : undefined;
  const decision = decideSubagentRoute({
    request: {
      provider: requestedProvider,
      model: explicitModel ? args.model.trim() : undefined,
      effort: normalizeEffort(args.effort),
      tier: typeof args.tier === 'string' && args.tier.trim() ? args.tier.trim() : undefined,
      explicitModel,
      prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
      role: typeof args.role === 'string' ? args.role : undefined,
    },
    parent: {
      provider: parent.provider,
      model: parent.model,
    },
    policy: snapshot.policy,
    headroom: snapshot.headroom || {},
    now: Date.now(),
    installed: installedProviders(),
    catalogs: catalogs || undefined,
    cooldowns: cooldowns || undefined,
  });
  const routedArgs =
    decision.action === 'reroute' || decision.action === 'pick'
      ? Object.assign({}, args, {
          provider: decision.provider,
          model: decision.model,
          effort: decision.effort || args.effort,
        })
      : args;
  return {
    args: routedArgs,
    routing: {
      action: decision.action,
      requested: decision.requested,
      routedTo: { provider: decision.provider, model: decision.model },
      tier: decision.tier,
      classifiedTier: decision.classifiedTier || null,
      classificationReason: decision.classificationReason || null,
      note: decision.note,
      headroom: decision.headroom,
      fallbacks: decision.fallbacks || [],
    },
  };
}

function toolsWithRouting(snapshot) {
  if (!snapshot) return TOOLS;
  const tierIds = (snapshot.policy.tiers || []).filter((tier) => tier && tier.enabled).map((tier) => tier.id);
  const threshold = typeof snapshot.policy.thresholdPercent === 'number' ? snapshot.policy.thresholdPercent : 3;
  return TOOLS.map((tool) => {
    if (tool.name !== 'run_subagent' || tierIds.length === 0) return tool;
    return Object.assign({}, tool, {
      description:
        'Akıllı çapraz-sağlayıcı alt ajan çalıştırıcı (otomatik yönlendirme AÇIK). Kullanıcı belirli bir model belirtmeden alt ajan istediğinde provider ve model alanlarını BOŞ bırak (mode="auto"): sistem görevin zorluğuna göre tüm kurulu sağlayıcıların en güncel modellerinden (standart işlerde en üstün bir altı, zor/mimari işlerde en üst model) ve canlı limitlerden (<%' +
        threshold +
        ' kalan veya tükenmiş sağlayıcıları dışlayarak) en iyisini otomatik seçer; limit hatasında sıradaki sağlıklı sağlayıcıya geçer. Kullanıcı istemeden işi hızlandırmak için kendi kendine (otonom) alt ajan açıyorsan mode="self" kullan: yalnızca kendi aktif sağlayıcın, modelin ve tam eforunla çalışır.',
      inputSchema: Object.assign({}, tool.inputSchema, {
        properties: Object.assign({}, tool.inputSchema.properties, {
          tier: {
            type: 'string',
            enum: tierIds,
            description:
              'İsteğe bağlı katman seçimi (boş bırakılırsa görev karmaşıklığına göre otomatik belirlenir: context=hızlı keşif, execution=en üstün bir altı, judgment=en üst model).',
          },
        }),
      }),
    });
  });
}

async function executeSubagent(args, routing, preserveFullEffort) {
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  if (!prompt) throw new Error('prompt alanı zorunludur.');
  const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : process.cwd();
  const provider = inferProvider(args.provider, args.model);
  const effort = normalizeEffort(args.effort);

  const catalog =
    provider === 'antigravity'
      ? await fetchAgyModels()
      : provider === 'codex'
        ? fetchCodexModels()
        : provider === 'kimi'
          ? fetchKimiModels()
          : provider === 'grok'
            ? GROK_MODELS
            : provider === 'gemini'
              ? GEMINI_MODELS
              : CLAUDE_MODELS;

  const resolvedModelSlug = resolveModelSlug(provider, args.model, effort, catalog);
  const modelSlug = provider === 'antigravity' && !preserveFullEffort
    ? resolvedModelSlug.replace(/-(xhigh|max|ultra)$/i, '-high')
    : resolvedModelSlug;
  const effectiveEffort = !preserveFullEffort && (provider === 'kimi' || provider === 'gemini')
    ? undefined
    : effort || (preserveFullEffort ? extractEffortFromSlug(modelSlug) : capEffort(extractEffortFromSlug(modelSlug)));
  const modelLabel = formatModelLabel(modelSlug);
  const role =
    (typeof args.role === 'string' && args.role.trim()) ||
    providerTitle(provider) + ' Alt Ajan';

  const runId = randomUUID();
  const startedAt = Date.now();
  const activities = [];
  if (routing && routing.note) {
    // Yönlendirme kararı alt ajanlar panelinde ilk etkinlik olarak görünür.
    activities.push({
      id: 'route-0',
      kind: 'status',
      title:
        routing.action === 'reroute'
          ? 'Rerouted to ' + routing.routedTo.provider + '/' + routing.routedTo.model
          : routing.action === 'pick'
            ? 'Picked ' + routing.routedTo.provider + '/' + routing.routedTo.model
            : routing.action === 'self'
              ? 'Self-delegated (' + routing.routedTo.provider + '/' + routing.routedTo.model + ')'
              : 'Kept requested model',
      detail: truncate(routing.note, 320),
      status: 'done',
      timestamp: startedAt,
    });
  }
  const state = {
    runId,
    provider,
    modelSlug,
    model: modelLabel,
    effort: effectiveEffort,
    role,
    prompt,
    cwd,
    status: 'in_progress',
    startedAt,
    updatedAt: startedAt,
    summary: undefined,
    activities,
  };
  if (routing) state.routing = routing;

  const isCancelledOnDisk = () => {
    try {
      const target = join(STATE_DIR, runId + '.json');
      if (!existsSync(target)) return false;
      const disk = JSON.parse(readFileSync(target, 'utf8'));
      return Boolean(disk && disk.cancelled === true);
    } catch {
      return false;
    }
  };

  const pushActivity = (entry) => {
    if (state.cancelled || isCancelledOnDisk()) {
      state.cancelled = true;
      state.status = 'failed';
      return;
    }
    activities.push({ ...entry, timestamp: Date.now() });
    if (activities.length > 40) activities.splice(0, activities.length - 40);
    state.updatedAt = Date.now();
    writeRunState(runId, state);
  };

  writeRunState(runId, state);

  // Colab açıksa alt ajana da söylenir; Claude ve Codex'e ebeveynin Colab araçları bağlanır.
  const colabMode = readColabOffloadMode();
  const colabServer = colabMode ? readChildColabServer() : null;
  const isClaudeChild = !['antigravity', 'codex', 'kimi', 'grok', 'gemini'].includes(provider);
  const colabTools = Boolean(colabServer) && (provider === 'codex' || isClaudeChild);
  const childPrompt = colabMode ? colabChildPreamble(colabTools, colabMode) + '\n\n' + prompt : prompt;
  let mcpConfigDir = null;

  let cmd;
  let cliArgs;
  let stdinPayload = null;

  if (provider === 'antigravity') {
    cmd = resolveBinary([process.env.ORKESTRA_AGY_EXECUTABLE || 'agy', 'agy']);
    if (!cmd) throw new Error('agy CLI bulunamadı.');
    cliArgs = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--model',
      modelSlug,
      '--dangerously-skip-permissions',
    ];
    if (effectiveEffort) {
      const agyEffort =
        effectiveEffort === 'ultra' || effectiveEffort === 'persistent' ? 'max' : effectiveEffort;
      if (['low', 'medium', 'high', 'xhigh', 'max'].includes(agyEffort)) {
        cliArgs.push('--effort', agyEffort);
      }
    }
    stdinPayload = JSON.stringify({ event: 'user', message: { content: childPrompt } }) + '\n';
  } else if (provider === 'codex') {
    cmd = resolveBinary(['codex']);
    if (!cmd) throw new Error('codex CLI bulunamadı.');
    cliArgs = [
      'exec',
      '--json',
      '-m',
      modelSlug,
      '--dangerously-bypass-approvals-and-sandbox',
      '--skip-git-repo-check',
    ];
    if (effectiveEffort) {
      cliArgs.push('-c', 'model_reasoning_effort="' + effectiveEffort + '"');
    }
    if (colabTools && colabServer) {
      const key = 'mcp_servers.orkestra-colab.';
      if (colabServer.type === 'http') {
        cliArgs.push('-c', key + 'url=' + JSON.stringify(colabServer.url));
        if (colabServer.headers && Object.keys(colabServer.headers).length > 0) {
          cliArgs.push('-c', key + 'http_headers=' + tomlInlineTable(colabServer.headers));
        }
      } else {
        cliArgs.push(
          '-c', key + 'command=' + JSON.stringify(colabServer.command),
          '-c', key + 'args=' + JSON.stringify(colabServer.args),
          '-c', key + 'env=' + tomlInlineTable(colabServer.env)
        );
      }
    }
    cliArgs.push('-');
    stdinPayload = childPrompt;
  } else if (provider === 'kimi') {
    cmd = resolveBinary(['kimi']);
    if (!cmd) throw new Error('kimi CLI bulunamadı.');
    cliArgs = ['-p', childPrompt, '-m', modelSlug, '--output-format', 'stream-json'];
  } else if (provider === 'grok') {
    cmd = resolveBinary(['grok']);
    if (!cmd) throw new Error('grok CLI bulunamadı.');
    cliArgs = [
      '-p', childPrompt, '-m', modelSlug, '--output-format',
      preserveFullEffort ? 'stream-json' : 'streaming-json', '--always-approve',
    ];
    if (effectiveEffort && !preserveFullEffort) cliArgs.push('--reasoning-effort', effectiveEffort);
  } else if (provider === 'gemini') {
    cmd = resolveBinary(['gemini']);
    if (!cmd) throw new Error('gemini CLI bulunamadı.');
    cliArgs = ['-p', childPrompt, '-m', modelSlug, '--output-format', 'stream-json', '--yolo'];
  } else {
    cmd = resolveBinary(['claude']);
    if (!cmd) throw new Error('claude CLI bulunamadı.');
    cliArgs = ['-p'];
    if (colabTools && colabServer) {
      // Dosya 0600 ve geçici; jeton komut satırında görünmez. Bayrak değişkenli olduğu için
      // hemen ardından başka bir seçenek gelir.
      mcpConfigDir = mkdtempSync(join(tmpdir(), 'orkestra-subagent-mcp-'));
      const mcpConfigPath = join(mcpConfigDir, 'mcp.json');
      const colabEntry =
        colabServer.type === 'http'
          ? {
              type: 'http',
              url: colabServer.url,
              ...(colabServer.headers && Object.keys(colabServer.headers).length > 0
                ? { headers: colabServer.headers }
                : {}),
            }
          : {
              type: 'stdio',
              command: colabServer.command,
              args: colabServer.args,
              env: colabServer.env,
            };
      writeFileSync(
        mcpConfigPath,
        JSON.stringify({
          mcpServers: {
            'orkestra-colab': colabEntry,
          },
        }),
        { mode: 0o600 }
      );
      cliArgs.push('--mcp-config', mcpConfigPath);
    }
    cliArgs.push(
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      modelSlug,
      '--dangerously-skip-permissions'
    );
    if (effectiveEffort) {
      const claudeEffort =
        effectiveEffort === 'ultra' || effectiveEffort === 'persistent' ? 'max' : effectiveEffort;
      if (['low', 'medium', 'high', 'xhigh', 'max'].includes(claudeEffort)) {
        cliArgs.push('--effort', claudeEffort);
      }
    }
    cliArgs.push(childPrompt);
  }
  const cleanupMcpConfig = () => {
    if (!mcpConfigDir) return;
    try {
      rmSync(mcpConfigDir, { recursive: true, force: true });
    } catch {}
    mcpConfigDir = null;
  };

  pushActivity({
    id: 'start-0',
    kind: 'status',
    title: modelLabel + (effectiveEffort ? ' (' + effectiveEffort + ')' : '') + ' başlatıldı',
    status: 'running',
  });

  return new Promise((resolve) => {
    const child = spawn(cmd, cliArgs, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });
    if (typeof child.pid === 'number') {
      state.pid = child.pid;
      writeRunState(runId, state);
    }

    let finalResponse = '';
    let stderrBuf = '';
    let errorMessage = '';
    let stepSeq = 0;

    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        if (provider === 'kimi' || provider === 'grok' || provider === 'gemini') {
          finalResponse += (finalResponse ? '\n' : '') + trimmed;
        }
        return;
      }

      if (provider === 'antigravity') {
        if (ev.event === 'step_update' && ev.step_update) {
          const u = ev.step_update;
          if (u.step_type === 'tool') {
            pushActivity({
              id: 'tool-' + u.step_index + '-' + (++stepSeq),
              kind: 'tool',
              title: u.tool_name || 'Araç',
              detail: u.tool_info?.parameters ? truncate(JSON.stringify(u.tool_info.parameters), 200) : undefined,
              status: u.state === 'DONE' ? (u.tool_info?.error ? 'error' : 'done') : 'running',
            });
          } else if (u.step_type === 'agent_response' && u.text_delta) {
            finalResponse += u.text_delta;
          }
        } else if (ev.event === 'result' && ev.result) {
          if (ev.result.response) finalResponse = ev.result.response;
          if (ev.result.status !== 'SUCCESS') {
            errorMessage = ev.result.error || 'Antigravity alt ajanı tamamlanamadı.';
          }
        }
      } else if (provider === 'codex') {
        if (ev.type === 'item.completed' && ev.item) {
          const item = ev.item;
          if (item.type === 'agent_message' && item.text) {
            finalResponse = item.text;
            pushActivity({
              id: 'msg-' + (item.id || ++stepSeq),
              kind: 'message',
              title: 'Yanıt',
              detail: truncate(item.text, 320),
              status: 'done',
            });
          } else if (item.type === 'reasoning' && item.text) {
            pushActivity({
              id: 'think-' + (item.id || ++stepSeq),
              kind: 'thinking',
              title: 'Düşünüyor',
              detail: truncate(item.text, 240),
              status: 'done',
            });
          } else if (item.type === 'command_execution') {
            pushActivity({
              id: 'cmd-' + (item.id || ++stepSeq),
              kind: 'tool',
              title: 'Komut çalıştırıldı',
              detail: truncate(item.command || '', 220),
              status: item.exit_code && item.exit_code !== 0 ? 'error' : 'done',
            });
          } else if (item.type === 'error' && item.message && !item.message.includes('fallback metadata')) {
            pushActivity({
              id: 'err-' + (item.id || ++stepSeq),
              kind: 'error',
              title: 'Uyarı',
              detail: truncate(item.message, 240),
              status: 'error',
            });
          }
        } else if (ev.type === 'item.started' && ev.item && ev.item.type === 'command_execution') {
          pushActivity({
            id: 'cmd-start-' + (ev.item.id || ++stepSeq),
            kind: 'tool',
            title: 'Komut çalıştırılıyor',
            detail: truncate(ev.item.command || '', 220),
            status: 'running',
          });
        } else if (ev.type === 'turn.failed' && ev.error?.message) {
          errorMessage = ev.error.message;
        } else if (ev.type === 'error' && ev.message) {
          errorMessage = ev.message;
        }
      } else if (provider === 'kimi') {
        if (ev.role === 'assistant') {
          if (typeof ev.content === 'string' && ev.content.trim()) {
            finalResponse = ev.content;
            pushActivity({
              id: 'kimi-msg-' + (++stepSeq),
              kind: 'message',
              title: 'Yanıt',
              detail: truncate(ev.content, 320),
              status: 'done',
            });
          } else if (Array.isArray(ev.content)) {
            for (const part of ev.content) {
              if (part?.type === 'think' && part.think) {
                pushActivity({
                  id: 'kimi-think-' + (++stepSeq),
                  kind: 'thinking',
                  title: 'Düşünüyor',
                  detail: truncate(part.think, 240),
                  status: 'done',
                });
              } else if (part?.type === 'text' && part.text) {
                finalResponse = part.text;
                pushActivity({
                  id: 'kimi-msg-' + (++stepSeq),
                  kind: 'message',
                  title: 'Yanıt',
                  detail: truncate(part.text, 320),
                  status: 'done',
                });
              }
            }
          }
          if (Array.isArray(ev.tool_calls)) {
            for (const tc of ev.tool_calls) {
              pushActivity({
                id: 'kimi-tool-' + (tc.id || ++stepSeq),
                kind: 'tool',
                title: tc.function?.name || tc.name || 'Araç',
                detail: tc.function?.arguments ? truncate(String(tc.function.arguments), 200) : undefined,
                status: 'done',
              });
            }
          }
        } else if (ev.type === 'error' && (ev.message || ev.error)) {
          errorMessage = String(ev.message || ev.error);
        }
      } else if (provider === 'claude' || provider === 'grok' || provider === 'gemini') {
        if (ev.type === 'assistant' && ev.message?.content) {
          for (const block of ev.message.content) {
            if (block.type === 'text' && block.text) {
              finalResponse = block.text;
              pushActivity({
                id: 'msg-' + (++stepSeq),
                kind: 'message',
                title: 'Yanıt',
                detail: truncate(block.text, 320),
                status: 'done',
              });
            } else if (block.type === 'thinking' && block.thinking) {
              pushActivity({
                id: 'think-' + (++stepSeq),
                kind: 'thinking',
                title: 'Düşünüyor',
                detail: truncate(block.thinking, 240),
                status: 'done',
              });
            } else if (block.type === 'tool_use') {
              pushActivity({
                id: 'tool-' + (block.id || ++stepSeq),
                kind: 'tool',
                title: block.name || 'Araç',
                detail: block.input ? truncate(JSON.stringify(block.input), 200) : undefined,
                status: 'running',
              });
            }
          }
        } else if (ev.type === 'message' && ev.role === 'assistant' && typeof ev.content === 'string') {
          finalResponse += ev.content;
        } else if (ev.type === 'result') {
          if (typeof ev.result === 'string' && ev.result) finalResponse = ev.result;
          if (ev.is_error) errorMessage = ev.result || (providerTitle(provider) + ' alt ajanı hata verdi.');
        } else if (ev.type === 'error' && (ev.message || ev.error)) {
          errorMessage = String(ev.message || ev.error);
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      if (stderrBuf.length > 8000) stderrBuf = stderrBuf.slice(-4000);
    });

    child.on('error', (err) => {
      cleanupMcpConfig();
      state.status = 'failed';
      state.summary = err.message;
      state.completedAt = Date.now();
      writeRunState(runId, state);
      resolve({
        ok: false,
        runId,
        provider,
        model: modelLabel,
        modelSlug,
        effort: effectiveEffort,
        error: err.message,
      });
    });

    child.on('close', (code, signal) => {
      cleanupMcpConfig();
      const alreadyCancelled = state.cancelled || isCancelledOnDisk();
      const killedBySignal = signal === 'SIGTERM' || signal === 'SIGKILL' || alreadyCancelled;
      if (killedBySignal) {
        state.status = 'failed';
        state.cancelled = true;
        state.completedAt = Date.now();
        state.summary =
          !errorMessage || alreadyCancelled
            ? 'Alt ajan kullanıcı tarafından durduruldu.'
            : truncate(errorMessage, 8000);
        writeRunState(runId, state);
        resolve({
          ok: false,
          runId,
          provider,
          model: modelLabel,
          modelSlug,
          effort: effectiveEffort,
          role,
          durationSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
          response: finalResponse.trim(),
          activities: state.activities.slice(-30),
          error: state.summary,
        });
        return;
      }
      let errText = errorMessage || (code !== 0 && !finalResponse.trim() ? stderrBuf : '');
      if (provider === 'claude' && /OAuth session expired|Failed to authenticate/i.test(errText + finalResponse)) {
        errText =
          'Claude CLI oturum süresi dolmuş (terminalde "claude /login" ile yenilenebilir; ya da provider="antigravity" ile Claude Opus/Sonnet 5.5 çalıştırılabilir).';
      }
      const failed = Boolean(errText) || (code !== 0 && !finalResponse.trim());
      state.status = failed ? 'failed' : 'completed';
      state.completedAt = Date.now();
      state.summary = failed
        ? truncate(errText || ('Çıkış kodu: ' + code), 8000)
        : truncate(finalResponse || 'Alt ajan tamamlandı.', 16000);
      if (failed) {
        pushActivity({
          id: 'err-final-' + (++stepSeq),
          kind: 'error',
          title: 'Hata',
          detail: state.summary,
          status: 'error',
        });
      } else {
        writeRunState(runId, state);
      }
      resolve({
        ok: !failed,
        runId,
        provider,
        model: modelLabel,
        modelSlug,
        effort: effectiveEffort,
        role,
        durationSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
        response: finalResponse.trim(),
        activities: state.activities.slice(-30),
        ...(failed ? { error: state.summary } : {}),
      });
    });

    child.stdin.on('error', () => {});
    if (stdinPayload !== null) {
      child.stdin.end(stdinPayload);
    } else {
      child.stdin.end();
    }
  });
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

const input = createInterface({ input: process.stdin });
input.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (method === 'notifications/initialized' || id === undefined) return;

  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'orkestra-subagents', version: '1.1.0' },
        },
      });
      return;
    }
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: toolsWithRouting(readRoutingSnapshot()) } });
      return;
    }
    if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments || {};
      if (name === 'list_subagent_models') {
        const result = {};
        if (!args.provider || args.provider === 'antigravity') {
          result.antigravity = {
            installed: Boolean(resolveBinary([process.env.ORKESTRA_AGY_EXECUTABLE || 'agy', 'agy'])),
            models: await fetchAgyModels(),
            efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          };
        }
        if (!args.provider || args.provider === 'codex') {
          result.codex = {
            installed: Boolean(resolveBinary(['codex'])),
            models: fetchCodexModels(),
          };
        }
        if (!args.provider || args.provider === 'claude') {
          result.claude = {
            installed: Boolean(resolveBinary(['claude'])),
            models: CLAUDE_MODELS,
          };
        }
        if (!args.provider || args.provider === 'kimi') {
          result.kimi = {
            installed: Boolean(resolveBinary(['kimi'])),
            models: fetchKimiModels(),
          };
        }
        if (!args.provider || args.provider === 'grok') {
          result.grok = {
            installed: Boolean(resolveBinary(['grok'])),
            models: GROK_MODELS,
          };
        }
        if (!args.provider || args.provider === 'gemini') {
          result.gemini = {
            installed: Boolean(resolveBinary(['gemini'])),
            models: GEMINI_MODELS,
          };
        }
        const routingSnapshot = readRoutingSnapshot();
        if (routingSnapshot) {
          const catalogs = {
            ...(result.antigravity ? { antigravity: result.antigravity.models.map((m) => m.slug) } : {}),
            ...(result.codex ? { codex: result.codex.models.map((m) => m.slug) } : {}),
            ...(result.claude ? { claude: result.claude.models.map((m) => m.slug) } : {}),
            ...(result.kimi ? { kimi: result.kimi.models.map((m) => m.slug) } : {}),
            ...(result.grok ? { grok: result.grok.models.map((m) => m.slug) } : {}),
            ...(result.gemini ? { gemini: result.gemini.models.map((m) => m.slug) } : {}),
          };
          const now = Date.now();
          result.routing = Object.assign(
            { enabled: true },
            annotateSubagentModels({
              parent: {
                provider: process.env.ORKESTRA_SUBAGENTS_PARENT_PROVIDER || undefined,
                model: process.env.ORKESTRA_SUBAGENTS_PARENT_MODEL || undefined,
              },
              policy: routingSnapshot.policy,
              headroom: routingSnapshot.headroom || {},
              now,
              installed: installedProviders(),
              catalogs,
              cooldowns: readCooldowns(now),
            })
          );
          for (const provider of Object.keys(result)) {
            if (provider === 'routing') continue;
            result[provider].headroom = result.routing.providers[provider] || {
              state: 'unknown',
              remainingPercent: null,
              windowLabel: null,
              resetsAt: null,
            };
          }
        }
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          },
        });
        return;
      }
      if (name === 'run_subagent') {
        const parent = readParentConfiguration();
        const nativeOrchestrator = parent.provider === 'antigravity' && /orchestrator/i.test(parent.model || '');
        const selfMode = args.mode === 'self';
        const routingSnapshot = selfMode ? null : readRoutingSnapshot();
        const now = Date.now();
        const catalogs = routingSnapshot ? await fetchAllCatalogSlugs() : null;
        const cooldowns = routingSnapshot ? readCooldowns(now) : {};
        const routed = routingSnapshot
          ? routeSubagentRequest(args, routingSnapshot, parent, catalogs, cooldowns)
          : null;
        const routedPicked = routed && (routed.routing.action === 'pick' || routed.routing.action === 'reroute');
        const requested = routed?.args ?? args;
        const preserveFullEffort = nativeOrchestrator || selfMode || !routedPicked;
        const workerArgs = nativeOrchestrator
          ? requested
          : routedPicked
            ? Object.assign({}, requested, {
                effort: capEffort(requested.effort),
                model:
                  requested.provider === 'antigravity'
                    ? requested.model?.replace(/-(xhigh|max|ultra)$/i, '-high')
                    : requested.model,
              })
            : inheritSubagentConfiguration(requested, parent, preserveFullEffort);

        const selfRouting = selfMode
          ? {
              action: 'self',
              requested: { provider: parent.provider || null, model: parent.model || null },
              routedTo: { provider: workerArgs.provider || null, model: workerArgs.model || null },
              tier: null,
              note:
                'autonomous self-delegation: used parent provider, model, and effort (' +
                (workerArgs.provider || 'unknown') +
                '/' +
                (workerArgs.model || 'default') +
                (workerArgs.effort ? ', ' + workerArgs.effort : '') +
                ')',
              headroom: null,
            }
          : null;

        let outcome = await executeSubagent(
          workerArgs,
          selfRouting ?? routed?.routing ?? null,
          preserveFullEffort
        );

        // Çalışma anı (runtime) devre kesici ve otomatik failover (Oh My OpenCode / ClawRouter deseni).
        const allowFailover = Boolean(
          !selfMode && routingSnapshot && routingSnapshot.policy.runtimeFailover !== false
        );
        if (
          allowFailover &&
          !outcome.ok &&
          !outcome.response &&
          isQuotaOrAuthFailure(outcome.error)
        ) {
          tripCooldown(outcome.provider, outcome.error);
          const fallbacks = Array.isArray(routed?.routing?.fallbacks)
            ? routed.routing.fallbacks.slice(0, 2)
            : [];
          const failedFrom = [{ provider: outcome.provider, model: outcome.modelSlug, error: outcome.error }];
          for (const fb of fallbacks) {
            const fbRouting = Object.assign({}, routed.routing, {
              action: 'reroute',
              routedTo: { provider: fb.provider, model: fb.model },
              tier: fb.tier,
              headroom: fb.headroom,
              note:
                'runtime failover from ' +
                outcome.provider +
                '/' +
                outcome.modelSlug +
                ' to ' +
                fb.provider +
                '/' +
                fb.model +
                ' after quota/auth error: ' +
                truncate(outcome.error || '', 140),
            });
            const fbArgs = Object.assign({}, args, {
              provider: fb.provider,
              model:
                fb.provider === 'antigravity'
                  ? fb.model.replace(/-(xhigh|max|ultra)$/i, '-high')
                  : fb.model,
              effort: nativeOrchestrator ? fb.effort || args.effort : capEffort(fb.effort || args.effort),
            });
            outcome = await executeSubagent(fbArgs, fbRouting, nativeOrchestrator);
            outcome.failoverFrom = failedFrom;
            if (outcome.ok || outcome.response || !isQuotaOrAuthFailure(outcome.error)) {
              if (routed) routed.routing = fbRouting;
              break;
            }
            tripCooldown(outcome.provider, outcome.error);
            failedFrom.push({ provider: outcome.provider, model: outcome.modelSlug, error: outcome.error });
          }
        }

        if (selfRouting) outcome.routing = selfRouting;
        else if (routed) outcome.routing = routed.routing;
        if (!outcome.effort && workerArgs.effort) {
          outcome.requestedEffort = workerArgs.effort;
          outcome.effortWarning = 'Bu sağlayıcının doğrudan CLI çağrısı efor seçimini desteklemiyor.';
        }
        send({
          jsonrpc: '2.0',
          id,
          result: {
            isError: !outcome.ok,
            content: [{ type: 'text', text: JSON.stringify(outcome, null, 2) }],
          },
        });
        return;
      }
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'Bilinmeyen araç: ' + String(name) },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: 'Desteklenmeyen yöntem: ' + String(method) },
    });
  } catch (error) {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        isError: true,
        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
      },
    });
  }
});
`;

function resolveSubagentsStateDir(options: ResolveBuiltinSubagentsBridgeOptions = {}): string {
  if (options.stateDir) return options.stateDir;
  const env = options.env ?? process.env;
  if (env.ORKESTRA_STATE_DIR?.trim()) {
    return join(env.ORKESTRA_STATE_DIR.trim(), 'mcp');
  }
  const home = env.HOME || homedir() || tmpdir();
  return join(home, '.local', 'state', 'orkestra', 'mcp');
}

export function materializeBuiltinSubagentsBridge(
  options: ResolveBuiltinSubagentsBridgeOptions = {}
): string {
  const dir = resolveSubagentsStateDir(options);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, BUILTIN_SUBAGENTS_BRIDGE_FILENAME);
  let current: string | null = null;
  if (existsSync(target)) {
    try {
      current = readFileSync(target, 'utf8');
    } catch {
      current = null;
    }
  }
  if (current !== SUBAGENTS_MCP_BRIDGE_SOURCE) {
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temp, SUBAGENTS_MCP_BRIDGE_SOURCE, { mode: 0o600 });
    renameSync(temp, target);
  }
  return target;
}

export function buildBuiltinSubagentsMcpRegistration(
  options: ResolveBuiltinSubagentsBridgeOptions = {}
): McpServerRegistration {
  const bridgePath = materializeBuiltinSubagentsBridge(options);
  return {
    name: BUILTIN_SUBAGENTS_MCP_NAME,
    transport: 'stdio',
    command: process.execPath,
    args: [bridgePath],
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      ...(options.parentProvider
        ? { ORKESTRA_SUBAGENTS_PARENT_PROVIDER: options.parentProvider }
        : {}),
      ...(options.parentConfigurationPath
        ? { ORKESTRA_SUBAGENTS_PARENT_CONFIG: options.parentConfigurationPath }
        : {}),
    },
    enabled: true,
  };
}

type ParentConfiguration = { model: string | null; effort: string | null };

export function createBuiltinSubagentsParentConfiguration(initial: ParentConfiguration) {
  const directory = mkdtempSync(join(tmpdir(), 'orkestra-subagents-parent-'));
  const path = join(directory, 'configuration.json');
  let lastSnapshot: string | undefined;
  const dispose = () => rmSync(directory, { recursive: true, force: true });
  const update = (configuration: ParentConfiguration) => {
    const snapshot = JSON.stringify(configuration);
    if (lastSnapshot === snapshot) return;
    writeFileSync(path + '.tmp', snapshot, { mode: 0o600 });
    renameSync(path + '.tmp', path);
    lastSnapshot = snapshot;
  };
  try {
    update(initial);
  } catch (error) {
    dispose();
    throw error;
  }
  return { path, update, dispose };
}

export async function resolveBuiltinSubagentsMcpRegistration(
  options: ResolveBuiltinSubagentsBridgeOptions = {}
): Promise<McpServerRegistration> {
  return buildBuiltinSubagentsMcpRegistration(options);
}

export function mergeWithBuiltinSubagentsMcp(
  registrations: readonly McpServerRegistration[],
  builtin: McpServerRegistration = buildBuiltinSubagentsMcpRegistration()
): McpServerRegistration[] {
  const index = registrations.findIndex((entry) => entry.name === BUILTIN_SUBAGENTS_MCP_NAME);
  if (index === -1) {
    return [...registrations, builtin];
  }
  const existing = registrations[index]!;
  if (existing.enabled === false) {
    return [...registrations];
  }
  const next = [...registrations];
  next[index] = {
    ...existing,
    ...builtin,
    env: {
      ...(existing.env ?? {}),
      ...(builtin.env ?? {}),
      ELECTRON_RUN_AS_NODE: '1',
    },
    enabled: true,
  };
  return next;
}

/** Ebeveyn sohbetin Colab araç sunucusunun adı (masaüstü her sohbete ekler). */
export const COLAB_MCP_SERVER_NAME = 'orkestra-colab';
/** Alt ajan köprüsünün Colab sunucusu tanımını okuduğu ortam değişkeni. */
export const SUBAGENTS_COLAB_MCP_ENV = 'ORKESTRA_SUBAGENTS_COLAB_MCP';

type StdioAcpMcpServer = Extract<AcpMcpServer, { command: string }>;
type HttpAcpMcpServer = Extract<AcpMcpServer, { type: 'http' }>;

function isStdioAcpMcpServer(server: AcpMcpServer): server is StdioAcpMcpServer {
  return 'command' in server && typeof server.command === 'string';
}

function isHttpAcpMcpServer(server: AcpMcpServer): server is HttpAcpMcpServer {
  return 'type' in server && server.type === 'http' && typeof server.url === 'string';
}

/**
 * Sohbetin Colab araç sunucusunu alt ajan köprüsüne tanıtır: köprü Colab açıkken başlattığı
 * Claude ve Codex alt ajanlarına aynı sunucuyu bağlar; böylece alt ajanların ağır komutları da
 * bu makinede değil Colab'da çalışır. Sunuculardan biri yoksa liste aynen döner.
 */
export function shareColabServerWithSubagents(servers: readonly AcpMcpServer[]): AcpMcpServer[] {
  const colab = servers.find(
    (server): server is StdioAcpMcpServer | HttpAcpMcpServer =>
      server.name === COLAB_MCP_SERVER_NAME &&
      (isStdioAcpMcpServer(server) || isHttpAcpMcpServer(server))
  );
  const index = servers.findIndex(
    (server) => server.name === BUILTIN_SUBAGENTS_MCP_NAME && isStdioAcpMcpServer(server)
  );
  if (!colab || index === -1) return [...servers];
  const subagents = servers[index] as StdioAcpMcpServer;
  const payload = isHttpAcpMcpServer(colab)
    ? JSON.stringify({
        type: 'http',
        url: colab.url,
        headers: Object.fromEntries((colab.headers ?? []).map((entry) => [entry.name, entry.value])),
      })
    : JSON.stringify({
        command: colab.command,
        args: colab.args,
        env: Object.fromEntries(colab.env.map((entry) => [entry.name, entry.value])),
      });
  const next = [...servers];
  next[index] = {
    ...subagents,
    env: [
      ...subagents.env.filter((entry) => entry.name !== SUBAGENTS_COLAB_MCP_ENV),
      { name: SUBAGENTS_COLAB_MCP_ENV, value: payload },
    ],
  };
  return next;
}
