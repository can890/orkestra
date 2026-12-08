/**
 * Android MainActivity (`SovraNative`) köprüsü: dokunsal geri bildirim (haptic) ve yerel
 * bildirimler. Tarayıcı/test ortamında sessizce no-op olur.
 */

export type HapticKind = 'light' | 'medium' | 'success' | 'warning';
export type NativeFileAction = 'open' | 'download' | 'share';

type SovraNativeApi = {
  setSystemBars?: (dark: boolean) => void;
  haptic?: (kind: string) => void;
  notify?: (id: number, title: string, body: string, urgent: boolean) => void;
  updateWidgets?: (json: string) => void;
  beginFileSave?: (fileName: string, mimeType: string) => string;
  appendFileChunk?: (transferId: string, base64Chunk: string) => boolean;
  finishFileSave?: (transferId: string, mode: string) => boolean;
  finishFilePreview?: (transferId: string, kind: string) => string;
  abortFileSave?: (transferId: string) => void;
  hasSpeechRecognition?: () => boolean;
  startDictation?: (lang: string) => boolean;
  stopDictation?: () => void;
  hasNativeTts?: () => boolean;
  speakTts?: (id: string, text: string, rate: number, lang: string) => boolean;
  stopTts?: () => void;
  suppressWakeMicFor?: (durationMs: number) => void;
};

export type NativeSttEvent =
  | { type: 'partial' | 'final'; text: string }
  | { type: 'ready' | 'end' }
  | { type: 'error'; message: string };

export type NativeTtsEvent = {
  type: 'start' | 'done' | 'error';
  id: string;
  message?: string;
};

export type NativeFilePreviewResult = {
  thumbnail?: string;
  pageCount?: number;
  durationMs?: number;
};

function nativeApi(): SovraNativeApi | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { SovraNative?: SovraNativeApi }).SovraNative;
}

export function hasNativeFileBridge(): boolean {
  const api = nativeApi();
  return Boolean(api?.beginFileSave && api?.appendFileChunk && api?.finishFileSave);
}

function bytesToBase64(bytes: Uint8Array): string {
  const step = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += step) {
    const slice = bytes.subarray(i, Math.min(i + step, bytes.byteLength));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

const NATIVE_CHUNK_BYTES = 384 * 1024;

/**
 * Android cihazda dosyayı parça parça yerel önbelleğe yazar ve:
 * - `download`: doğrudan `İndirilenler/Sovra` klasörüne kaydeder.
 * - `open`: `İndirilenler/Sovra` klasörüne kaydedip telefonun yerel PDF/dosya okuyucusunda açar.
 * - `share`: Android paylaşım menüsünü (WhatsApp, Drive, E-posta vb.) açar.
 * Masaüstü tarayıcı/test ortamında `false` döner.
 */
export async function saveOrOpenNativeFile(
  blob: Blob,
  fileName: string,
  mimeType: string,
  mode: NativeFileAction
): Promise<boolean> {
  const api = nativeApi();
  if (!api?.beginFileSave || !api?.appendFileChunk || !api?.finishFileSave) {
    return false;
  }
  const transferId = api.beginFileSave(
    fileName,
    mimeType || blob.type || 'application/octet-stream'
  );
  if (!transferId) return false;
  try {
    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    for (let offset = 0; offset < bytes.byteLength; offset += NATIVE_CHUNK_BYTES) {
      const slice = bytes.subarray(offset, Math.min(offset + NATIVE_CHUNK_BYTES, bytes.byteLength));
      const ok = api.appendFileChunk(transferId, bytesToBase64(slice));
      if (!ok) {
        api.abortFileSave?.(transferId);
        return false;
      }
    }
    return api.finishFileSave(transferId, mode);
  } catch {
    api.abortFileSave?.(transferId);
    return false;
  }
}

/**
 * Android yerleşik `PdfRenderer` / `MediaMetadataRetriever` ile PDF 1. sayfa önizlemesi,
 * sayfa sayısı, video poster karesi ve süre bilgisini üretir.
 */
export async function generateNativeMediaPreview(
  blob: Blob,
  fileName: string,
  mimeType: string,
  kind: 'pdf' | 'video' | 'audio'
): Promise<NativeFilePreviewResult | null> {
  const api = nativeApi();
  if (!api?.beginFileSave || !api?.appendFileChunk || !api?.finishFilePreview) {
    return null;
  }
  const transferId = api.beginFileSave(
    `preview_${fileName}`,
    mimeType || blob.type || 'application/octet-stream'
  );
  if (!transferId) return null;
  try {
    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    for (let offset = 0; offset < bytes.byteLength; offset += NATIVE_CHUNK_BYTES) {
      const slice = bytes.subarray(offset, Math.min(offset + NATIVE_CHUNK_BYTES, bytes.byteLength));
      if (!api.appendFileChunk(transferId, bytesToBase64(slice))) {
        api.abortFileSave?.(transferId);
        return null;
      }
    }
    const raw = api.finishFilePreview(transferId, kind);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as NativeFilePreviewResult;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    api.abortFileSave?.(transferId);
    return null;
  }
}

export function triggerHaptic(kind: HapticKind = 'light'): void {
  try {
    const api = nativeApi();
    if (api?.haptic) {
      api.haptic(kind);
      return;
    }
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(kind === 'warning' ? 30 : kind === 'medium' ? 18 : 10);
    }
  } catch {
    // Dokunsal geri bildirim desteklenmiyorsa yoksay.
  }
}

let nextNotifId = 1000;

export function showNativeNotification(
  title: string,
  body: string,
  options?: { urgent?: boolean; id?: number }
): void {
  try {
    const api = nativeApi();
    if (!api?.notify) return;
    const id = options?.id ?? nextNotifId++;
    api.notify(id, title.slice(0, 120), body.slice(0, 400), options?.urgent === true);
  } catch {
    // Bildirim izni veya köprü yoksa yoksay.
  }
}

export type NativeWidgetSnapshot = {
  runningCount: number;
  waitingApprovalCount: number;
  activeTitle?: string;
  usageSummary?: string;
  usagePercent?: number;
  updatedAt: number;
};

/** Android ana ekran widget'larını (Ajan Durumu + Kullanım Limitleri) günceller. */
export function syncNativeWidgetSnapshot(snapshot: NativeWidgetSnapshot): void {
  try {
    const api = nativeApi();
    if (!api?.updateWidgets) return;
    api.updateWidgets(JSON.stringify(snapshot));
  } catch {
    // Masaüstü tarayıcıda sessizce yoksay.
  }
}

type NativeVoiceWindow = Window & {
  __sovraNativeSttEvent?: (raw: unknown) => void;
  __sovraNativeTtsEvent?: (raw: unknown) => void;
};

const sttListeners = new Set<(event: NativeSttEvent) => void>();
const ttsListeners = new Set<(event: NativeTtsEvent) => void>();
let voiceCallbacksRegistered = false;

function parseNativePayload(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
}

function normalizeSttEvent(raw: unknown): NativeSttEvent | null {
  const obj = parseNativePayload(raw);
  if (!obj) return null;
  const type = obj.type;
  if (type === 'ready' || type === 'end') {
    return { type };
  }
  if (type === 'partial' || type === 'final') {
    return { type, text: typeof obj.text === 'string' ? obj.text : '' };
  }
  if (type === 'error') {
    return {
      type: 'error',
      message: typeof obj.message === 'string' && obj.message ? obj.message : 'Ses tanıma hatası.',
    };
  }
  return null;
}

function normalizeTtsEvent(raw: unknown): NativeTtsEvent | null {
  const obj = parseNativePayload(raw);
  if (!obj) return null;
  const type = obj.type;
  if (type !== 'start' && type !== 'done' && type !== 'error') return null;
  const id = typeof obj.id === 'string' ? obj.id : '';
  const message = typeof obj.message === 'string' ? obj.message : undefined;
  return message !== undefined ? { type, id, message } : { type, id };
}

function ensureNativeVoiceCallbacks(): void {
  if (voiceCallbacksRegistered || typeof window === 'undefined') return;
  voiceCallbacksRegistered = true;
  const win = window as NativeVoiceWindow;
  win.__sovraNativeSttEvent = (raw: unknown) => {
    const event = normalizeSttEvent(raw);
    if (!event) return;
    for (const listener of sttListeners) {
      try {
        listener(event);
      } catch {
        // Dinleyici hatası diğer aboneleri etkilemesin.
      }
    }
  };
  win.__sovraNativeTtsEvent = (raw: unknown) => {
    const event = normalizeTtsEvent(raw);
    if (!event) return;
    for (const listener of ttsListeners) {
      try {
        listener(event);
      } catch {
        // Dinleyici hatası diğer aboneleri etkilemesin.
      }
    }
  };
}

ensureNativeVoiceCallbacks();

export function hasNativeSpeechRecognition(): boolean {
  try {
    const api = nativeApi();
    return Boolean(api?.hasSpeechRecognition?.());
  } catch {
    return false;
  }
}

export function startNativeDictation(lang = 'tr-TR'): boolean {
  try {
    ensureNativeVoiceCallbacks();
    const api = nativeApi();
    if (!api?.startDictation) return false;
    return Boolean(api.startDictation(lang || 'tr-TR'));
  } catch {
    return false;
  }
}

export function stopNativeDictation(): void {
  try {
    nativeApi()?.stopDictation?.();
  } catch {
    // Masaüstü/tarayıcı ortamında sessizce yoksay.
  }
}

export function onNativeDictationEvent(listener: (event: NativeSttEvent) => void): () => void {
  ensureNativeVoiceCallbacks();
  sttListeners.add(listener);
  return () => {
    sttListeners.delete(listener);
  };
}

export function hasNativeTts(): boolean {
  try {
    const api = nativeApi();
    return Boolean(api?.hasNativeTts?.());
  } catch {
    return false;
  }
}

export function speakNativeTts(id: string, text: string, rate = 1.0, lang = 'tr-TR'): boolean {
  try {
    ensureNativeVoiceCallbacks();
    const api = nativeApi();
    if (!api?.speakTts) return false;
    const safeRate = Number.isFinite(rate) ? Math.min(2.2, Math.max(0.7, rate)) : 1.0;
    return Boolean(api.speakTts(id, text, safeRate, lang || 'tr-TR'));
  } catch {
    return false;
  }
}

export function stopNativeTts(): void {
  try {
    nativeApi()?.stopTts?.();
  } catch {
    // Masaüstü/tarayıcı ortamında sessizce yoksay.
  }
}

/** Sesli özet oynarken arka plan Hey Sovra uyanma mikrofonunu bastırır (0 = soğumayla bırak). */
export function suppressWakeMicFor(durationMs: number): void {
  try {
    nativeApi()?.suppressWakeMicFor?.(durationMs);
  } catch {
    // Tarayıcı/test ortamında sessizce yoksay.
  }
}

export function onNativeTtsEvent(listener: (event: NativeTtsEvent) => void): () => void {
  ensureNativeVoiceCallbacks();
  ttsListeners.add(listener);
  return () => {
    ttsListeners.delete(listener);
  };
}
