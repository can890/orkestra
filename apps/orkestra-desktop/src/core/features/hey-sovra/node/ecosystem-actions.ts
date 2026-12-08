import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Logger } from '@orkestra/shared/logger';
import type { HeySovraAtlasPort } from './hey-sovra-atlas';

export type EcosystemExecResult = {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly notFound?: boolean;
  readonly timedOut?: boolean;
};

export type EcosystemExecFile = (
  file: string,
  args: readonly string[],
  options?: { readonly timeoutMs?: number; readonly maxBuffer?: number }
) => Promise<EcosystemExecResult>;

export type EcosystemActionResult = {
  readonly ok: boolean;
  readonly summary: string;
  readonly data?: Record<string, unknown>;
};

export type TvControlAction =
  | 'health'
  | 'power_on'
  | 'power_off'
  | 'open_app'
  | 'volume_up'
  | 'volume_down'
  | 'mute'
  | 'play_pause'
  | 'home'
  | 'back';

export type TvControlRequest = {
  readonly action: TvControlAction;
  readonly app?: string;
};

export type SystemCockpitTarget = 'all' | 'huawei' | 'cansellerai' | 'dropnio' | 'merce' | 'hermes';

export type GmailTriageRequest = {
  readonly query?: string;
  readonly limit?: number;
};

export type DriveFindRequest = {
  readonly query: string;
  readonly limit?: number;
};

export type MediaGenerateKind = 'image' | 'music' | 'video';

export type MediaGenerateRequest = {
  readonly kind: MediaGenerateKind;
  readonly prompt: string;
  readonly aspect?: string;
  readonly title?: string;
  readonly instrumental?: boolean;
  readonly model?: string;
};

export type HermesBridgeRequest = {
  readonly mode: 'status' | 'forward_note';
  readonly text?: string;
};

export type EcosystemActionsDeps = {
  readonly platform?: NodeJS.Platform;
  readonly execFile?: EcosystemExecFile;
  readonly fetchFn?: typeof fetch;
  readonly resolveBinary?: (name: string) => string | null;
  readonly atlas?: HeySovraAtlasPort;
  readonly isAtlasAccessEnabled?: () => boolean | Promise<boolean>;
  readonly tvKopruUrl?: string;
  readonly tvBekciUrl?: string;
  readonly tvAdbTarget?: string;
  readonly dropnioUrl?: string;
  readonly merceHealthUrl?: string;
  readonly canselleraiHealthUrl?: string;
  readonly hermesForwardUrl?: string;
  readonly huaweiSshHost?: string;
  readonly mediaOutputDir?: string;
  readonly ensureDir?: (dir: string) => Promise<void>;
  readonly now?: () => number;
  readonly logger?: Pick<Logger, 'info' | 'warn' | 'debug'>;
};

export const DEFAULT_TV_KOPRU_URL = 'http://127.0.0.1:18765';
export const DEFAULT_TV_BEKCI_URL = 'http://192.168.1.172:9093';
export const DEFAULT_TV_ADB_TARGET = '192.168.1.172:5555';
export const DEFAULT_DROPNIO_URL = 'http://127.0.0.1:5100/';
const DEFAULT_HUAWEI_SSH_HOST = 'huawei';

const TV_TIMEOUT_MS = 2_500;
const COCKPIT_HTTP_TIMEOUT_MS = 2_000;
const COCKPIT_SSH_TIMEOUT_MS = 3_000;
const GMAIL_TIMEOUT_MS = 8_000;
const CALENDAR_TIMEOUT_MS = 5_000;
const DRIVE_TIMEOUT_MS = 6_000;
const MEDIA_IMAGE_TIMEOUT_MS = 90_000;
const MEDIA_VIDEO_TIMEOUT_MS = 180_000;
const HERMES_STATUS_TIMEOUT_MS = 3_000;
const HERMES_FORWARD_TIMEOUT_MS = 15_000;

const HUAWEI_WATCHED_SERVICES = [
  'cansellerai',
  'sovra-headless',
  'sovra-tunnel',
  'hermes-gateway',
  'tv-kopru',
  'merce-gflow-bridge',
] as const;

// Sabit salt-okunur Huawei sağlık yoklaması — kullanıcı girdisi asla eklenmez.
const HUAWEI_READONLY_COCKPIT_PROBE =
  "df -P -h / | tail -n 1; echo ---MEM---; free -m | awk '/Mem:/{print $3\"/\"$2}'; echo ---SVC---; for s in cansellerai sovra-headless sovra-tunnel hermes-gateway tv-kopru merce-gflow-bridge; do printf '%s=%s\\n' \"$s\" \"$(systemctl --user is-active \"$s\" 2>/dev/null || echo inactive)\"; done";

// Sabit salt-okunur Hermes & huawei-nobetci durum yoklaması — sır dosyası okunmaz.
const HUAWEI_READONLY_HERMES_PROBE =
  "printf 'hermes-gateway=%s\\n' \"$(systemctl --user is-active hermes-gateway 2>/dev/null || echo inactive)\"; printf 'huawei-nobetci=%s\\n' \"$(systemctl --user is-active huawei-nobetci 2>/dev/null || echo inactive)\"; journalctl --user -u huawei-nobetci -n 3 --no-pager -o cat 2>/dev/null | tail -n 3 || true";

const ALLOWED_ASPECT_RATIOS = new Set(['16:9', '9:16', '1:1', '4:3', '3:4']);
const SAFE_VIDEO_MODELS = new Set(['omni-flash', 'omni-1.2-flash', 'veo3-lite', 'veo-3.1-lite']);

type TvAppMapping = {
  readonly displayName: string;
  readonly canonicalKey: string;
  readonly packageName: string;
};

const TV_APP_MAPPINGS: Readonly<Record<string, TvAppMapping>> = {
  youtube: {
    displayName: 'YouTube',
    canonicalKey: 'youtube',
    packageName: 'com.google.android.youtube.tv',
  },
  yt: {
    displayName: 'YouTube',
    canonicalKey: 'youtube',
    packageName: 'com.google.android.youtube.tv',
  },
  netflix: {
    displayName: 'Netflix',
    canonicalKey: 'netflix',
    packageName: 'com.netflix.ninja',
  },
  prime: {
    displayName: 'Prime Video',
    canonicalKey: 'prime',
    packageName: 'com.amazon.amazonvideo.livingroom',
  },
  'prime video': {
    displayName: 'Prime Video',
    canonicalKey: 'prime',
    packageName: 'com.amazon.amazonvideo.livingroom',
  },
  'amazon prime': {
    displayName: 'Prime Video',
    canonicalKey: 'prime',
    packageName: 'com.amazon.amazonvideo.livingroom',
  },
  disney: {
    displayName: 'Disney+',
    canonicalKey: 'disney',
    packageName: 'com.disney.disneyplus',
  },
  'disney+': {
    displayName: 'Disney+',
    canonicalKey: 'disney',
    packageName: 'com.disney.disneyplus',
  },
  'disney plus': {
    displayName: 'Disney+',
    canonicalKey: 'disney',
    packageName: 'com.disney.disneyplus',
  },
  spotify: {
    displayName: 'Spotify',
    canonicalKey: 'spotify',
    packageName: 'com.spotify.tv.android',
  },
  exxen: {
    displayName: 'Exxen',
    canonicalKey: 'exxen',
    packageName: 'com.exxen.android.tv',
  },
  tod: {
    displayName: 'TOD',
    canonicalKey: 'tod',
    packageName: 'com.digiturk.tod.tv',
  },
  'tod tv': {
    displayName: 'TOD',
    canonicalKey: 'tod',
    packageName: 'com.digiturk.tod.tv',
  },
  bein: {
    displayName: 'beIN CONNECT',
    canonicalKey: 'bein',
    packageName: 'com.digiturk.beinconnect.tv',
  },
  'bein connect': {
    displayName: 'beIN CONNECT',
    canonicalKey: 'bein',
    packageName: 'com.digiturk.beinconnect.tv',
  },
  'bein sports': {
    displayName: 'beIN CONNECT',
    canonicalKey: 'bein',
    packageName: 'com.digiturk.beinconnect.tv',
  },
};

const TV_KEYCODE_MAP: Readonly<
  Record<Exclude<TvControlAction, 'health' | 'power_on' | 'open_app'>, { keycode: string; labelTr: string }>
> = {
  power_off: { keycode: 'KEYCODE_SLEEP', labelTr: 'Televizyon uyku moduna alındı.' },
  volume_up: { keycode: 'KEYCODE_VOLUME_UP', labelTr: 'Televizyon sesi yükseltildi.' },
  volume_down: { keycode: 'KEYCODE_VOLUME_DOWN', labelTr: 'Televizyon sesi kısıldı.' },
  mute: { keycode: 'KEYCODE_VOLUME_MUTE', labelTr: 'Televizyon sessize alındı veya sesi açıldı.' },
  play_pause: { keycode: 'KEYCODE_MEDIA_PLAY_PAUSE', labelTr: 'Televizyonda oynatma durumu değiştirildi.' },
  home: { keycode: 'KEYCODE_HOME', labelTr: 'Televizyon ana ekranına dönüldü.' },
  back: { keycode: 'KEYCODE_BACK', labelTr: 'Televizyonda geri tuşuna basıldı.' },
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

function sanitizeSingleLine(raw: string, maxChars: number): string {
  return raw
    .replace(/[\0\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

function isSafeHttpEndpoint(raw: string | undefined): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || trimmed.length > 512) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultResolveBinary(name: string): string | null {
  const home = homedir();
  const pathDirs = (process.env.PATH ?? '').split(':').filter(Boolean);
  const dirs = [
    ...new Set([
      join(home, '.local', 'bin'),
      ...pathDirs,
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      join(home, 'Library', 'Android', 'sdk', 'platform-tools'),
    ]),
  ];
  for (const dir of dirs) {
    const candidate = join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

const defaultExecFile: EcosystemExecFile = (file, args, options) =>
  new Promise<EcosystemExecResult>((resolve) => {
    execFile(
      file,
      [...args],
      {
        timeout: options?.timeoutMs ?? 8_000,
        maxBuffer: options?.maxBuffer ?? 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const out = String(stdout ?? '');
        const errText = String(stderr ?? '');
        if (!error) {
          resolve({ ok: true, stdout: out, stderr: errText, exitCode: 0 });
          return;
        }
        const errObj = error as NodeJS.ErrnoException & { killed?: boolean; code?: string | number };
        const notFound = errObj.code === 'ENOENT';
        const timedOut = Boolean(errObj.killed) || errObj.code === 'ETIMEDOUT';
        const exitCode = typeof errObj.code === 'number' ? errObj.code : null;
        resolve({
          ok: false,
          stdout: out,
          stderr: errText || error.message,
          exitCode,
          notFound,
          timedOut,
        });
      }
    );
  });

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<{ ok: boolean; status: number; text: string } | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();
  try {
    const response = await fetchFn(url, { ...init, signal: controller.signal });
    const text = await response.text().catch(() => '');
    return { ok: response.ok, status: response.status, text };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Türkçe/İngilizce uygulama adlarını Android TV paket adlarıyla eşler. */
export function resolveTvAppTarget(rawApp: string): TvAppMapping | null {
  const folded = foldAscii(rawApp);
  if (!folded) return null;
  const direct = TV_APP_MAPPINGS[folded];
  if (direct) return direct;
  for (const [alias, mapping] of Object.entries(TV_APP_MAPPINGS)) {
    if (folded.includes(alias)) return mapping;
  }
  return null;
}

type HuaweiVitalsSnapshot = {
  readonly reachable: boolean;
  readonly diskPercent: string | null;
  readonly ramUsedMb: number | null;
  readonly ramTotalMb: number | null;
  readonly services: Readonly<Record<string, string>>;
};

function parseDiskPercent(dfOutput: string): string | null {
  const match = dfOutput.match(/(\d{1,3})%/);
  return match?.[1] ? match[1] : null;
}

function parseRamPair(raw: string): { used: number; total: number } | null {
  const slashMatch = raw.match(/(\d+)\s*\/\s*(\d+)/);
  if (slashMatch?.[1] && slashMatch[2]) {
    return { used: Number(slashMatch[1]), total: Number(slashMatch[2]) };
  }
  const memLine = raw
    .split(/\r?\n/)
    .find((line) => /^Mem:/i.test(line.trim()));
  if (memLine) {
    const cols = memLine.trim().split(/\s+/);
    const total = Number(cols[1]);
    const used = Number(cols[2]);
    if (Number.isFinite(total) && Number.isFinite(used) && total > 0) {
      return { used, total };
    }
  }
  return null;
}

function parseSshCockpitOutput(raw: string): HuaweiVitalsSnapshot {
  const [dfPart = '', afterMem = ''] = raw.split('---MEM---');
  const [memPart = '', svcPart = ''] = afterMem.split('---SVC---');
  const diskPercent = parseDiskPercent(dfPart);
  const ram = parseRamPair(memPart);
  const services: Record<string, string> = {};
  for (const line of svcPart.split(/\r?\n/)) {
    const trimmed = line.trim();
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    const state = trimmed.slice(eqIdx + 1).trim();
    if (name && state) {
      services[name] = state;
    }
  }
  return {
    reachable: Boolean(diskPercent || ram || Object.keys(services).length > 0),
    diskPercent,
    ramUsedMb: ram?.used ?? null,
    ramTotalMb: ram?.total ?? null,
    services,
  };
}

function formatRamGb(usedMb: number, totalMb: number): string {
  const usedGb = (usedMb / 1024).toFixed(1);
  const totalGb = (totalMb / 1024).toFixed(1);
  return `${usedGb}/${totalGb} GB`;
}

function isServiceUp(state: string | undefined): boolean {
  return state === 'active' || state === 'activating';
}

function formatServiceDisplayName(unit: string): string {
  switch (unit) {
    case 'cansellerai':
      return 'Can SellerAI';
    case 'sovra-headless':
      return 'Sovra Headless';
    case 'sovra-tunnel':
      return 'Sovra Tünel';
    case 'hermes-gateway':
      return 'Hermes';
    case 'tv-kopru':
      return 'TV Köprüsü';
    case 'merce-gflow-bridge':
      return 'Merce köprüsü';
    default:
      return unit;
  }
}

function parseGmailSearchLines(stdout: string, maxItems: number): string[] {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0 && !/^[-=]{3,}$/.test(l));
  return lines.slice(0, maxItems);
}

/**
 * Selim'in tam ekosistem süper bağlayıcıları:
 * - Atlas yazma (kart / gelen kutusu), açık konu ekle/kapat, iş devri, Rüya sohbet araması
 * - TV Kontrol (tv-kopru / TV Bekçi / ADB yedekli sesli kumanda)
 * - Canlı İş & Huawei Sunucu Kokpiti (salt okunur 2-3 sn yoklama)
 * - Gmail, Takvim ve Google Drive okuma/triyaj
 * - Ücretsiz Google Flow Nano Banana & Flow Music stüdyosu (`gflow-sessiz`)
 * - Hermes / Telegram köprüsü (durum + güvenlik onaylı not iletme)
 */
export class HeySovraEcosystemActions {
  private readonly platform: NodeJS.Platform;
  private readonly execFile: EcosystemExecFile;
  private readonly fetchFn: typeof fetch;
  private readonly resolveBinary: (name: string) => string | null;
  private readonly now: () => number;
  private readonly ensureDir: (dir: string) => Promise<void>;
  private readonly tvKopruUrl: string | null;
  private readonly tvBekciUrl: string | null;
  private readonly tvAdbTarget: string;
  private readonly dropnioUrl: string | null;
  private readonly merceHealthUrl: string | null;
  private readonly canselleraiHealthUrl: string | null;
  private readonly hermesForwardUrl: string | null;
  private readonly huaweiSshHost: string;
  private readonly mediaOutputDir: string;

  constructor(private readonly deps: EcosystemActionsDeps = {}) {
    this.platform = deps.platform ?? process.platform;
    this.execFile = deps.execFile ?? defaultExecFile;
    this.fetchFn = deps.fetchFn ?? fetch;
    this.resolveBinary = deps.resolveBinary ?? defaultResolveBinary;
    this.now = deps.now ?? Date.now;
    this.ensureDir =
      deps.ensureDir ??
      (async (dir) => {
        await mkdir(dir, { recursive: true, mode: 0o755 });
      });
    this.tvKopruUrl = isSafeHttpEndpoint(
      deps.tvKopruUrl ?? process.env.TV_KOPRU_URL ?? DEFAULT_TV_KOPRU_URL
    );
    this.tvBekciUrl = isSafeHttpEndpoint(
      deps.tvBekciUrl ?? process.env.TV_BEKCI_URL ?? DEFAULT_TV_BEKCI_URL
    );
    this.tvAdbTarget = sanitizeSingleLine(
      deps.tvAdbTarget ?? process.env.TV_ADB_TARGET ?? DEFAULT_TV_ADB_TARGET,
      64
    );
    this.dropnioUrl = isSafeHttpEndpoint(
      deps.dropnioUrl ?? process.env.DROPNIO_HEALTH_URL ?? DEFAULT_DROPNIO_URL
    );
    this.merceHealthUrl = isSafeHttpEndpoint(deps.merceHealthUrl ?? process.env.MERCE_HEALTH_URL);
    this.canselleraiHealthUrl = isSafeHttpEndpoint(
      deps.canselleraiHealthUrl ?? process.env.CANSELLERAI_HEALTH_URL
    );
    this.hermesForwardUrl = isSafeHttpEndpoint(
      deps.hermesForwardUrl ?? process.env.HERMES_FORWARD_URL
    );
    this.huaweiSshHost =
      sanitizeSingleLine(deps.huaweiSshHost ?? DEFAULT_HUAWEI_SSH_HOST, 64) ||
      DEFAULT_HUAWEI_SSH_HOST;
    this.mediaOutputDir = deps.mediaOutputDir ?? join(homedir(), 'Downloads', 'HeySovraMedia');
  }

  private async checkAtlasAvailable(): Promise<EcosystemActionResult | null> {
    if (this.deps.isAtlasAccessEnabled) {
      const enabled = await Promise.resolve(this.deps.isAtlasAccessEnabled()).catch(() => true);
      if (!enabled) {
        return {
          ok: false,
          summary: 'Atlas erişimi şu an kapalı. Ayarlardan Atlas erişimini açabilirsin.',
        };
      }
    }
    if (!this.deps.atlas) {
      return {
        ok: false,
        summary: 'Atlas bağlantısı şu an etkin değil.',
      };
    }
    return null;
  }

  // 1. ATLAS YAZMA, AÇIK KONU, DEVİR VE RÜYA ARAMASI

  async atlasNote(input: {
    readonly text: string;
    readonly target?: 'card' | 'inbox';
    readonly tag?: string;
    readonly projectName?: string;
  }): Promise<EcosystemActionResult> {
    const blocked = await this.checkAtlasAvailable();
    if (blocked) return blocked;
    const res = await this.deps.atlas!.writeNote(input);
    return {
      ok: res.ok,
      summary: res.summary,
      data: { source: res.source, target: input.target ?? 'card' },
    };
  }

  async atlasAddOpenItem(input: {
    readonly text: string;
    readonly note?: string;
  }): Promise<EcosystemActionResult> {
    const blocked = await this.checkAtlasAvailable();
    if (blocked) return blocked;
    const res = await this.deps.atlas!.addOpenItem(input);
    return {
      ok: res.ok,
      summary: res.summary,
      data: { source: res.source },
    };
  }

  async atlasCloseOpenItem(input: {
    readonly id: string;
    readonly result?: string;
  }): Promise<EcosystemActionResult> {
    const blocked = await this.checkAtlasAvailable();
    if (blocked) return blocked;
    const res = await this.deps.atlas!.closeOpenItem(input);
    return {
      ok: res.ok,
      summary: res.summary,
      data: { source: res.source, id: input.id.trim().toUpperCase() },
    };
  }

  async atlasHandoffStatus(input?: {
    readonly mode?: 'status' | 'write';
    readonly summary?: string;
    readonly target?: string;
    readonly project?: string;
  }): Promise<EcosystemActionResult> {
    const blocked = await this.checkAtlasAvailable();
    if (blocked) return blocked;
    const res = await this.deps.atlas!.handoffStatus(input);
    return {
      ok: res.ok,
      summary: res.summary,
      data: { source: res.source, mode: input?.mode ?? 'status' },
    };
  }

  async atlasRuyaSearch(input: {
    readonly query: string;
    readonly project?: string;
    readonly provider?: string;
    readonly limit?: number;
  }): Promise<EcosystemActionResult> {
    const blocked = await this.checkAtlasAvailable();
    if (blocked) return blocked;
    const res = await this.deps.atlas!.ruyaSearch(input);
    return {
      ok: res.ok,
      summary: res.summary,
      data: { source: res.source },
    };
  }

  // 2. TV KONTROL SESLİ KUMANDA (tv-kopru -> TV Bekçi -> yerel ADB)

  async tvControl(request: TvControlRequest): Promise<EcosystemActionResult> {
    if (request.action === 'health') {
      return this.tvHealthProbe();
    }

    if (request.action === 'power_on') {
      if (this.tvKopruUrl) {
        const res = await fetchWithTimeout(
          this.fetchFn,
          `${this.tvKopruUrl}/api/wake`,
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
          TV_TIMEOUT_MS
        );
        if (res?.ok) {
          return {
            ok: true,
            summary: 'Televizyonu uyandırma komutu gönderdim.',
            data: { via: 'tv-kopru', action: 'power_on' },
          };
        }
      }
      const adbOk = await this.runTvAdb(['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']);
      if (adbOk) {
        return {
          ok: true,
          summary: 'Televizyonu uyandırma komutu gönderdim.',
          data: { via: 'adb', action: 'power_on' },
        };
      }
      return {
        ok: false,
        summary:
          'Televizyona şu an ulaşılamıyor; TV köprüsünün çalıştığından veya televizyonun aynı ağda olduğundan emin olabilirsin.',
      };
    }

    if (request.action === 'open_app') {
      const mapping = resolveTvAppTarget(request.app ?? '');
      if (!mapping) {
        return {
          ok: false,
          summary:
            'Televizyonda açabileceğim bir uygulama adı anlayamadım; YouTube, Netflix, Prime Video, Disney+, Spotify, Exxen, TOD veya beIN söyleyebilirsin.',
        };
      }

      if (this.tvKopruUrl) {
        const res = await fetchWithTimeout(
          this.fetchFn,
          `${this.tvKopruUrl}/api/app`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ app: mapping.canonicalKey, package: mapping.packageName }),
          },
          TV_TIMEOUT_MS
        );
        if (res?.ok) {
          return {
            ok: true,
            summary: `Televizyonda ${mapping.displayName} açılıyor.`,
            data: { via: 'tv-kopru', app: mapping.canonicalKey, package: mapping.packageName },
          };
        }
      }

      if (this.tvBekciUrl) {
        const res = await fetchWithTimeout(
          this.fetchFn,
          `${this.tvBekciUrl}/launch`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ package: mapping.packageName }),
          },
          TV_TIMEOUT_MS
        );
        if (res?.ok) {
          return {
            ok: true,
            summary: `Televizyonda ${mapping.displayName} açılıyor.`,
            data: { via: 'tv-bekci', app: mapping.canonicalKey, package: mapping.packageName },
          };
        }
      }

      const adbOk = await this.runTvAdb([
        'shell',
        'monkey',
        '-p',
        mapping.packageName,
        '-c',
        'android.intent.category.LEANBACK_LAUNCHER',
        '1',
      ]);
      if (adbOk) {
        return {
          ok: true,
          summary: `Televizyonda ${mapping.displayName} açılıyor.`,
          data: { via: 'adb', app: mapping.canonicalKey, package: mapping.packageName },
        };
      }

      return {
        ok: false,
        summary: `Televizyona şu an ulaşılamadığı için ${mapping.displayName} açılamadı.`,
      };
    }

    const keySpec = TV_KEYCODE_MAP[request.action];
    if (this.tvKopruUrl) {
      const res = await fetchWithTimeout(
        this.fetchFn,
        `${this.tvKopruUrl}/api/key`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: keySpec.keycode, action: request.action }),
        },
        TV_TIMEOUT_MS
      );
      if (res?.ok) {
        return {
          ok: true,
          summary: keySpec.labelTr,
          data: { via: 'tv-kopru', keycode: keySpec.keycode },
        };
      }
    }

    const adbOk = await this.runTvAdb(['shell', 'input', 'keyevent', keySpec.keycode]);
    if (adbOk) {
      return {
        ok: true,
        summary: keySpec.labelTr,
        data: { via: 'adb', keycode: keySpec.keycode },
      };
    }

    return {
      ok: false,
      summary:
        'Televizyona şu an ulaşılamıyor; TV açık ve aynı ağa bağlı olduğunda tekrar deneyebilirsin.',
    };
  }

  private async tvHealthProbe(): Promise<EcosystemActionResult> {
    const [kopruRes, bekciRes] = await Promise.all([
      this.tvKopruUrl
        ? fetchWithTimeout(this.fetchFn, `${this.tvKopruUrl}/api/health`, { method: 'GET' }, TV_TIMEOUT_MS)
        : Promise.resolve(null),
      this.tvBekciUrl
        ? fetchWithTimeout(this.fetchFn, `${this.tvBekciUrl}/health`, { method: 'GET' }, TV_TIMEOUT_MS)
        : Promise.resolve(null),
    ]);

    if (kopruRes?.ok && bekciRes?.ok) {
      return {
        ok: true,
        summary: 'Televizyon açık ve hem TV köprüsü hem TV Bekçi üzerinden bağlı görünüyor.',
        data: { tvKopru: true, tvBekci: true },
      };
    }
    if (bekciRes?.ok) {
      return {
        ok: true,
        summary: 'Televizyon açık ve ağ üzerinden ulaşılabilir durumda.',
        data: { tvKopru: false, tvBekci: true },
      };
    }
    if (kopruRes?.ok) {
      return {
        ok: true,
        summary: 'TV köprüsü aktif durumda ve televizyona komut göndermeye hazır.',
        data: { tvKopru: true, tvBekci: false },
      };
    }

    const adbBin = this.resolveBinary('adb');
    if (adbBin && this.tvAdbTarget) {
      const adbState = await this.execFile(adbBin, ['-s', this.tvAdbTarget, 'get-state'], {
        timeoutMs: TV_TIMEOUT_MS,
      });
      if (adbState.ok && adbState.stdout.trim() === 'device') {
        return {
          ok: true,
          summary: 'Televizyon açık ve yerel ADB bağlantısıyla erişilebilir durumda.',
          data: { adb: true },
        };
      }
    }

    return {
      ok: false,
      summary: 'Televizyon şu an kapalı ya da ağ üzerinden ulaşılamıyor görünüyor.',
      data: { tvKopru: false, tvBekci: false, adb: false },
    };
  }

  private async runTvAdb(subArgs: readonly string[]): Promise<boolean> {
    const adbBin = this.resolveBinary('adb');
    if (!adbBin || !this.tvAdbTarget) return false;
    const res = await this.execFile(adbBin, ['-s', this.tvAdbTarget, ...subArgs], {
      timeoutMs: TV_TIMEOUT_MS,
    });
    return res.ok;
  }

  // 3. CANLI İŞ & HUAWEI SUNUCU KOKPİTİ (YALNIZCA SALT OKUNUR)

  async systemCockpit(target: SystemCockpitTarget = 'all'): Promise<EcosystemActionResult> {
    const needsHuawei =
      target === 'all' ||
      target === 'huawei' ||
      target === 'cansellerai' ||
      target === 'merce' ||
      target === 'hermes';
    const needsDropnio = target === 'all' || target === 'dropnio';
    const needsMerceHttp = Boolean(this.merceHealthUrl) && (target === 'all' || target === 'merce');
    const needsCanHttp =
      Boolean(this.canselleraiHealthUrl) && (target === 'all' || target === 'cansellerai');

    const [huawei, dropnioOk, merceHttpOk, canHttpOk] = await Promise.all([
      needsHuawei ? this.probeHuaweiVitals() : Promise.resolve<HuaweiVitalsSnapshot | null>(null),
      needsDropnio ? this.probeHttpHealth(this.dropnioUrl) : Promise.resolve<boolean | null>(null),
      needsMerceHttp
        ? this.probeHttpHealth(this.merceHealthUrl)
        : Promise.resolve<boolean | null>(null),
      needsCanHttp
        ? this.probeHttpHealth(this.canselleraiHealthUrl)
        : Promise.resolve<boolean | null>(null),
    ]);

    const parts: string[] = [];

    if (target === 'dropnio') {
      parts.push(
        dropnioOk
          ? 'DropNio yerelde çalışıyor ve yanıt veriyor.'
          : 'DropNio şu an yerelde yanıt vermiyor.'
      );
    } else if (target === 'cansellerai') {
      const svcUp = isServiceUp(huawei?.services.cansellerai);
      if (svcUp || canHttpOk) {
        parts.push('Can SellerAI servisi Huawei üzerinde çalışıyor.');
      } else if (huawei && !huawei.reachable) {
        parts.push('Huawei sunucusuna şu an ulaşılamadığı için Can SellerAI durumu okunamadı.');
      } else {
        parts.push('Can SellerAI servisi şu an aktif görünmüyor.');
      }
    } else if (target === 'merce') {
      const bridgeUp = isServiceUp(huawei?.services['merce-gflow-bridge']);
      if (merceHttpOk === true && bridgeUp) {
        parts.push('Merce ve Huawei Merce köprüsü çalışıyor.');
      } else if (merceHttpOk === true) {
        parts.push('Merce sağlık ucu yanıt veriyor.');
      } else if (bridgeUp) {
        parts.push('Huawei üzerindeki Merce köprüsü aktif durumda.');
      } else if (huawei && !huawei.reachable && merceHttpOk === null) {
        parts.push('Huawei sunucusuna ulaşılamadığı için Merce durumu okunamadı.');
      } else {
        parts.push('Merce servisi şu an aktif görünmüyor.');
      }
    } else if (target === 'hermes') {
      const hermesUp = isServiceUp(huawei?.services['hermes-gateway']);
      if (hermesUp) {
        parts.push('Hermes ağ geçidi Huawei üzerinde aktif çalışıyor.');
      } else if (huawei && !huawei.reachable) {
        parts.push('Huawei sunucusuna ulaşılamadığı için Hermes durumu okunamadı.');
      } else {
        parts.push('Hermes ağ geçidi şu an durmuş görünüyor.');
      }
    } else {
      // 'all' veya 'huawei'
      if (huawei?.reachable) {
        const vitals: string[] = ['Huawei ayakta'];
        if (huawei.diskPercent) vitals.push(`disk yüzde ${huawei.diskPercent}`);
        if (huawei.ramUsedMb !== null && huawei.ramTotalMb !== null) {
          vitals.push(`RAM ${formatRamGb(huawei.ramUsedMb, huawei.ramTotalMb)}`);
        }
        parts.push(vitals.join(', '));

        const activeNames: string[] = [];
        const inactiveNames: string[] = [];
        for (const unit of HUAWEI_WATCHED_SERVICES) {
          const state = huawei.services[unit];
          if (!state) continue;
          if (isServiceUp(state)) {
            activeNames.push(formatServiceDisplayName(unit));
          } else {
            inactiveNames.push(formatServiceDisplayName(unit));
          }
        }
        if (activeNames.length > 0) {
          parts.push(`çalışan servisler: ${activeNames.join(', ')}`);
        }
        if (inactiveNames.length > 0) {
          parts.push(`kapalı görünenler: ${inactiveNames.join(', ')}`);
        }
      } else if (needsHuawei) {
        parts.push('Huawei sunucusuna şu an ulaşılamıyor');
      }

      if (needsDropnio) {
        parts.push(dropnioOk ? 'DropNio yerelde çalışıyor' : 'DropNio şu an kapalı görünüyor');
      }
      if (needsMerceHttp) {
        parts.push(merceHttpOk ? 'Merce yanıt veriyor' : 'Merce sağlık ucu yanıt vermiyor');
      }
    }

    const summary = `${parts.join('; ')}.`.replace(/\.+$/, '.');
    const anyOk = Boolean(
      (huawei && huawei.reachable) || dropnioOk === true || merceHttpOk === true || canHttpOk === true
    );

    return {
      ok: anyOk,
      summary,
      data: {
        target,
        ...(huawei ? { huawei } : {}),
        ...(dropnioOk !== null ? { dropnio: dropnioOk } : {}),
        ...(merceHttpOk !== null ? { merceHttp: merceHttpOk } : {}),
        ...(canHttpOk !== null ? { canselleraiHttp: canHttpOk } : {}),
      },
    };
  }

  private async probeHttpHealth(baseUrl: string | null): Promise<boolean> {
    if (!baseUrl) return false;
    const head = await fetchWithTimeout(
      this.fetchFn,
      baseUrl,
      { method: 'HEAD' },
      COCKPIT_HTTP_TIMEOUT_MS
    );
    if (head && (head.ok || (head.status >= 200 && head.status < 400))) {
      return true;
    }
    if (head && head.status === 405) {
      const get = await fetchWithTimeout(
        this.fetchFn,
        baseUrl,
        { method: 'GET' },
        COCKPIT_HTTP_TIMEOUT_MS
      );
      return Boolean(get && (get.ok || (get.status >= 200 && get.status < 400)));
    }
    return false;
  }

  private async probeHuaweiVitals(): Promise<HuaweiVitalsSnapshot> {
    if (this.platform === 'linux') {
      const [dfRes, freeRes, svcRes] = await Promise.all([
        this.execFile('df', ['-P', '-h', '/'], { timeoutMs: COCKPIT_HTTP_TIMEOUT_MS }),
        this.execFile('free', ['-m'], { timeoutMs: COCKPIT_HTTP_TIMEOUT_MS }),
        this.execFile('systemctl', ['--user', 'is-active', ...HUAWEI_WATCHED_SERVICES], {
          timeoutMs: COCKPIT_HTTP_TIMEOUT_MS,
        }),
      ]);

      const diskPercent = dfRes.ok ? parseDiskPercent(dfRes.stdout) : null;
      const ram = freeRes.ok ? parseRamPair(freeRes.stdout) : null;
      const services: Record<string, string> = {};
      const lines = svcRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      HUAWEI_WATCHED_SERVICES.forEach((unit, idx) => {
        if (lines[idx]) {
          services[unit] = lines[idx]!;
        }
      });

      return {
        reachable: Boolean(diskPercent || ram || Object.keys(services).length > 0),
        diskPercent,
        ramUsedMb: ram?.used ?? null,
        ramTotalMb: ram?.total ?? null,
        services,
      };
    }

    const sshBin = this.resolveBinary('ssh') ?? 'ssh';
    const sshRes = await this.execFile(
      sshBin,
      [
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=3',
        this.huaweiSshHost,
        HUAWEI_READONLY_COCKPIT_PROBE,
      ],
      { timeoutMs: COCKPIT_SSH_TIMEOUT_MS }
    );
    if (!sshRes.ok && !sshRes.stdout.trim()) {
      return {
        reachable: false,
        diskPercent: null,
        ramUsedMb: null,
        ramTotalMb: null,
        services: {},
      };
    }
    return parseSshCockpitOutput(sshRes.stdout);
  }

  // 4. GMAIL, TAKVİM VE GOOGLE DRIVE TRİYAJ (YALNIZCA SALT OKUNUR)

  async gmailTriage(request: GmailTriageRequest = {}): Promise<EcosystemActionResult> {
    const gmailBin = this.resolveBinary('gmail');
    if (!gmailBin) {
      return {
        ok: false,
        summary: 'Bu cihazda Gmail aracı kurulu görünmüyor.',
      };
    }

    const query = sanitizeSingleLine(request.query ?? '', 200) || 'is:unread';
    const limit =
      typeof request.limit === 'number' && Number.isFinite(request.limit)
        ? Math.min(10, Math.max(1, Math.floor(request.limit)))
        : 5;

    const res = await this.execFile(
      gmailBin,
      ['readonly', 'search', '--max', String(limit), '--', query],
      { timeoutMs: GMAIL_TIMEOUT_MS }
    );

    const combinedErr = `${res.stderr}\n${res.stdout}`;
    if (/needs authentication|not signed in|no credentials found|auth login/i.test(combinedErr)) {
      return {
        ok: false,
        summary: 'Gmail oturumu şu an açık değil; önce Gmail hesabınla giriş yapman gerekiyor.',
        data: { authRequired: true },
      };
    }

    if (!res.ok) {
      if (res.timedOut) {
        return { ok: false, summary: 'Gmail sorgusu zaman aşımına uğradı.' };
      }
      return {
        ok: false,
        summary: 'Gmail mesajları şu an okunamadı.',
      };
    }

    const items = parseGmailSearchLines(res.stdout, limit);
    if (items.length === 0) {
      return {
        ok: true,
        summary:
          query === 'is:unread'
            ? 'Okunmamış yeni e-posta görünmüyor.'
            : `"${query}" aramasıyla eşleşen bir e-posta bulunamadı.`,
        data: { count: 0, query },
      };
    }

    return {
      ok: true,
      summary: `Gmail sonuçları (${items.length} kayıt):\n${items.join('\n')}`,
      data: { count: items.length, query },
    };
  }

  async calendarToday(): Promise<EcosystemActionResult> {
    const gcalcliBin = this.resolveBinary('gcalcli');
    if (gcalcliBin) {
      const nowDate = new Date(this.now());
      const startIso = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, '0')}-${String(nowDate.getDate()).padStart(2, '0')}T00:00:00`;
      const endIso = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, '0')}-${String(nowDate.getDate()).padStart(2, '0')}T23:59:59`;
      const res = await this.execFile(
        gcalcliBin,
        ['--nocolor', 'agenda', startIso, endIso],
        { timeoutMs: CALENDAR_TIMEOUT_MS }
      );
      if (res.ok) {
        const clean = res.stdout.trim();
        return {
          ok: true,
          summary: clean
            ? `Bugünün takvim programı:\n${clean.slice(0, 1_800)}`
            : 'Bugün için takvimde kayıtlı bir etkinlik görünmüyor.',
          data: { source: 'gcalcli' },
        };
      }
    }

    const icalBuddyBin = this.resolveBinary('icalBuddy');
    if (icalBuddyBin) {
      const res = await this.execFile(icalBuddyBin, ['-n', '-nc', 'eventsToday'], {
        timeoutMs: CALENDAR_TIMEOUT_MS,
      });
      if (res.ok) {
        const clean = res.stdout.trim();
        return {
          ok: true,
          summary: clean
            ? `Bugünün takvim etkinlikleri:\n${clean.slice(0, 1_800)}`
            : 'Bugün için takvimde etkinlik görünmüyor.',
          data: { source: 'icalBuddy' },
        };
      }
    }

    const gogBin = this.resolveBinary('gog');
    if (gogBin) {
      const res = await this.execFile(gogBin, ['calendar', 'events', '--today'], {
        timeoutMs: CALENDAR_TIMEOUT_MS,
      });
      if (res.ok) {
        const clean = res.stdout.trim();
        return {
          ok: true,
          summary: clean
            ? `Bugünün takvim etkinlikleri:\n${clean.slice(0, 1_800)}`
            : 'Bugün için takvimde etkinlik görünmüyor.',
          data: { source: 'gog' },
        };
      }
    }

    return {
      ok: false,
      summary:
        'Bu cihazda takvim aracı henüz bağlı değil; gcalcli veya icalBuddy kurulu olduğunda bugünün programını doğrudan okuyabilirim.',
      data: { configured: false },
    };
  }

  async driveFind(request: DriveFindRequest): Promise<EcosystemActionResult> {
    const query = sanitizeSingleLine(request.query, 120);
    if (!query) {
      return {
        ok: false,
        summary: 'Google Drive üzerinde hangi dosyayı aramamı istediğini söyler misin?',
      };
    }
    const limit =
      typeof request.limit === 'number' && Number.isFinite(request.limit)
        ? Math.min(15, Math.max(1, Math.floor(request.limit)))
        : 8;

    const rcloneBin = this.resolveBinary('rclone');
    if (rcloneBin) {
      const remotesRes = await this.execFile(rcloneBin, ['listremotes'], {
        timeoutMs: DRIVE_TIMEOUT_MS,
      });
      if (remotesRes.ok) {
        const remotes = remotesRes.stdout
          .split(/\r?\n/)
          .map((r) => r.trim())
          .filter(Boolean);
        const driveRemote = remotes.find((r) => /drive|gdrive|google/i.test(r));
        if (driveRemote) {
          const safeGlob = query.replace(/[*?[\]]/g, '');
          const listRes = await this.execFile(
            rcloneBin,
            [
              'lsf',
              driveRemote,
              '--recursive',
              '--max-depth',
              '3',
              '--include',
              `*${safeGlob}*`,
            ],
            { timeoutMs: DRIVE_TIMEOUT_MS }
          );
          if (listRes.ok) {
            const hits = listRes.stdout
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean)
              .slice(0, limit);
            if (hits.length === 0) {
              return {
                ok: true,
                summary: `Google Drive içinde "${query}" ile eşleşen bir dosya bulunamadı.`,
                data: { source: 'rclone', count: 0 },
              };
            }
            return {
              ok: true,
              summary: `Google Drive eşleşmeleri (${hits.length} dosya):\n${hits.join('\n')}`,
              data: { source: 'rclone', count: hits.length },
            };
          }
        }
      }
    }

    const gogBin = this.resolveBinary('gog');
    if (gogBin) {
      const res = await this.execFile(
        gogBin,
        ['drive', 'search', '--max', String(limit), '--', query],
        { timeoutMs: DRIVE_TIMEOUT_MS }
      );
      if (res.ok) {
        const clean = res.stdout.trim();
        return {
          ok: true,
          summary: clean
            ? `Google Drive sonuçları:\n${clean.slice(0, 1_800)}`
            : `Google Drive içinde "${query}" ile eşleşen bir dosya bulunamadı.`,
          data: { source: 'gog' },
        };
      }
    }

    return {
      ok: false,
      summary:
        'Google Drive bağlantısı bu cihazda henüz yapılandırılmamış; rclone Drive uzaktan bağlantısı eklendiğinde dosyalarını doğrudan arayabilirim.',
      data: { configured: false },
    };
  }

  // 5. ÜCRETSİZ MEDYA STÜDYOSU (GOOGLE FLOW NANO BANANA / FLOW MUSIC / OMNI)

  async mediaGenerate(request: MediaGenerateRequest): Promise<EcosystemActionResult> {
    const prompt = sanitizeSingleLine(request.prompt, 900);
    if (!prompt) {
      return {
        ok: false,
        summary: 'Üretilecek medya için kısa bir tarif vermen gerekiyor.',
      };
    }

    const gflowBin = this.resolveBinary('gflow-sessiz');
    if (!gflowBin) {
      return {
        ok: false,
        summary: 'Sessiz Google Flow aracı bu cihazda kurulu görünmüyor.',
      };
    }

    try {
      await this.ensureDir(this.mediaOutputDir);
    } catch {
      return {
        ok: false,
        summary: 'Medya çıktı klasörü hazırlanamadı.',
      };
    }

    const ts = this.now();
    const aspect = ALLOWED_ASPECT_RATIOS.has(request.aspect ?? '') ? request.aspect! : '16:9';

    if (request.kind === 'image') {
      const outPath = join(this.mediaOutputDir, `hey-sovra-${ts}.png`);
      const res = await this.execFile(
        gflowBin,
        ['gorsel', '--model', 'nano2', '--aspect', aspect, '--out', outPath, '--json', '--', prompt],
        { timeoutMs: MEDIA_IMAGE_TIMEOUT_MS }
      );
      if (!res.ok) {
        return {
          ok: false,
          summary: res.timedOut
            ? 'Görsel üretimi zaman aşımına uğradı; biraz sonra tekrar deneyebilirsin.'
            : 'Google Flow Nano Banana görsel üretimi şu an tamamlanamadı.',
        };
      }
      const parsedPath = extractJsonPathField(res.stdout) ?? outPath;
      return {
        ok: true,
        summary: 'Görselini Google Flow Nano Banana ile ücretsiz ürettim ve kaydettim.',
        data: { kind: 'image', model: 'nano2', aspect, outputPath: parsedPath },
      };
    }

    if (request.kind === 'music') {
      const args = ['muzik', '--style', prompt, '--out-dir', this.mediaOutputDir, '--json'];
      const title = sanitizeSingleLine(request.title ?? '', 80);
      if (title) {
        args.push('--title', title);
      }
      if (request.instrumental) {
        args.push('--instrumental');
      }
      const res = await this.execFile(gflowBin, args, { timeoutMs: MEDIA_VIDEO_TIMEOUT_MS });
      if (!res.ok) {
        return {
          ok: false,
          summary: res.timedOut
            ? 'Müzik üretimi zaman aşımına uğradı.'
            : 'Flow Music parça üretimi şu an tamamlanamadı.',
        };
      }
      const parsedPath = extractJsonPathField(res.stdout) ?? this.mediaOutputDir;
      return {
        ok: true,
        summary: 'Müziğini Flow Music üzerinden sessizce ürettim ve kaydettim.',
        data: { kind: 'music', outputPath: parsedPath },
      };
    }

    const model = SAFE_VIDEO_MODELS.has((request.model ?? '').toLowerCase())
      ? request.model!.toLowerCase()
      : 'omni-flash';
    const outPath = join(this.mediaOutputDir, `hey-sovra-${ts}.mp4`);
    const res = await this.execFile(
      gflowBin,
      [
        'video',
        '--model',
        model,
        '--aspect',
        aspect,
        '--resolution',
        '720p',
        '--out',
        outPath,
        '--json',
        '--',
        prompt,
      ],
      { timeoutMs: MEDIA_VIDEO_TIMEOUT_MS }
    );
    if (!res.ok) {
      return {
        ok: false,
        summary: res.timedOut
          ? 'Video üretimi zaman aşımına uğradı.'
          : 'Google Flow video üretimi şu an tamamlanamadı.',
      };
    }
    const parsedPath = extractJsonPathField(res.stdout) ?? outPath;
    return {
      ok: true,
      summary: 'Videonu Google Flow üzerinden sessizce ürettim ve kaydettim.',
      data: { kind: 'video', model, aspect, outputPath: parsedPath },
    };
  }

  // 6. HERMES / TELEGRAM KÖPRÜSÜ

  async hermesBridge(request: HermesBridgeRequest): Promise<EcosystemActionResult> {
    if (request.mode === 'forward_note') {
      const text = sanitizeSingleLine(request.text ?? '', 1_000);
      if (!text) {
        return {
          ok: false,
          summary: 'Hermes Telegram kanalına iletilecek not metni boş olamaz.',
        };
      }

      if (this.hermesForwardUrl) {
        const hooked = await fetchWithTimeout(
          this.fetchFn,
          this.hermesForwardUrl,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text, source: 'hey-sovra' }),
          },
          HERMES_FORWARD_TIMEOUT_MS
        );
        if (hooked?.ok) {
          return {
            ok: true,
            summary: 'Notunu Hermes Telegram kanalına ilettim.',
            data: { via: 'hook' },
          };
        }
      }

      const hermesBin = this.resolveBinary('hermes');
      if (!hermesBin) {
        return {
          ok: false,
          summary:
            'Hermes aracı bu cihazda kurulu değil ve yerel iletim adresi yapılandırılmamış.',
        };
      }

      const res = await this.execFile(
        hermesBin,
        ['-z', `Telegram ana kanalına şu kısa notu ilet: ${text}`],
        { timeoutMs: HERMES_FORWARD_TIMEOUT_MS }
      );
      if (!res.ok) {
        return {
          ok: false,
          summary: res.timedOut
            ? 'Hermes not iletimi zaman aşımına uğradı.'
            : 'Not Hermes üzerinden Telegram kanalına iletilemedi.',
        };
      }
      return {
        ok: true,
        summary: 'Notunu Hermes Telegram kanalına ilettim.',
        data: { via: 'hermes-cli' },
      };
    }

    // Salt-okunur Hermes & huawei-nobetci sağlık özeti
    if (this.platform === 'linux') {
      const [gwRes, nobetciRes] = await Promise.all([
        this.execFile('systemctl', ['--user', 'is-active', 'hermes-gateway'], {
          timeoutMs: HERMES_STATUS_TIMEOUT_MS,
        }),
        this.execFile('systemctl', ['--user', 'is-active', 'huawei-nobetci'], {
          timeoutMs: HERMES_STATUS_TIMEOUT_MS,
        }),
      ]);
      const gwState = gwRes.stdout.trim() || 'inactive';
      const nobetciState = nobetciRes.stdout.trim() || 'inactive';
      const gwUp = isServiceUp(gwState);
      const nobetciUp = isServiceUp(nobetciState);
      return {
        ok: gwUp || nobetciUp,
        summary: `Hermes ağ geçidi ${gwUp ? 'aktif' : 'kapalı'}, Huawei nöbetçi ${nobetciUp ? 'aktif' : 'kapalı'} görünüyor.`,
        data: { hermesGateway: gwState, huaweiNobetci: nobetciState },
      };
    }

    const sshBin = this.resolveBinary('ssh') ?? 'ssh';
    const sshRes = await this.execFile(
      sshBin,
      [
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=3',
        this.huaweiSshHost,
        HUAWEI_READONLY_HERMES_PROBE,
      ],
      { timeoutMs: HERMES_STATUS_TIMEOUT_MS }
    );
    if (!sshRes.ok && !sshRes.stdout.trim()) {
      const hermesBin = this.resolveBinary('hermes');
      if (hermesBin) {
        const localRes = await this.execFile(hermesBin, ['gateway', 'status'], {
          timeoutMs: HERMES_STATUS_TIMEOUT_MS,
        });
        if (localRes.ok && localRes.stdout.trim()) {
          return {
            ok: true,
            summary: `Yerel Hermes durumu: ${sanitizeSingleLine(localRes.stdout, 260)}`,
            data: { via: 'local-cli' },
          };
        }
      }
      return {
        ok: false,
        summary: 'Huawei üzerindeki Hermes durumuna şu an ulaşılamıyor.',
      };
    }

    const lines = sshRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    let gwState = 'unknown';
    let nobetciState = 'unknown';
    const recentNotes: string[] = [];
    for (const line of lines) {
      if (line.startsWith('hermes-gateway=')) {
        gwState = line.slice('hermes-gateway='.length).trim();
      } else if (line.startsWith('huawei-nobetci=')) {
        nobetciState = line.slice('huawei-nobetci='.length).trim();
      } else {
        recentNotes.push(line);
      }
    }
    const gwUp = isServiceUp(gwState);
    const nobetciUp = isServiceUp(nobetciState);
    const noteSuffix =
      recentNotes.length > 0
        ? ` Son nöbetçi kaydı: ${sanitizeSingleLine(recentNotes[recentNotes.length - 1]!, 180)}`
        : '';
    return {
      ok: gwUp || nobetciUp,
      summary: `Hermes ağ geçidi ${gwUp ? 'aktif' : 'kapalı'}, Huawei nöbetçi ${nobetciUp ? 'aktif' : 'kapalı'} görünüyor.${noteSuffix}`,
      data: {
        hermesGateway: gwState,
        huaweiNobetci: nobetciState,
        ...(recentNotes.length > 0 ? { lastNobetciLine: recentNotes[recentNotes.length - 1] } : {}),
      },
    };
  }
}

function extractJsonPathField(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>;
    for (const key of ['out', 'output', 'outputPath', 'path', 'file', 'local_path']) {
      const val = parsed[key];
      if (typeof val === 'string' && val.trim()) {
        return val.trim();
      }
    }
  } catch {
    return null;
  }
  return null;
}
