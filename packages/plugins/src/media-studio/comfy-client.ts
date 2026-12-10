import { createWriteStream, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, extname } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import type { ComfyWorkflowGraph } from './workflows';

export interface ComfyHealthResult {
  ok: boolean;
  version?: string;
  gpuName?: string;
  vramTotalMb?: number;
  vramFreeMb?: number;
}

export interface ComfyOutputFile {
  filename: string;
  subfolder: string;
  type: string;
  kind: 'image' | 'video';
}

export interface ComfyQueueInfo {
  running: unknown[];
  pending: unknown[];
}

export interface ComfyHistoryEntry {
  status?: {
    status_str?: string;
    completed?: boolean;
    messages?: unknown[];
  };
  outputs?: Record<string, Record<string, unknown>>;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

function inferImageMimeType(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.bmp':
      return 'image/bmp';
    default:
      return 'image/png';
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 10_000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function checkComfyHealth(
  baseUrl: string,
  timeoutMs = 4_000
): Promise<ComfyHealthResult> {
  try {
    const res = await fetchWithTimeout(
      `${normalizeBaseUrl(baseUrl)}/system_stats`,
      { method: 'GET' },
      timeoutMs
    );
    if (!res.ok) return { ok: false };
    const data = (await res.json()) as {
      system?: { comfyui_version?: unknown };
      devices?: Array<{
        name?: unknown;
        vram_total?: unknown;
        vram_free?: unknown;
      }>;
    };

    const version =
      typeof data?.system?.comfyui_version === 'string'
        ? data.system.comfyui_version
        : undefined;
    const primaryDevice = Array.isArray(data?.devices) ? data.devices[0] : undefined;
    const gpuName = typeof primaryDevice?.name === 'string' ? primaryDevice.name : undefined;
    const vramTotalMb =
      typeof primaryDevice?.vram_total === 'number' && Number.isFinite(primaryDevice.vram_total)
        ? Math.round(primaryDevice.vram_total / (1024 * 1024))
        : undefined;
    const vramFreeMb =
      typeof primaryDevice?.vram_free === 'number' && Number.isFinite(primaryDevice.vram_free)
        ? Math.round(primaryDevice.vram_free / (1024 * 1024))
        : undefined;

    return {
      ok: true,
      ...(version ? { version } : {}),
      ...(gpuName ? { gpuName } : {}),
      ...(vramTotalMb !== undefined ? { vramTotalMb } : {}),
      ...(vramFreeMb !== undefined ? { vramFreeMb } : {}),
    };
  } catch {
    return { ok: false };
  }
}

export async function uploadComfyImage(
  baseUrl: string,
  localFilePath: string,
  timeoutMs = 30_000
): Promise<string> {
  const buffer = readFileSync(localFilePath);
  const filename = basename(localFilePath);
  const form = new FormData();
  const blob = new Blob([buffer], { type: inferImageMimeType(localFilePath) });
  form.append('image', blob, filename);
  form.append('overwrite', 'true');

  const res = await fetchWithTimeout(
    `${normalizeBaseUrl(baseUrl)}/upload/image`,
    {
      method: 'POST',
      body: form,
    },
    timeoutMs
  );

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(
      `Görsel ComfyUI sunucusuna yüklenemedi (HTTP ${res.status}): ${body.trim() || filename}`
    );
  }

  const parsed = (await res.json()) as { name?: unknown; subfolder?: unknown };
  const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
  if (!name) {
    throw new Error(`ComfyUI görsel yükleme yanıtında dosya adı dönmedi (${filename}).`);
  }
  const subfolder = typeof parsed.subfolder === 'string' ? parsed.subfolder.trim() : '';
  return subfolder ? `${subfolder}/${name}` : name;
}

function formatComfyNodeErrors(nodeErrors: unknown): string {
  if (!nodeErrors || typeof nodeErrors !== 'object') return '';
  const parts: string[] = [];
  for (const [nodeId, rawErr] of Object.entries(nodeErrors as Record<string, unknown>)) {
    const entry = rawErr as {
      class_type?: unknown;
      errors?: Array<{ message?: unknown; details?: unknown }>;
    };
    const classType = typeof entry?.class_type === 'string' ? entry.class_type : `Düğüm ${nodeId}`;
    const errList = Array.isArray(entry?.errors)
      ? entry.errors
          .map((e) => {
            const msg = typeof e?.message === 'string' ? e.message : '';
            const details = typeof e?.details === 'string' ? e.details : '';
            return details ? `${msg} (${details})` : msg;
          })
          .filter(Boolean)
      : [];
    if (errList.length > 0) {
      parts.push(`${classType}: ${errList.join('; ')}`);
    } else {
      parts.push(`${classType}: doğrulama hatası`);
    }
  }
  return parts.join(' | ');
}

export async function queueComfyPrompt(
  baseUrl: string,
  graph: ComfyWorkflowGraph,
  clientId: string,
  timeoutMs = 15_000
): Promise<string> {
  const res = await fetchWithTimeout(
    `${normalizeBaseUrl(baseUrl)}/prompt`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: graph, client_id: clientId }),
    },
    timeoutMs
  );

  const rawText = await res.text().catch(() => '');
  type ComfyPromptResponse = {
    prompt_id?: unknown;
    error?: unknown;
    node_errors?: unknown;
  };
  let parsed: ComfyPromptResponse | null = null;
  try {
    parsed = rawText ? (JSON.parse(rawText) as ComfyPromptResponse) : null;
  } catch {
    parsed = null;
  }

  const nodeErrSummary = formatComfyNodeErrors(parsed?.node_errors);
  if (nodeErrSummary) {
    throw new Error(`ComfyUI iş akışı doğrulama hatası: ${nodeErrSummary}`);
  }

  if (!res.ok) {
    const apiErr =
      parsed?.error && typeof parsed.error === 'object'
        ? ((parsed.error as { message?: unknown; details?: unknown }).message ??
          (parsed.error as { details?: unknown }).details)
        : parsed?.error;
    const detail = typeof apiErr === 'string' && apiErr.trim() ? apiErr.trim() : rawText.trim();
    throw new Error(
      `ComfyUI üretim isteğini reddetti (HTTP ${res.status}): ${detail || 'bilinmeyen hata'}`
    );
  }

  const promptId = typeof parsed?.prompt_id === 'string' ? parsed.prompt_id.trim() : '';
  if (!promptId) {
    throw new Error('ComfyUI kuyruğa ekleme yanıtında iş kimliği (prompt_id) dönmedi.');
  }
  return promptId;
}

export async function getComfyQueue(
  baseUrl: string,
  timeoutMs = 5_000
): Promise<ComfyQueueInfo> {
  const res = await fetchWithTimeout(
    `${normalizeBaseUrl(baseUrl)}/queue`,
    { method: 'GET' },
    timeoutMs
  );
  if (!res.ok) {
    throw new Error(`ComfyUI kuyruk bilgisi okunamadı (HTTP ${res.status}).`);
  }
  const data = (await res.json()) as {
    queue_running?: unknown;
    queue_pending?: unknown;
  };
  return {
    running: Array.isArray(data.queue_running) ? data.queue_running : [],
    pending: Array.isArray(data.queue_pending) ? data.queue_pending : [],
  };
}

export async function getComfyHistory(
  baseUrl: string,
  promptId: string,
  timeoutMs = 5_000
): Promise<ComfyHistoryEntry | null> {
  const res = await fetchWithTimeout(
    `${normalizeBaseUrl(baseUrl)}/history/${encodeURIComponent(promptId)}`,
    { method: 'GET' },
    timeoutMs
  );
  if (!res.ok) {
    throw new Error(`ComfyUI geçmiş bilgisi okunamadı (HTTP ${res.status}).`);
  }
  const data = (await res.json()) as Record<string, ComfyHistoryEntry | undefined>;
  return data[promptId] ?? null;
}

export async function interruptComfy(baseUrl: string, timeoutMs = 5_000): Promise<boolean> {
  try {
    const res = await fetchWithTimeout(
      `${normalizeBaseUrl(baseUrl)}/interrupt`,
      { method: 'POST' },
      timeoutMs
    );
    return res.ok;
  } catch {
    return false;
  }
}

const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|mkv|avi|gif)$/i;

export function extractComfyOutputFiles(
  historyEntry: ComfyHistoryEntry | Record<string, unknown> | null | undefined
): ComfyOutputFile[] {
  if (!historyEntry || typeof historyEntry !== 'object') return [];
  const outputs = (historyEntry as ComfyHistoryEntry).outputs;
  if (!outputs || typeof outputs !== 'object') return [];

  const results: ComfyOutputFile[] = [];
  const seen = new Set<string>();
  const keysToCheck = ['videos', 'gifs', 'images'] as const;

  for (const nodeOut of Object.values(outputs)) {
    if (!nodeOut || typeof nodeOut !== 'object') continue;
    for (const key of keysToCheck) {
      const list = (nodeOut as Record<string, unknown>)[key];
      if (!Array.isArray(list)) continue;
      for (const rawItem of list) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const item = rawItem as {
          filename?: unknown;
          subfolder?: unknown;
          type?: unknown;
        };
        const filename = typeof item.filename === 'string' ? item.filename.trim() : '';
        if (!filename) continue;
        const subfolder = typeof item.subfolder === 'string' ? item.subfolder.trim() : '';
        const type = typeof item.type === 'string' && item.type.trim() ? item.type.trim() : 'output';
        const dedupeKey = `${type}/${subfolder}/${filename}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        const kind: 'image' | 'video' =
          key === 'videos' || VIDEO_EXT_RE.test(filename) ? 'video' : 'image';
        results.push({ filename, subfolder, type, kind });
      }
    }
  }

  return results;
}

export async function downloadComfyOutputFile(
  baseUrl: string,
  output: Pick<ComfyOutputFile, 'filename' | 'subfolder' | 'type'>,
  destPath: string,
  timeoutMs = 120_000
): Promise<{ sizeBytes: number }> {
  const params = new URLSearchParams({
    filename: output.filename,
    type: output.type || 'output',
  });
  if (output.subfolder) {
    params.set('subfolder', output.subfolder);
  }

  const res = await fetchWithTimeout(
    `${normalizeBaseUrl(baseUrl)}/view?${params.toString()}`,
    { method: 'GET' },
    timeoutMs
  );
  if (!res.ok || !res.body) {
    throw new Error(
      `Üretilen çıktı indirilemedi (HTTP ${res.status}): ${output.filename}`
    );
  }

  mkdirSync(dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    const nodeStream = Readable.fromWeb(res.body as unknown as NodeWebReadableStream);
    await pipeline(nodeStream, createWriteStream(tmpPath));
    renameSync(tmpPath, destPath);
    const stat = statSync(destPath);
    return { sizeBytes: stat.size };
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}
