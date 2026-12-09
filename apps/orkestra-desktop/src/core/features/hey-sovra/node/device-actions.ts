import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Logger } from '@orkestra/shared/logger';
import {
  HEY_SOVRA_MAX_ATTACHMENT_BASE64_CHARS,
  HEY_SOVRA_MAX_ATTACHMENT_TEXT_CHARS,
  type HeySovraAttachment,
  type HeySovraChannel,
  type HeySovraClientAction,
  type HeySovraContextCaptureOutput,
} from '@core/features/hey-sovra/api/contract';
import type {
  PhoneCommandArgs,
  PhoneCommandTool,
  PhoneResponseImage,
} from '@core/features/phone-control/api/contract';

const execFileAsync = promisify(execFile);

export const DEFAULT_ATTACHMENT_TEMP_DIR = '/tmp/sovra-hey-attachments';
export const ATTACHMENT_TEMP_TTL_MS = 10 * 60 * 1000;
const MAX_CAPTURE_RAW_BYTES = Math.floor((HEY_SOVRA_MAX_ATTACHMENT_BASE64_CHARS * 3) / 4);
const WEB_LOOKUP_TIMEOUT_MS = 6_000;
const MAX_WEB_LOOKUP_CHARS = 1_200;

export type DeviceExecFile = (
  file: string,
  args: readonly string[],
  options?: { timeout?: number; maxBuffer?: number }
) => Promise<{ stdout: string; stderr: string }>;

export type DeviceClipboardPort = {
  readText(): string;
  readImagePngBase64?(): string | null;
};

export type DeviceChromeBridgePort = {
  getStatus(): Promise<{ enabled: boolean; connected: boolean }>;
  runTool(
    name: string,
    args: Record<string, unknown>
  ): Promise<{
    isError?: boolean;
    content: ReadonlyArray<{ type: string; text?: string }>;
  }>;
};

export type DevicePhoneCommandOutcome =
  | { ok: true; text?: string; image?: PhoneResponseImage }
  | { ok: false; error: string };

export type DevicePhoneControlPort = {
  pickDevice(): { deviceId: string; device: { model: string } | null } | null;
  execute(
    deviceId: string,
    tool: PhoneCommandTool,
    args: PhoneCommandArgs
  ): Promise<DevicePhoneCommandOutcome>;
};

export type DeviceActionsDeps = {
  readonly platform?: NodeJS.Platform;
  readonly execFile?: DeviceExecFile;
  readonly openExternalUrl?: (url: string) => Promise<void>;
  readonly clipboard?: DeviceClipboardPort;
  readonly chromeBridge?: DeviceChromeBridgePort;
  readonly phoneControl?: DevicePhoneControlPort;
  readonly captureScreenFallback?: () => Promise<HeySovraContextCaptureOutput>;
  readonly fetchFn?: typeof fetch;
  readonly tempAttachmentDir?: string;
  readonly now?: () => number;
  readonly randomId?: () => string;
  readonly logger?: Pick<Logger, 'info' | 'warn' | 'debug'>;
};

export type DeviceActionResult = {
  readonly ok: boolean;
  readonly summary: string;
  readonly data?: Record<string, unknown>;
  readonly clientAction?: HeySovraClientAction;
  readonly imageAttachment?: PersistedImageAttachment;
};

export type PersistedImageAttachment = {
  readonly filePath: string;
  readonly mimeType: string;
  readonly dataBase64: string;
  readonly label?: string;
};

export type PreparedAttachmentsContext = {
  readonly textBlocks: readonly string[];
  readonly images: readonly PersistedImageAttachment[];
};

export type MacMediaVolumeAction =
  | 'up'
  | 'down'
  | 'set'
  | 'mute'
  | 'unmute'
  | 'play_pause'
  | 'next'
  | 'previous';

export type PhoneActionRequest = {
  readonly channel: HeySovraChannel;
  readonly action:
    | 'open_app'
    | 'dial_contact'
    | 'set_alarm'
    | 'set_timer'
    | 'navigate'
    | 'device_control'
    | 'read_notifications'
    | 'screenshot'
    | 'list_apps'
    | 'ui_tree';
  readonly params: Record<string, string | number | boolean>;
};

const MAC_APP_ALIASES: Readonly<Record<string, string>> = {
  chrome: 'Google Chrome',
  'google chrome': 'Google Chrome',
  safari: 'Safari',
  firefox: 'Firefox',
  arc: 'Arc',
  vscode: 'Visual Studio Code',
  'vs code': 'Visual Studio Code',
  code: 'Visual Studio Code',
  cursor: 'Cursor',
  spotify: 'Spotify',
  whatsapp: 'WhatsApp',
  telegram: 'Telegram',
  slack: 'Slack',
  discord: 'Discord',
  finder: 'Finder',
  notlar: 'Notes',
  notes: 'Notes',
  takvim: 'Calendar',
  calendar: 'Calendar',
  terminal: 'Terminal',
  iterm: 'iTerm',
  iterm2: 'iTerm',
  ayarlar: 'System Settings',
  'sistem ayarlari': 'System Settings',
  'system settings': 'System Settings',
  muzik: 'Music',
  music: 'Music',
  mesajlar: 'Messages',
  messages: 'Messages',
  mail: 'Mail',
  posta: 'Mail',
  hesapmakinesi: 'Calculator',
  'hesap makinesi': 'Calculator',
  calculator: 'Calculator',
  fotograflar: 'Photos',
  photos: 'Photos',
  preview: 'Preview',
  onizleme: 'Preview',
  xcode: 'Xcode',
  docker: 'Docker',
  figma: 'Figma',
  notion: 'Notion',
  obsidian: 'Obsidian',
  zoom: 'zoom.us',
  sovra: 'Orkestra',
  orkestra: 'Orkestra',
};

const SAFE_MAC_APP_NAME_RE = /^[A-Za-z0-9çğıöşüÇĞİÖŞÜ][A-Za-z0-9çğıöşüÇĞİÖŞÜ .+_&-]{0,63}$/u;

const ALLOWED_IMAGE_MIME_EXT: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
};

const defaultExecFile: DeviceExecFile = async (file, args, options) => {
  const result = await execFileAsync(file, [...args], {
    timeout: options?.timeout ?? 8_000,
    maxBuffer: options?.maxBuffer ?? 2 * 1024 * 1024,
  });
  return {
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  };
};

function foldAscii(raw: string): string {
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
    .replace(/\s+/g, ' ')
    .trim();
}

/** Sesli bilgisayar kontrolünde hedef makine: kullanıcının Mac'i veya evdeki Huawei Linux bilgisayarı. */
export type ComputerTarget = 'mac' | 'huawei' | 'tv';

/** Mac'teki `~/.ssh/config` içinde tanımlı Huawei SSH takma adı. */
export const HUAWEI_SSH_HOST = 'huawei';

/** Huawei'deki etkin GNOME (Wayland) masaüstü oturumuna komut göndermek için gereken ortam. */
export const HUAWEI_GUI_ENV =
  'export XDG_RUNTIME_DIR=/run/user/1000 WAYLAND_DISPLAY=wayland-0 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus;';

const YOUTUBE_VIDEO_ID_RE = /"videoId":"([A-Za-z0-9_-]{11})"/;
const SHELL_SAFE_URL_RE = /^https:\/\/[A-Za-z0-9:/?=&%._~+-]+$/;

/** "Huawei'den", "huaweide", "linux", "sunucuda" gibi ifadeleri hedefe çevirir; aksi halde Mac. */
export function normalizeComputerTarget(raw: string): ComputerTarget {
  const folded = foldAscii(raw);
  if (/(huawei|huavei|hauwei|huawey|linux|sunucu|server)/.test(folded)) return 'huawei';
  if (/\b(tv|televizyon\w*|tvde|tvden|tvyi)\b/.test(folded)) return 'tv';
  return 'mac';
}

/** YouTube arama sonuç sayfasındaki ilk video kimliğini çıkarır (API anahtarı gerekmez). */
export function parseFirstYoutubeVideoId(html: string): string | null {
  const match = YOUTUBE_VIDEO_ID_RE.exec(html);
  return match?.[1] ?? null;
}

/** Kabuğa tek tırnak içinde güvenle verilebilecek https adresi mi? */
export function isShellSafeHttpsUrl(url: string): boolean {
  return SHELL_SAFE_URL_RE.test(url) && url.length <= 512;
}

/** `encodeURIComponent` tek tırnak ve parantezleri kodlamaz; kabuk için onları da kodlar. */
function encodeQueryStrict(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * macOS uygulama adını doğrular ve Türkçe takma adları gerçek uygulama adlarına çevirir.
 * Yol ayırıcı, `..`, baştaki `-` veya kabuk meta karakteri taşıyan adlar reddedilir.
 */
export function resolveSafeMacAppName(rawName: string): string | null {
  const trimmed = rawName.trim();
  if (!trimmed || trimmed.length > 64) return null;
  if (/[\\/|`$;<>(){}[\]\n\r\t\0]/.test(trimmed) || trimmed.includes('..')) {
    return null;
  }
  const alias = MAC_APP_ALIASES[foldAscii(trimmed)];
  if (alias) return alias;
  if (!SAFE_MAC_APP_NAME_RE.test(trimmed)) return null;
  return trimmed;
}

/** Yalnızca `http://` ve `https://` adreslerine izin verir; tehlikeli şemaları reddeder. */
export function validateSafeHttpUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  return parsed.toString();
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function detectWeatherCity(query: string): string | null {
  const folded = foldAscii(query);
  if (!/\b(hava|sicaklik|derece|yagmur|kar|ruzgar|nem|weather)\b/.test(folded)) {
    return null;
  }
  const cleaned = folded
    .replace(
      /\b(hava|durumu|nasil|bugun|yarin|su|an|sicaklik|kac|derece|yagmur|var|mi|mu|weather|in|for|da|de|ta|te)\b/g,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();
  const city = cleaned
    .split(' ')
    .filter((token) => token.length >= 2)
    .slice(0, 3)
    .join(' ')
    .replace(/(?:da|de|ta|te|daki|deki|taki|teki)$/u, '')
    .trim();
  return city || 'Istanbul';
}

function isSafeBase64(data: string): boolean {
  return data.length > 0 && data.length <= HEY_SOVRA_MAX_ATTACHMENT_BASE64_CHARS && /^[A-Za-z0-9+/=\s]+$/.test(data);
}

/**
 * Mac kontrolleri, ekran/pano bağlam yakalama, Chrome sekme erişimi, telefon kontrolü ve
 * güvenli web araması için saf ve bağımlılık enjeksiyonlu eylem motoru.
 * Tüm yerel komutlar kabuk enjeksiyonuna kapalı `execFile` argüman dizileriyle yürütülür.
 */
export class HeySovraDeviceActions {
  private readonly platform: NodeJS.Platform;
  private readonly execFile: DeviceExecFile;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly randomId: () => string;
  private readonly tempDir: string;

  constructor(private readonly deps: DeviceActionsDeps = {}) {
    this.platform = deps.platform ?? process.platform;
    this.execFile = deps.execFile ?? defaultExecFile;
    this.fetchFn = deps.fetchFn ?? fetch;
    this.now = deps.now ?? Date.now;
    this.randomId = deps.randomId ?? randomUUID;
    this.tempDir = deps.tempAttachmentDir ?? DEFAULT_ATTACHMENT_TEMP_DIR;
  }

  private async ensureTempDir(): Promise<string> {
    try {
      await mkdir(this.tempDir, { recursive: true, mode: 0o700 });
      return this.tempDir;
    } catch {
      const fallback = join(tmpdir(), 'sovra-hey-attachments');
      await mkdir(fallback, { recursive: true, mode: 0o700 });
      return fallback;
    }
  }

  /** 10 dakikadan eski geçici ekran/görsel dosyalarını sessizce temizler. */
  async cleanupExpiredTempAttachments(ttlMs = ATTACHMENT_TEMP_TTL_MS): Promise<void> {
    const cutoff = this.now() - ttlMs;
    try {
      const entries = await readdir(this.tempDir);
      await Promise.all(
        entries.map(async (name) => {
          const full = join(this.tempDir, name);
          try {
            const info = await stat(full);
            if (info.isFile() && info.mtimeMs <= cutoff) {
              await unlink(full).catch(() => {});
            }
          } catch {
            // Dosya zaten silinmiş olabilir.
          }
        })
      );
    } catch {
      // Dizin henüz oluşturulmamış olabilir.
    }
  }

  /**
   * Gelen ekran görüntüsü / fotoğraf / pano eklerini güvenli biçimde hazırlar:
   * - Metin eklerini temiz bağlam satırlarına çevirir.
   * - Görsel eklerini `/tmp/sovra-hey-attachments/` altına kısa ömürlü dosya olarak kaydeder.
   */
  async prepareAttachmentsContext(
    attachments: readonly HeySovraAttachment[] | undefined
  ): Promise<PreparedAttachmentsContext> {
    if (!attachments || attachments.length === 0) {
      return { textBlocks: [], images: [] };
    }

    await this.cleanupExpiredTempAttachments();

    const textBlocks: string[] = [];
    const images: PersistedImageAttachment[] = [];

    for (const attachment of attachments.slice(0, 3)) {
      const label = attachment.label?.trim() || (attachment.kind === 'clipboard' ? 'Pano' : 'Ek');
      if (attachment.text?.trim()) {
        const clipped = attachment.text.trim().slice(0, HEY_SOVRA_MAX_ATTACHMENT_TEXT_CHARS);
        textBlocks.push(`[${label} (${attachment.kind})]:\n${clipped}`);
      }
      if (attachment.dataBase64 && isSafeBase64(attachment.dataBase64)) {
        const mimeLower = attachment.mimeType.trim().toLowerCase();
        const ext = ALLOWED_IMAGE_MIME_EXT[mimeLower];
        if (!ext) continue;
        const cleanBase64 = attachment.dataBase64.replace(/\s+/g, '');
        const bytes = Buffer.from(cleanBase64, 'base64');
        if (bytes.byteLength === 0 || bytes.byteLength > MAX_CAPTURE_RAW_BYTES) continue;

        try {
          const dir = await this.ensureTempDir();
          const filePath = join(dir, `${this.now()}-${this.randomId().slice(0, 8)}${ext}`);
          await writeFile(filePath, bytes, { mode: 0o600 });
          const cleanupTimer = setTimeout(() => {
            void unlink(filePath).catch(() => {});
          }, ATTACHMENT_TEMP_TTL_MS);
          cleanupTimer.unref();

          const normalizedMime = mimeLower === 'image/jpg' ? 'image/jpeg' : mimeLower;
          images.push({
            filePath,
            mimeType: normalizedMime,
            dataBase64: cleanBase64,
            ...(attachment.label ? { label: attachment.label } : {}),
          });
          textBlocks.push(`[Görsel eki: ${label}, dosya=${filePath}, tür=${normalizedMime}]`);
        } catch (error) {
          this.deps.logger?.warn('Hey Sovra ek görsel geçici dosyaya yazılamadı', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    return { textBlocks, images };
  }

  /** Masaüstü ekranını sessizce yakalar ve küçük boyutlu JPEG olarak döndürür. */
  async captureScreenContext(): Promise<HeySovraContextCaptureOutput> {
    if (this.platform !== 'darwin') {
      if (this.deps.captureScreenFallback) {
        return this.deps.captureScreenFallback();
      }
      return {
        ok: false,
        error: 'Ekran yakalama şu anda yalnızca macOS masaüstünde destekleniyor.',
      };
    }

    const dir = await this.ensureTempDir();
    const id = this.randomId().slice(0, 10);
    const rawPath = join(dir, `screen-raw-${id}.jpg`);
    const scaledPath = join(dir, `screen-scaled-${id}.jpg`);

    try {
      await this.execFile('screencapture', ['-x', '-t', 'jpg', rawPath], { timeout: 6_000 });
      let finalPath = rawPath;
      try {
        await this.execFile(
          'sips',
          ['-Z', '1280', '-s', 'formatOptions', '72', rawPath, '--out', scaledPath],
          { timeout: 6_000 }
        );
        finalPath = scaledPath;
      } catch {
        // sips kullanılamazsa ham JPEG dosyasıyla devam et.
      }

      const bytes = await readFile(finalPath);
      if (bytes.byteLength === 0) {
        return { ok: false, error: 'Ekran görüntüsü boş döndü.' };
      }
      if (bytes.byteLength > MAX_CAPTURE_RAW_BYTES) {
        return { ok: false, error: 'Ekran görüntüsü boyut sınırını aştı.' };
      }

      return {
        ok: true,
        attachment: {
          kind: 'screenshot',
          mimeType: 'image/jpeg',
          dataBase64: bytes.toString('base64'),
          label: 'Mac ekran görüntüsü',
        },
      };
    } catch (error) {
      if (this.deps.captureScreenFallback) {
        return this.deps.captureScreenFallback();
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: `Ekran görüntüsü alınamadı (Ekran Kaydı iznini kontrol edebilirsin): ${message}`,
      };
    } finally {
      await unlink(rawPath).catch(() => {});
      await unlink(scaledPath).catch(() => {});
    }
  }

  /** Masaüstü panosundaki metin veya görseli güvenli biçimde okur. */
  async readClipboardContext(): Promise<HeySovraContextCaptureOutput> {
    if (!this.deps.clipboard) {
      return {
        ok: false,
        error: 'Bu ortamda masaüstü panosuna erişilemiyor.',
      };
    }

    try {
      const text = this.deps.clipboard.readText().trim();
      if (text) {
        return {
          ok: true,
          attachment: {
            kind: 'clipboard',
            mimeType: 'text/plain',
            text: text.slice(0, HEY_SOVRA_MAX_ATTACHMENT_TEXT_CHARS),
            label: 'Pano metni',
          },
        };
      }
      const pngBase64 = this.deps.clipboard.readImagePngBase64?.();
      if (pngBase64 && pngBase64.length > 0 && pngBase64.length <= HEY_SOVRA_MAX_ATTACHMENT_BASE64_CHARS) {
        return {
          ok: true,
          attachment: {
            kind: 'clipboard',
            mimeType: 'image/png',
            dataBase64: pngBase64,
            label: 'Pano görseli',
          },
        };
      }
      return { ok: false, error: 'Pano şu an boş.' };
    } catch (error) {
      return {
        ok: false,
        error: `Pano okunamadı: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /** Bu Sovra örneği macOS üzerinde mi çalışıyor (Mac ekranı doğrudan yönetilebilir mi)? */
  isMacHost(): boolean {
    return this.platform === 'darwin';
  }

  /** YouTube'da aramayı yapıp ilk videonun izleme adresini bulur; bulunamazsa `null`. */
  async findYoutubeVideo(query: string): Promise<{ videoId: string; url: string } | null> {
    const q = query.replace(/\s+/g, ' ').trim();
    if (!q) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEB_LOOKUP_TIMEOUT_MS);
    try {
      const res = await this.fetchFn(
        `https://www.youtube.com/results?search_query=${encodeQueryStrict(q)}&hl=tr&gl=TR`,
        {
          signal: controller.signal,
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
            'Accept-Language': 'tr-TR,tr;q=0.9,en;q=0.8',
          },
        }
      );
      if (!res.ok) return null;
      const videoId = parseFirstYoutubeVideoId(await res.text());
      return videoId ? { videoId, url: `https://www.youtube.com/watch?v=${videoId}` } : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * "YouTube'dan X'i aç" komutu: ilk videoyu bulur ve hedef makinede açar (Mac'te Chrome,
   * Huawei'de Firefox). İstenirse oynatıcıyı tam ekrana alır.
   */
  async youtubePlay(input: {
    query: string;
    target: ComputerTarget;
    fullscreen?: boolean;
  }): Promise<DeviceActionResult> {
    const query = input.query.replace(/\s+/g, ' ').trim();
    if (!query) {
      return { ok: false, summary: "YouTube'da hangi videoyu açayım?" };
    }
    const fullscreen = input.fullscreen === true;
    const video = await this.findYoutubeVideo(query);
    const url = video
      ? `${video.url}&autoplay=1`
      : `https://www.youtube.com/results?search_query=${encodeQueryStrict(query)}`;
    const label = video ? `"${query}" videosunu` : `"${query}" için YouTube aramasını`;

    if (input.target === 'huawei') {
      if (!isShellSafeHttpsUrl(url)) {
        return { ok: false, summary: 'Bu video adresini Huawei’de güvenle açamadım.' };
      }
      const kiosk = fullscreen ? 'firefox --kiosk' : 'firefox --new-window';
      const script =
        `${HUAWEI_GUI_ENV} ` +
        `if pgrep -x firefox >/dev/null 2>&1; then nohup firefox --new-window '${url}' >/dev/null 2>&1 & ` +
        `else nohup ${kiosk} '${url}' >/dev/null 2>&1 & fi; sleep 1; echo ok`;
      const ran = await this.runOnHuawei(script, 20_000);
      if (!ran.ok) return { ok: false, summary: ran.summary };
      return {
        ok: true,
        summary: `${label} Huawei'nin ekranında açtım.`,
        data: { url, target: 'huawei', ...(video ? { videoId: video.videoId } : {}) },
      };
    }

    if (this.platform !== 'darwin') {
      return {
        ok: false,
        summary: "Mac'i şu an bu bilgisayardan yönetemiyorum; telefonun Mac'e bağlıyken tekrar söyle.",
      };
    }
    const opened = await this.chromeOpen(url);
    if (!opened.ok) return opened;
    let fullscreenDone = false;
    if (video && fullscreen) {
      fullscreenDone = await this.macVideoFullscreen();
    }
    return {
      ok: true,
      summary: `${label} Mac'te açtım${fullscreenDone ? ' ve tam ekran yaptım' : ''}.`,
      data: { url, target: 'mac', ...(video ? { videoId: video.videoId } : {}) },
    };
  }

  /** Mac'te öndeki Chrome sekmesindeki YouTube oynatıcısını "f" tuşuyla tam ekrana alır. */
  private async macVideoFullscreen(): Promise<boolean> {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    if (this.deps.chromeBridge) {
      try {
        const status = await this.deps.chromeBridge.getStatus();
        if (status.enabled && status.connected) {
          const res = await this.deps.chromeBridge.runTool('press_key', { key: 'f' });
          if (!res.isError) return true;
        }
      } catch {
        // AppleScript yedeğine düş.
      }
    }
    try {
      await this.execFile(
        'osascript',
        [
          '-e',
          'tell application "Google Chrome" to activate',
          '-e',
          'delay 0.4',
          '-e',
          'tell application "System Events" to keystroke "f"',
        ],
        { timeout: 6_000 }
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Huawei'de kabuk betiği çalıştırır: Sovra zaten Huawei'de (Linux) çalışıyorsa yerelde,
   * Mac'te çalışıyorsa SSH ile. Betik çağıran tarafından doğrulanmış sabit parçalardan oluşur.
   */
  async runOnHuawei(
    script: string,
    timeoutMs = 20_000
  ): Promise<{ ok: boolean; summary: string; stdout?: string }> {
    try {
      const { stdout } =
        this.platform === 'linux'
          ? await this.execFile('bash', ['-lc', script], { timeout: timeoutMs })
          : await this.execFile(
              'ssh',
              ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', HUAWEI_SSH_HOST, script],
              { timeout: timeoutMs }
            );
      return { ok: true, summary: 'ok', stdout };
    } catch (error) {
      return {
        ok: false,
        summary: `Huawei'ye ulaşamadım: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`,
      };
    }
  }

  /** macOS uygulamasını `open -a` ile kabuksuz ve güvenli biçimde açar. */
  async macOpenApp(appName: string): Promise<DeviceActionResult> {
    if (this.platform !== 'darwin') {
      return {
        ok: false,
        summary: 'Uygulama açma komutu yalnızca macOS bilgisayarında çalışır.',
      };
    }
    const resolved = resolveSafeMacAppName(appName);
    if (!resolved) {
      return {
        ok: false,
        summary: 'Geçerli bir macOS uygulama adı belirtilmedi.',
      };
    }
    try {
      await this.execFile('open', ['-a', resolved], { timeout: 6_000 });
      return {
        ok: true,
        summary: `${resolved} uygulaması açıldı.`,
        data: { appName: resolved },
      };
    } catch {
      return {
        ok: false,
        summary: `${resolved} uygulaması açılamadı; bu bilgisayarda kurulu olduğundan emin olabilirsin.`,
      };
    }
  }

  /** Güvenli `https://` veya `http://` adresini varsayılan tarayıcıda açar. */
  async macOpenUrl(rawUrl: string): Promise<DeviceActionResult> {
    const safeUrl = validateSafeHttpUrl(rawUrl);
    if (!safeUrl) {
      return {
        ok: false,
        summary: 'Yalnızca güvenli http veya https web adresleri açılabilir.',
      };
    }
    if (this.deps.openExternalUrl) {
      try {
        await this.deps.openExternalUrl(safeUrl);
        return {
          ok: true,
          summary: `${safeUrl} adresi tarayıcıda açıldı.`,
          data: { url: safeUrl },
        };
      } catch {
        return { ok: false, summary: 'Web adresi tarayıcıda açılamadı.' };
      }
    }
    if (this.platform === 'darwin') {
      try {
        await this.execFile('open', [safeUrl], { timeout: 6_000 });
        return {
          ok: true,
          summary: `${safeUrl} adresi tarayıcıda açıldı.`,
          data: { url: safeUrl },
        };
      } catch {
        return { ok: false, summary: 'Web adresi açılamadı.' };
      }
    }
    return {
      ok: false,
      summary: 'Bu ortamda tarayıcıda harici adres açma desteklenmiyor.',
    };
  }

  /** macOS ses düzeyi ve medya denetimini statik AppleScript ile güvenli yürütür. */
  async macMediaVolume(input: {
    action: MacMediaVolumeAction;
    level?: number;
  }): Promise<DeviceActionResult> {
    if (this.platform !== 'darwin') {
      return {
        ok: false,
        summary: 'Ses ve medya denetimi yalnızca macOS bilgisayarında çalışır.',
      };
    }

    let script: string;
    let summary: string;

    switch (input.action) {
      case 'mute':
        script = 'set volume with output muted';
        summary = 'Bilgisayar sesi kapatıldı.';
        break;
      case 'unmute':
        script = 'set volume without output muted';
        summary = 'Bilgisayar sesi yeniden açıldı.';
        break;
      case 'up':
        script =
          'set cur to output volume of (get volume settings)\nset nxt to cur + 15\nif nxt > 100 then set nxt to 100\nset volume output volume nxt without output muted';
        summary = 'Bilgisayar sesi yükseltildi.';
        break;
      case 'down':
        script =
          'set cur to output volume of (get volume settings)\nset nxt to cur - 15\nif nxt < 0 then set nxt to 0\nset volume output volume nxt';
        summary = 'Bilgisayar sesi kısıldı.';
        break;
      case 'set': {
        const clamped = Math.min(
          100,
          Math.max(0, Math.round(typeof input.level === 'number' && Number.isFinite(input.level) ? input.level : 50))
        );
        script = `set volume output volume ${clamped} without output muted`;
        summary = `Bilgisayar sesi yüzde ${clamped} olarak ayarlandı.`;
        break;
      }
      case 'play_pause':
        script = [
          'if application "Spotify" is running then',
          '  tell application "Spotify" to playpause',
          'else if application "Music" is running then',
          '  tell application "Music" to playpause',
          'end if',
        ].join('\n');
        summary = 'Medya oynatma durumu değiştirildi.';
        break;
      case 'next':
        script = [
          'if application "Spotify" is running then',
          '  tell application "Spotify" to next track',
          'else if application "Music" is running then',
          '  tell application "Music" to next track',
          'end if',
        ].join('\n');
        summary = 'Sonraki parçaya geçildi.';
        break;
      case 'previous':
        script = [
          'if application "Spotify" is running then',
          '  tell application "Spotify" to previous track',
          'else if application "Music" is running then',
          '  tell application "Music" to previous track',
          'end if',
        ].join('\n');
        summary = 'Önceki parçaya dönüldü.';
        break;
    }

    try {
      await this.execFile('osascript', ['-e', script], { timeout: 5_000 });
      return { ok: true, summary };
    } catch {
      return {
        ok: false,
        summary: 'macOS ses veya medya denetimi şu an yürütülemedi.',
      };
    }
  }

  /** Pano metnini okuyup özetler. */
  async macClipboardRead(): Promise<DeviceActionResult> {
    const result = await this.readClipboardContext();
    if (!result.ok || !result.attachment) {
      return { ok: false, summary: result.error ?? 'Pano okunamadı.' };
    }
    if (result.attachment.text) {
      const preview = result.attachment.text.slice(0, 4000);
      return {
        ok: true,
        summary: `Panoda şu metin var:\n${preview}`,
        data: { text: preview },
      };
    }
    return {
      ok: true,
      summary: 'Panoda metin yerine bir görsel bulunuyor.',
      data: { kind: 'image' },
    };
  }

  /** Bağlı Chrome köprüsünden açık sekmeleri listeler. */
  async chromeTabs(): Promise<DeviceActionResult> {
    if (!this.deps.chromeBridge) {
      return {
        ok: false,
        summary: 'Chrome köprüsü şu an kullanılamıyor.',
      };
    }
    try {
      const status = await this.deps.chromeBridge.getStatus();
      if (!status.enabled || !status.connected) {
        return {
          ok: false,
          summary:
            'Chrome uzantısı şu an bağlı değil. Chrome tarayıcısında Sovra uzantısının açık olduğundan emin olabilirsin.',
        };
      }
      const res = await this.deps.chromeBridge.runTool('tabs_list', {});
      const text = res.content
        .map((item) => item.text ?? '')
        .filter(Boolean)
        .join('\n')
        .trim();
      if (res.isError || !text) {
        return {
          ok: false,
          summary: text || 'Chrome sekmeleri alınamadı.',
        };
      }
      return {
        ok: true,
        summary: text.slice(0, 3_000),
      };
    } catch {
      return {
        ok: false,
        summary: 'Chrome sekmeleri okunurken bir hata oluştu.',
      };
    }
  }

  /** Chrome köprüsünde yeni sekme açar; uzantı bağlı değilse güvenli tarayıcı açmaya düşer. */
  async chromeOpen(rawUrl: string): Promise<DeviceActionResult> {
    const safeUrl = validateSafeHttpUrl(rawUrl);
    if (!safeUrl) {
      return {
        ok: false,
        summary: 'Yalnızca güvenli http veya https web adresleri açılabilir.',
      };
    }
    if (this.deps.chromeBridge) {
      try {
        const status = await this.deps.chromeBridge.getStatus();
        if (status.enabled && status.connected) {
          const res = await this.deps.chromeBridge.runTool('tab_create', {
            url: safeUrl,
            active: true,
          });
          if (!res.isError) {
            return {
              ok: true,
              summary: `${safeUrl} adresi Chrome sekmesinde açıldı.`,
              data: { url: safeUrl },
            };
          }
        }
      } catch {
        // Harici tarayıcı yedeğine düş.
      }
    }
    return this.macOpenUrl(safeUrl);
  }

  /**
   * Telefon kontrol eylemi:
   * - `channel === 'mobile'` ise yerel Android istemcisinin sıfır gecikmeyle çalıştırması için
   *   tipli `clientAction` döndürür.
   * - `channel === 'desktop'` ise bağlı Android cihazına `PhoneControlHub` üzerinden komut yollar.
   */
  async phoneAction(input: PhoneActionRequest): Promise<DeviceActionResult> {
    if (input.channel === 'mobile') {
      const clientAction = buildMobileClientAction(input.action, input.params);
      if (!clientAction) {
        return {
          ok: false,
          summary: 'Bu telefon komutu için gerekli bilgi eksik görünüyor.',
        };
      }
      return {
        ok: true,
        summary: describeMobileClientAction(clientAction),
        clientAction,
      };
    }

    // Masaüstü kanalından bağlı Android telefon kontrolü
    if (!this.deps.phoneControl) {
      return {
        ok: false,
        summary: 'Telefon kontrol servisi bu bilgisayarda etkin değil.',
      };
    }
    const device = this.deps.phoneControl.pickDevice();
    if (!device) {
      return {
        ok: false,
        summary:
          'Bağlı bir Android telefon bulunamadı. Telefonunda Sovra uygulamasını açıp Telefon kontrolünü etkinleştirirsen yapabilirim.',
      };
    }

    try {
      if (input.action === 'open_app') {
        const appTarget = firstNonEmptyString(
          input.params,
          'app',
          'appName',
          'name',
          'package',
          'target'
        );
        if (!appTarget) {
          return { ok: false, summary: 'Telefonda hangi uygulamayı açmamı istediğini söyler misin?' };
        }
        const outcome = await this.deps.phoneControl.execute(device.deviceId, 'open_app', {
          package: appTarget,
        });
        return outcome.ok
          ? { ok: true, summary: `Telefonda ${appTarget} uygulaması açıldı.` }
          : { ok: false, summary: `Telefonda uygulama açılamadı: ${outcome.error}` };
      }

      if (input.action === 'list_apps') {
        const outcome = await this.deps.phoneControl.execute(device.deviceId, 'list_apps', {});
        return outcome.ok
          ? { ok: true, summary: (outcome.text ?? 'Uygulama listesi alındı.').slice(0, 2_500) }
          : { ok: false, summary: `Telefon uygulamaları alınamadı: ${outcome.error}` };
      }

      if (input.action === 'ui_tree') {
        const outcome = await this.deps.phoneControl.execute(device.deviceId, 'ui_tree', {});
        return outcome.ok
          ? { ok: true, summary: (outcome.text ?? 'Telefon ekran yapısı okundu.').slice(0, 3_000) }
          : { ok: false, summary: `Telefon ekran yapısı okunamadı: ${outcome.error}` };
      }

      if (input.action === 'screenshot') {
        const outcome = await this.deps.phoneControl.execute(device.deviceId, 'screenshot', {});
        if (!outcome.ok || !outcome.image) {
          return {
            ok: false,
            summary: outcome.ok
              ? 'Telefon ekran görüntüsü boş döndü.'
              : `Telefon ekran görüntüsü alınamadı: ${outcome.error}`,
          };
        }
        const prepared = await this.prepareAttachmentsContext([
          {
            kind: 'screenshot',
            mimeType: outcome.image.mimeType,
            dataBase64: outcome.image.data,
            label: 'Android telefon ekran görüntüsü',
          },
        ]);
        const imageAttachment = prepared.images[0];
        return {
          ok: true,
          summary: 'Telefon ekran görüntüsü alındı.',
          ...(imageAttachment ? { imageAttachment } : {}),
        };
      }

      return {
        ok: false,
        summary:
          'Bu eylem doğrudan telefondan seslendiğinde yerel olarak çalışır; masaüstünden uygulama açma, liste, ekran görüntüsü ve arayüz okuma desteklenir.',
      };
    } catch (error) {
      return {
        ok: false,
        summary: `Telefon komutu çalıştırılamadı: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * Güncel hava durumu veya genel hızlı bilgi araması için hafif, zaman aşımlı web sorgusu.
   * Güvenlik denetimi veya CAPTCHA asla aşılmaya çalışılmaz.
   */
  async webLookup(rawQuery: string): Promise<DeviceActionResult> {
    const query = rawQuery.trim().slice(0, 240);
    if (!query) {
      return { ok: false, summary: 'Aranacak konu belirtilmedi.' };
    }

    const weatherCity = detectWeatherCity(query);
    if (weatherCity) {
      try {
        const url = `https://wttr.in/${encodeURIComponent(weatherCity)}?format=j1&lang=tr`;
        const response = await this.fetchFn(url, {
          headers: { 'User-Agent': 'Orkestra-HeySovra/1.0' },
          signal: AbortSignal.timeout(WEB_LOOKUP_TIMEOUT_MS),
        });
        if (response.ok) {
          const json = (await response.json()) as {
            current_condition?: Array<{
              temp_C?: string;
              FeelsLikeC?: string;
              humidity?: string;
              lang_tr?: Array<{ value?: string }>;
              weatherDesc?: Array<{ value?: string }>;
            }>;
          };
          const current = json.current_condition?.[0];
          if (current?.temp_C) {
            const desc =
              current.lang_tr?.[0]?.value?.trim() ||
              current.weatherDesc?.[0]?.value?.trim() ||
              '';
            const feels = current.FeelsLikeC ? `, hissedilen ${current.FeelsLikeC} derece` : '';
            const humidity = current.humidity ? `, nem yüzde ${current.humidity}` : '';
            return {
              ok: true,
              summary: `${weatherCity} için güncel hava: ${current.temp_C} derece${feels}${desc ? `, ${desc}` : ''}${humidity}.`,
            };
          }
        }
      } catch {
        // Hava durumu alınamazsa genel anlık aramaya düş.
      }
    }

    try {
      const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
      const response = await this.fetchFn(url, {
        headers: { 'User-Agent': 'Orkestra-HeySovra/1.0' },
        signal: AbortSignal.timeout(WEB_LOOKUP_TIMEOUT_MS),
      });
      if (!response.ok) {
        return { ok: false, summary: 'Web araması şu an yanıt vermedi.' };
      }
      const data = (await response.json()) as {
        Heading?: string;
        AbstractText?: string;
        Answer?: string;
        Definition?: string;
        RelatedTopics?: Array<{ Text?: string }>;
      };

      const parts: string[] = [];
      if (data.Answer?.trim()) parts.push(stripHtmlTags(data.Answer));
      if (data.AbstractText?.trim()) parts.push(stripHtmlTags(data.AbstractText));
      if (data.Definition?.trim() && parts.length === 0) parts.push(stripHtmlTags(data.Definition));
      if (parts.length === 0 && Array.isArray(data.RelatedTopics)) {
        for (const topic of data.RelatedTopics.slice(0, 3)) {
          if (topic?.Text?.trim()) {
            parts.push(stripHtmlTags(topic.Text));
          }
        }
      }

      const combined = parts.join(' ').trim().slice(0, MAX_WEB_LOOKUP_CHARS);
      if (!combined) {
        return {
          ok: false,
          summary: `"${query}" için hızlı web özeti bulunamadı.`,
        };
      }
      return {
        ok: true,
        summary: data.Heading ? `${data.Heading}: ${combined}` : combined,
      };
    } catch {
      return {
        ok: false,
        summary: 'Web araması zaman aşımına uğradı veya bağlantı kurulamadı.',
      };
    }
  }
}

function firstNonEmptyString(
  params: Record<string, string | number | boolean>,
  ...keys: string[]
): string {
  for (const key of keys) {
    const val = params[key];
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      return String(val);
    }
  }
  return '';
}

function readPositiveNumber(
  params: Record<string, string | number | boolean>,
  ...keys: string[]
): number | null {
  for (const key of keys) {
    const val = params[key];
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      return val;
    }
    if (typeof val === 'string' && val.trim()) {
      const parsed = Number(val.trim().replace(',', '.'));
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return null;
}

function normalizeMinuteTimer(totalSeconds: number): { seconds: number; minutes?: number } {
  const rounded = Math.round(totalSeconds);
  if (rounded > 0 && rounded % 60 === 0) {
    return { seconds: rounded, minutes: rounded / 60 };
  }
  return { seconds: rounded };
}

function parseTimerDuration(
  params: Record<string, string | number | boolean>
): { seconds: number; minutes?: number } | null {
  const rawSeconds = readPositiveNumber(params, 'seconds', 'durationSeconds');
  const rawMinutes = readPositiveNumber(params, 'minutes');

  if (rawSeconds !== null && rawMinutes !== null) {
    const totalSeconds =
      rawSeconds < 60 && rawMinutes >= 1
        ? Math.round(rawMinutes * 60 + rawSeconds)
        : Math.round(rawSeconds);
    return normalizeMinuteTimer(totalSeconds);
  }
  if (rawSeconds !== null) {
    return { seconds: Math.round(rawSeconds) };
  }
  if (rawMinutes !== null) {
    return normalizeMinuteTimer(rawMinutes * 60);
  }

  const rawDuration = params.duration;
  if (typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration > 0) {
    return { seconds: Math.round(rawDuration) };
  }
  if (typeof rawDuration === 'string' && rawDuration.trim()) {
    const clean = rawDuration.trim();
    const compoundMatch = clean.match(
      /^(\d+(?:[.,]\d+)?)\s*(?:dk|dakika|m|min|mins|minute|minutes)\s*(?:ve\s+)?(\d+(?:[.,]\d+)?)\s*(?:sn|saniye|s|sec|secs|second|seconds)$/i
    );
    if (compoundMatch) {
      const mins = Number(compoundMatch[1]!.replace(',', '.'));
      const secs = Number(compoundMatch[2]!.replace(',', '.'));
      if (Number.isFinite(mins) && Number.isFinite(secs) && mins >= 0 && secs >= 0 && mins * 60 + secs > 0) {
        return normalizeMinuteTimer(mins * 60 + secs);
      }
    }
    const minMatch = clean.match(/^(\d+(?:[.,]\d+)?)\s*(?:dk|dakika|m|min|mins|minute|minutes)$/i);
    if (minMatch) {
      const mins = Number(minMatch[1]!.replace(',', '.'));
      if (Number.isFinite(mins) && mins > 0) {
        return normalizeMinuteTimer(mins * 60);
      }
    }
    const secMatch = clean.match(/^(\d+(?:[.,]\d+)?)\s*(?:sn|saniye|s|sec|secs|second|seconds)?$/i);
    if (secMatch) {
      const secs = Number(secMatch[1]!.replace(',', '.'));
      if (Number.isFinite(secs) && secs > 0) {
        return { seconds: Math.round(secs) };
      }
    }
  }
  return null;
}

function buildMobileClientAction(
  action: PhoneActionRequest['action'],
  params: Record<string, string | number | boolean>
): HeySovraClientAction | null {
  switch (action) {
    case 'open_app': {
      const appName = firstNonEmptyString(params, 'app', 'appName', 'name', 'package', 'target');
      if (!appName) return null;
      return { type: 'open_app', params: { app: appName, appName } };
    }
    case 'dial_contact': {
      const target = firstNonEmptyString(params, 'target', 'contact', 'name', 'phone', 'number');
      if (!target) return null;
      const explicitPhone = firstNonEmptyString(params, 'phone', 'number');
      const phoneCandidate = explicitPhone || target;
      const isNumericPhone =
        /^[+\d][\d\s().-]{2,}$/.test(phoneCandidate) && /\d{3,}/.test(phoneCandidate);
      return {
        type: 'dial_contact',
        params: {
          target,
          contact: target,
          ...(isNumericPhone ? { phone: phoneCandidate } : {}),
        },
      };
    }
    case 'set_alarm': {
      const hour = Number(params.hour);
      const minute = Number(params.minute ?? 0);
      if (!Number.isFinite(hour) || hour < 0 || hour > 23) return null;
      const clampedMin = Number.isFinite(minute) ? Math.min(59, Math.max(0, Math.round(minute))) : 0;
      const label = typeof params.label === 'string' && params.label.trim() ? params.label.trim() : '';
      return {
        type: 'set_alarm',
        params: {
          hour: Math.round(hour),
          minute: clampedMin,
          ...(label ? { label } : {}),
        },
      };
    }
    case 'set_timer': {
      const parsed = parseTimerDuration(params);
      if (!parsed || parsed.seconds <= 0) return null;
      const label = typeof params.label === 'string' && params.label.trim() ? params.label.trim() : '';
      const exactWholeMinutes =
        parsed.minutes !== undefined && parsed.seconds % 60 === 0
          ? parsed.seconds / 60
          : undefined;
      return {
        type: 'set_timer',
        params: {
          seconds: parsed.seconds,
          ...(exactWholeMinutes !== undefined ? { minutes: exactWholeMinutes } : {}),
          ...(label ? { label } : {}),
        },
      };
    }
    case 'navigate': {
      const destination = firstNonEmptyString(params, 'destination', 'address', 'query');
      if (!destination) return null;
      return { type: 'navigate', params: { destination } };
    }
    case 'device_control': {
      const setting = firstNonEmptyString(params, 'control', 'setting', 'command', 'action');
      if (!setting) return null;
      const explicitAction = firstNonEmptyString(params, 'action');
      const rawValue =
        params.value !== undefined
          ? params.value
          : params.state !== undefined
            ? params.state
            : params.level !== undefined
              ? params.level
              : params.enabled !== undefined
                ? params.enabled
                : explicitAction && explicitAction !== setting
                  ? explicitAction
                  : true;
      const normalizedValue =
        typeof rawValue === 'string' || typeof rawValue === 'number' || typeof rawValue === 'boolean'
          ? rawValue
          : String(rawValue);
      return {
        type: 'device_control',
        params: {
          setting,
          control: setting,
          value: normalizedValue,
          ...(explicitAction ? { action: explicitAction } : {}),
        },
      };
    }
    case 'read_notifications':
      return { type: 'read_notifications', params: {} };
    default:
      return null;
  }
}

function describeMobileClientAction(action: HeySovraClientAction): string {
  switch (action.type) {
    case 'open_app':
      return `${String(action.params.appName ?? action.params.app ?? 'Uygulama')} açılıyor.`;
    case 'dial_contact':
      return `${String(action.params.target ?? action.params.contact ?? 'Kişi')} aranıyor.`;
    case 'set_alarm': {
      const h = String(action.params.hour ?? 0).padStart(2, '0');
      const m = String(action.params.minute ?? 0).padStart(2, '0');
      return `Saat ${h}:${m} için alarm kuruluyor.`;
    }
    case 'set_timer': {
      const secs = Number(action.params.seconds ?? 0);
      if (secs >= 60) {
        const mins = Math.floor(secs / 60);
        const remSecs = secs % 60;
        return remSecs > 0
          ? `${mins} dakika ${remSecs} saniyelik zamanlayıcı başlatılıyor.`
          : `${mins} dakikalık zamanlayıcı başlatılıyor.`;
      }
      return `${secs} saniyelik zamanlayıcı başlatılıyor.`;
    }
    case 'navigate':
      return `${String(action.params.destination ?? 'Hedef')} için navigasyon açılıyor.`;
    case 'device_control':
      return 'Telefon ayarı güncelleniyor.';
    case 'read_notifications':
      return 'Telefon bildirimleri okunuyor.';
  }
}
