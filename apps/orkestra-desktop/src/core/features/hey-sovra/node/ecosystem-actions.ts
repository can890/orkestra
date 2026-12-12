import { execFile } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { lookup as dnsLookup } from 'node:dns/promises';
import { accessSync, constants } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Logger } from '@orkestra/shared/logger';
import type { HeySovraAtlasPort } from './hey-sovra-atlas';
import {
  HeySovraVacuumController,
  type VacuumControlRequest,
} from './vacuum-control';
import {
  HeySovraSmartHomeController,
  type SmartHomeControlRequest,
} from './smart-home-control';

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

export type TvKeyAction =
  | 'power_off'
  | 'volume_up'
  | 'volume_down'
  | 'mute'
  | 'play_pause'
  | 'play'
  | 'pause'
  | 'stop'
  | 'next'
  | 'previous'
  | 'fast_forward'
  | 'rewind'
  | 'home'
  | 'back'
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'ok'
  | 'menu'
  | 'channel_up'
  | 'channel_down'
  | 'input_source';

export type TvControlAction =
  | 'health'
  | 'power_on'
  | 'open_app'
  | 'youtube_play'
  | 'music_play'
  | 'volume_set'
  | 'type_text'
  | 'list_apps'
  | 'unmute'
  | 'channel'
  | 'channel_number'
  | 'search'
  | 'screen'
  | 'screen_describe'
  | TvKeyAction;

export const TV_CONTROL_ACTIONS: ReadonlySet<TvControlAction> = new Set<TvControlAction>([
  'health',
  'power_on',
  'open_app',
  'youtube_play',
  'music_play',
  'volume_set',
  'type_text',
  'list_apps',
  'unmute',
  'channel',
  'channel_number',
  'search',
  'screen',
  'screen_describe',
  'power_off',
  'volume_up',
  'volume_down',
  'mute',
  'play_pause',
  'play',
  'pause',
  'stop',
  'next',
  'previous',
  'fast_forward',
  'rewind',
  'home',
  'back',
  'up',
  'down',
  'left',
  'right',
  'ok',
  'menu',
  'channel_up',
  'channel_down',
  'input_source',
]);

export type TvControlRequest = {
  readonly action: TvControlAction;
  readonly app?: string;
  /** youtube_play / music_play için aranacak video, şarkı veya sanatçı. */
  readonly query?: string;
  /** volume_set için 0-100 hedef seviye. */
  readonly level?: number;
  /** Tuş eylemlerinde kaç kez basılacağı (ör. "sesi 10 kademe aç"). */
  readonly repeat?: number;
  /** type_text için yazılacak metin. */
  readonly text?: string;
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
  /** Ev ağındaki TV'nin yerel DNS adı (DHCP IP değişiminde otomatik bulma için). */
  readonly tvHostname?: string;
  /** TV'nin MAC adresi (ARP keşfi ve yerel Wake-on-LAN uyandırması için). */
  readonly tvMac?: string;
  /** Testlerde deterministik TV IP keşfi enjekte etmek için. */
  readonly discoverTvIp?: () => Promise<string | null>;
  /** Testlerde deterministik Wake-on-LAN gönderici enjekte etmek için. */
  readonly sendTvWol?: (mac: string, broadcastIps: readonly string[]) => Promise<boolean>;
  /** Testlerde bekleme süresini kısaltmak için enjekte edilebilir. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Öğrenilen TV kanal adı → numara eşleşmelerinin saklandığı dosya. */
  readonly tvChannelStorePath?: string;
  /** TV ekran görüntüsünü görüp karar veren dil modeli (yeni sohbet açmadan). */
  readonly tvVision?: {
    ask(prompt: string, image: { mimeType: string; dataBase64: string }): Promise<string>;
    warmUp?(): void;
  };
  /** Ekran görüntüsünü modele göndermeden önce küçültür (PNG → JPEG ~960 px). */
  readonly shrinkScreenshot?: (png: Buffer) => { mimeType: string; dataBase64: string } | null;
  readonly dropnioUrl?: string;
  readonly merceHealthUrl?: string;
  readonly canselleraiHealthUrl?: string;
  readonly hermesForwardUrl?: string;
  readonly huaweiSshHost?: string;
  readonly mediaOutputDir?: string;
  readonly ensureDir?: (dir: string) => Promise<void>;
  readonly now?: () => number;
  readonly logger?: Pick<Logger, 'info' | 'warn' | 'debug'>;
  readonly vacuumController?: HeySovraVacuumController;
  readonly smartHomeController?: HeySovraSmartHomeController;
};

export const DEFAULT_TV_KOPRU_URL = 'http://127.0.0.1:18765';
export const DEFAULT_TV_HOSTNAME = 'oturma-odasi-tv-2.hgw.local';
export const DEFAULT_TV_MAC = '44:0f:b4:f5:ff:4b';
export const DEFAULT_TV_BEKCI_URL = 'http://192.168.1.169:9093';
export const DEFAULT_TV_ADB_TARGET = '192.168.1.169:5555';
export const DEFAULT_DROPNIO_URL = 'http://127.0.0.1:5100/';
const DEFAULT_HUAWEI_SSH_HOST = 'huawei';

const TV_TIMEOUT_MS = 2_500;
const TV_ADB_TIMEOUT_MS = 6_000;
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

type TvAppCatalogEntry = {
  readonly displayName: string;
  readonly canonicalKey: string;
  /** ASCII'ye katlanmış Türkçe/İngilizce söyleyiş biçimleri. */
  readonly aliases: readonly string[];
  /** Öncelik sırasıyla aday paketler (TV'de kurulu olan ilk aday açılır). */
  readonly packages: readonly string[];
};

/** Evdeki TCL Google TV'de (Android 14) doğrulanmış paket adlarıyla uygulama kataloğu. */
const TV_APP_CATALOG: readonly TvAppCatalogEntry[] = [
  {
    displayName: 'YouTube Music',
    canonicalKey: 'youtube_music',
    aliases: ['youtube music', 'youtube muzik', 'yt music', 'youtube musik', 'youtube muzigi'],
    packages: ['com.google.android.youtube.tvmusic'],
  },
  {
    displayName: 'YouTube',
    canonicalKey: 'youtube',
    aliases: ['youtube', 'yt', 'yutub', 'yutup', 'youtub'],
    packages: ['com.google.android.youtube.tv'],
  },
  {
    displayName: 'Netflix',
    canonicalKey: 'netflix',
    aliases: ['netflix', 'netfliks', 'netflik'],
    packages: ['com.netflix.ninja'],
  },
  {
    displayName: 'Prime Video',
    canonicalKey: 'prime',
    aliases: ['prime video', 'amazon prime', 'prime', 'amazon'],
    packages: ['com.amazon.amazonvideo.livingroom'],
  },
  {
    displayName: 'Disney+',
    canonicalKey: 'disney',
    aliases: ['disney plus', 'disney+', 'disney', 'dizni'],
    packages: ['com.disney.disneyplus'],
  },
  {
    displayName: 'Spotify',
    canonicalKey: 'spotify',
    aliases: ['spotify', 'spotifay', 'spotfy', 'spoti'],
    packages: ['com.spotify.tv.android'],
  },
  {
    displayName: 'Exxen',
    canonicalKey: 'exxen',
    aliases: ['exxen', 'eksen', 'exen'],
    packages: ['com.exxen.android', 'com.exxen.android.tv'],
  },
  {
    displayName: 'TOD',
    canonicalKey: 'tod',
    aliases: ['tod tv', 'tod'],
    packages: ['com.beonetv.tod', 'com.digiturk.tod.tv'],
  },
  {
    displayName: 'beIN CONNECT',
    canonicalKey: 'bein',
    aliases: ['bein connect', 'bein sports', 'bein', 'digiturk', 'bein konnekt'],
    packages: ['com.digiturk.iq.mobil', 'com.digiturk.beinconnect.tv'],
  },
  {
    displayName: 'S Sport Plus',
    canonicalKey: 'ssport',
    aliases: ['s sport plus', 's sport', 'ssport', 'es sport', 'sspor'],
    packages: ['com.ssportplus.dice'],
  },
  {
    displayName: 'TV+',
    canonicalKey: 'tvplus',
    aliases: ['tv plus', 'tv+', 'tvplus', 'turkcell tv', 'turkcell'],
    packages: ['com.turkcell.ott'],
  },
  {
    displayName: 'iQIYI',
    canonicalKey: 'iqiyi',
    aliases: ['iqiyi', 'ikiyi', 'aykiyi'],
    packages: ['com.iqiyi.i18n.tv'],
  },
  {
    displayName: 'Canlı TV',
    canonicalKey: 'live_tv',
    aliases: [
      'canli tv',
      'canli yayin',
      'normal tv',
      'tv modu',
      'televizyon modu',
      'normal televizyon',
      'tv kanallari',
      'kanallar',
      'televizyon kanallari',
      'anten',
      'uydu',
    ],
    packages: ['com.tcl.tv'],
  },
  {
    displayName: 'Medya Merkezi',
    canonicalKey: 'media',
    aliases: ['medya merkezi', 'medya', 'usb', 'flas bellek', 'galeri'],
    packages: ['com.tcl.ui_mediaCenter', 'com.tcl.gallery'],
  },
  {
    displayName: 'Play Store',
    canonicalKey: 'play_store',
    aliases: ['play store', 'google play', 'play market', 'market'],
    packages: ['com.android.vending'],
  },
  {
    displayName: 'Ayarlar',
    canonicalKey: 'settings',
    aliases: ['ayarlar', 'ayar', 'settings'],
    packages: ['com.android.tv.settings'],
  },
  {
    displayName: 'Senkro',
    canonicalKey: 'senkro',
    aliases: ['senkro'],
    packages: ['com.senkro.mobile'],
  },
  {
    displayName: 'TV Bekçi',
    canonicalKey: 'tv_bekci',
    aliases: ['tv bekci', 'bekci'],
    packages: ['com.selim.tvkontrol.bekci'],
  },
];

const TV_KEYCODE_MAP: Readonly<Record<TvKeyAction, { keycode: string; labelTr: string; repeat?: number }>> = {
  power_off: { keycode: 'KEYCODE_SLEEP', labelTr: 'Kapattım.' },
  volume_up: { keycode: 'KEYCODE_VOLUME_UP', labelTr: 'Sesi açtım.', repeat: 10 },
  volume_down: { keycode: 'KEYCODE_VOLUME_DOWN', labelTr: 'Kıstım.', repeat: 10 },
  mute: { keycode: 'KEYCODE_VOLUME_MUTE', labelTr: 'Sesi kapattım.' },
  play_pause: { keycode: 'KEYCODE_MEDIA_PLAY_PAUSE', labelTr: 'Tamam.' },
  play: { keycode: 'KEYCODE_MEDIA_PLAY', labelTr: 'Devam.' },
  pause: { keycode: 'KEYCODE_MEDIA_PAUSE', labelTr: 'Durdurdum.' },
  stop: { keycode: 'KEYCODE_MEDIA_STOP', labelTr: 'Durdurdum.' },
  next: { keycode: 'KEYCODE_MEDIA_NEXT', labelTr: 'Sonraki.' },
  previous: { keycode: 'KEYCODE_MEDIA_PREVIOUS', labelTr: 'Önceki.' },
  fast_forward: { keycode: 'KEYCODE_MEDIA_FAST_FORWARD', labelTr: 'İleri sardım.' },
  rewind: { keycode: 'KEYCODE_MEDIA_REWIND', labelTr: 'Geri sardım.' },
  home: { keycode: 'KEYCODE_HOME', labelTr: 'Ana ekran.' },
  back: { keycode: 'KEYCODE_BACK', labelTr: 'Geri.' },
  up: { keycode: 'KEYCODE_DPAD_UP', labelTr: 'Yukarı.' },
  down: { keycode: 'KEYCODE_DPAD_DOWN', labelTr: 'Aşağı.' },
  left: { keycode: 'KEYCODE_DPAD_LEFT', labelTr: 'Sol.' },
  right: { keycode: 'KEYCODE_DPAD_RIGHT', labelTr: 'Sağ.' },
  ok: { keycode: 'KEYCODE_DPAD_CENTER', labelTr: 'Tamam.' },
  menu: { keycode: 'KEYCODE_MENU', labelTr: 'Menü.' },
  channel_up: { keycode: 'KEYCODE_CHANNEL_UP', labelTr: 'Sonraki kanal.' },
  channel_down: { keycode: 'KEYCODE_CHANNEL_DOWN', labelTr: 'Önceki kanal.' },
  input_source: { keycode: 'KEYCODE_TV_INPUT', labelTr: 'Kaynak menüsü.' },
};

/** "Netflix'i", "YouTube uygulamasını aç" gibi söyleyişlerden yalın uygulama adını çıkarır. */
function cleanTvAppName(rawApp: string): string {
  return foldAscii(rawApp)
    .replace(/['’`]/g, ' ')
    .replace(/[^a-z0-9+\s]/g, ' ')
    .replace(/\b(uygulamasini|uygulamasi|uygulama|app|programini|programi|ac|acar misin|baslat|calistir|tvde|tv de|televizyonda)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s+(i|u|yi|yu|ı|ni|nu|a|e|ya|ye)$/, '')
    .trim();
}

function findCatalogEntry(rawApp: string): TvAppCatalogEntry | null {
  const name = cleanTvAppName(rawApp);
  if (!name) return null;
  for (const entry of TV_APP_CATALOG) {
    if (entry.aliases.includes(name)) return entry;
  }
  // En uzun eşleşen takma ad kazanır ("youtube music" > "youtube").
  let best: { entry: TvAppCatalogEntry; len: number } | null = null;
  for (const entry of TV_APP_CATALOG) {
    for (const alias of entry.aliases) {
      if (alias.length < 3) continue;
      const hit = name === alias || name.startsWith(`${alias} `) || name.includes(` ${alias}`) || name.startsWith(alias);
      if (hit && (!best || alias.length > best.len)) best = { entry, len: alias.length };
    }
  }
  return best?.entry ?? null;
}

export type TvUiNode = {
  readonly label: string;
  readonly norm: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly focused: boolean;
  readonly focusable: boolean;
};

const TV_VISION_KEYS: Readonly<Record<string, string>> = {
  up: 'KEYCODE_DPAD_UP',
  down: 'KEYCODE_DPAD_DOWN',
  left: 'KEYCODE_DPAD_LEFT',
  right: 'KEYCODE_DPAD_RIGHT',
  ok: 'KEYCODE_DPAD_CENTER',
  enter: 'KEYCODE_DPAD_CENTER',
  back: 'KEYCODE_BACK',
  home: 'KEYCODE_HOME',
  play_pause: 'KEYCODE_MEDIA_PLAY_PAUSE',
};

function normLabel(raw: string): string {
  return foldAscii(raw)
    .replace(/&amp;/g, '&')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * uiautomator XML'inden yazılı / odaklanabilir düğümleri çıkarır. Adı olmayan seçilebilir
 * kutular (S Sport'taki kanal kartları gibi) içlerindeki yazılarla adlandırılır.
 */
export function parseTvUiNodes(xml: string): TvUiNode[] {
  type Raw = { label: string; bounds: number[]; focused: boolean; focusable: boolean; texts: string[] };
  const out: Raw[] = [];
  const stack: Raw[] = [];
  for (const m of xml.matchAll(/<node ([^>]*?)(\/?)>|<\/node>/g)) {
    if (m[0] === '</node>') {
      stack.pop();
      continue;
    }
    const attrs = m[1] ?? '';
    const get = (name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1] ?? '';
    const b = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(get('bounds'));
    const label = decodeXml(get('text') || get('content-desc')).trim();
    const raw: Raw = {
      label,
      bounds: b ? [Number(b[1]), Number(b[2]), Number(b[3]), Number(b[4])] : [],
      focused: get('focused') === 'true',
      focusable: get('focusable') === 'true' || get('clickable') === 'true',
      texts: [],
    };
    if (label) for (const parent of stack) if (parent.texts.length < 4) parent.texts.push(label);
    out.push(raw);
    if (m[2] !== '/') stack.push(raw);
  }
  const nodes: TvUiNode[] = [];
  for (const r of out) {
    if (r.bounds.length !== 4) continue;
    // Ekranı ya da bir satırı kaplayan kaplar ad almaz (yanlışlıkla "zaten oradayım" sanılmasın).
    const [bx1, by1, bx2, by2] = r.bounds as [number, number, number, number];
    const isCard = Math.abs(bx2 - bx1) < 1400 && Math.abs(by2 - by1) < 800;
    const label = r.label || ((r.focusable || r.focused) && isCard ? r.texts.join(' · ') : '');
    if (!label && !r.focused) continue;
    // Bazı uygulamalar ters sınır bildirir ("[128,918][510,845]"): köşeleri sırala.
    const [ax, ay, bx, by] = r.bounds as [number, number, number, number];
    const [x1, x2] = ax <= bx ? [ax, bx] : [bx, ax];
    const [y1, y2] = ay <= by ? [ay, by] : [by, ay];
    if (x2 === x1 || y2 === y1) continue;
    nodes.push({ label, norm: normLabel(label), x1, y1, x2, y2, focused: r.focused, focusable: r.focusable });
  }
  return nodes;
}

function decodeXml(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

const SCREEN_VERB_RE =
  /\b(?:bas|basar misin|tikla|tiklar misin|sec|seciver|gir|git|gel|ac|acar misin|oynat|baslat|izle|getir|gec)\b/g;
const SCREEN_FILLER_RE =
  /\b(?:ekrandaki|ekranda|ekrani|ekraninda|oradaki|orada|oradan|oraya|buradaki|burada|buraya|buradan|su|sunu|suna|bu|bunu|buna|yazisina|yazisi|yazan|yazili|butonuna|butonu|dugmesine|dugmesi|uzerine|ustune|kismina|kismi|lutfen|kanka|hemen|tv|tvde|televizyonda)\b/g;

/** "Şimdi değil'e bas" → "simdi degil"; "devam et yazısına bas" → "devam et". */
export function extractScreenTarget(goal: string): string {
  const quoted = /["“'‘]([^"”'’]{2,40})["”'’]/.exec(goal)?.[1];
  const base = normLabel(quoted ?? goal);
  return base
    .replace(SCREEN_VERB_RE, ' ')
    .replace(SCREEN_FILLER_RE, ' ')
    .replace(/\b(?:e|a|ye|ya|i|u|yi|yu|ni|nu|na|ne|da|de|ta|te|in|un|nin|nun|dan|den|tan|ten)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function wantsActivation(goal: string): boolean {
  return !/\b(?:uzerine gel|ustune gel|odaklan|isaretle|getir uzerine)\b/.test(normLabel(goal));
}

/** Hedef yazıya en iyi uyan ekran öğesi (içerme ve sözcük örtüşmesiyle). */
export function findTvNode(nodes: readonly TvUiNode[], target: string): TvUiNode | null {
  const t = normLabel(target);
  if (!t) return null;
  const tWords = t.split(' ').filter((w) => w.length >= 2);
  let best: { node: TvUiNode; score: number } | null = null;
  for (const n of nodes) {
    if (!n.norm) continue;
    let score = 0;
    if (n.norm === t) score = 100;
    else if (n.norm.startsWith(t) || n.norm.includes(` ${t}`) || n.norm.includes(t)) score = 80 - Math.min(30, n.norm.length - t.length);
    else if (t.includes(n.norm) && n.norm.length >= 3) score = 50 + Math.min(25, n.norm.length);
    else {
      const nWords = new Set(n.norm.split(' '));
      // Türkçe ekler için önek eşleşmesi ("aramaya" → "arama"); tek harfli sözcükler sayılmaz.
      let hit = 0;
      let matchedLen = 0;
      for (const w of tWords) {
        let best = nWords.has(w) ? w.length : 0;
        for (const x of nWords) {
          if (x.length >= 3 && w.length >= 3 && (x.startsWith(w) || w.startsWith(x))) {
            best = Math.max(best, Math.min(x.length, w.length));
          }
        }
        if (best > 0) {
          hit++;
          matchedLen += best;
        }
      }
      // Daha uzun eşleşme kazanır ("cumartesiye" → Cuma değil Cumartesi).
      if (tWords.length > 0 && hit / tWords.length >= 0.5) score = 40 + hit * 5 + Math.min(25, matchedLen);
    }
    if (score > 0 && n.focusable) score += 5;
    if (score > 0 && (!best || score > best.score)) best = { node: n, score };
  }
  return best && best.score >= 40 ? best.node : null;
}

const KNOWN_CHANNEL_HINT_RE =
  /^(?:trt|atv|show|star|kanal ?d|fox|now|tv ?8|teve ?2|beyaz|tv100|haber|halk|sozcu|cnn|ntv|a ?haber|a ?spor|tlc|dmax|360|kanal ?7|ulke|tgrt|bloomberg|ekotürk|cine|minika|cartoon)\b|\d/;

function looksLikeChannelName(target: string): boolean {
  const t = normLabel(target);
  return t.length >= 2 && t.split(' ').length <= 3 && KNOWN_CHANNEL_HINT_RE.test(t);
}

type TvKeyPlan = Array<[string, number]>;

/** Odaklı öğeden hedefe gitmek için gereken ok tuşlarını satır/sütun sayarak çıkarır. */
export function planTvFocusMoves(nodes: readonly TvUiNode[], current: TvUiNode, target: TvUiNode): TvKeyPlan {
  // Yan menü şeritleri ve ekranı kaplayan kaplar satır sayımını bozar.
  const focusables = nodes.filter(
    (n) => (n.focusable || n.focused) && n.y2 - n.y1 <= 700 && n.x2 - n.x1 <= 1400
  );
  // Satırları dikey merkezlerine göre kümele.
  const bands: number[] = [];
  for (const y of focusables.map(centerY).sort((a, b) => a - b)) {
    const last = bands[bands.length - 1];
    if (last === undefined || y - last > 40) bands.push(y);
  }
  const bandOf = (n: TvUiNode) => {
    const y = centerY(n);
    let best = 0;
    bands.forEach((b, i) => {
      if (Math.abs(b - y) < Math.abs((bands[best] ?? 0) - y)) best = i;
    });
    return best;
  };
  const plan: TvKeyPlan = [];
  const rowDelta = bandOf(target) - bandOf(current);
  if (rowDelta !== 0 && Math.abs(centerY(target) - centerY(current)) > 40) {
    plan.push([rowDelta > 0 ? 'KEYCODE_DPAD_DOWN' : 'KEYCODE_DPAD_UP', Math.min(6, Math.abs(rowDelta))]);
    // Satır değişince yataydaki yer belirsizleşir: doğrulamadan sonra sütun ayarlanır.
    return plan;
  }
  const row = focusables
    .filter((n) => Math.abs(centerY(n) - centerY(target)) <= 40 || Math.abs(centerY(n) - centerY(current)) <= 40)
    .sort((a, b) => centerX(a) - centerX(b));
  const idx = (n: TvUiNode) => row.findIndex((r) => containsCenter(r, n) || containsCenter(n, r));
  const from = idx(current);
  const to = idx(target);
  const colDelta =
    from >= 0 && to >= 0 ? to - from : Math.round((centerX(target) - centerX(current)) / Math.max(60, current.x2 - current.x1));
  if (colDelta !== 0) plan.push([colDelta > 0 ? 'KEYCODE_DPAD_RIGHT' : 'KEYCODE_DPAD_LEFT', Math.min(12, Math.abs(colDelta))]);
  else if (Math.abs(centerY(target) - centerY(current)) > 10) {
    plan.push([centerY(target) > centerY(current) ? 'KEYCODE_DPAD_DOWN' : 'KEYCODE_DPAD_UP', 1]);
  }
  return plan;
}

function centerX(n: TvUiNode): number {
  return (n.x1 + n.x2) / 2;
}
function centerY(n: TvUiNode): number {
  return (n.y1 + n.y2) / 2;
}
function containsCenter(outer: TvUiNode, inner: TvUiNode): boolean {
  const cx = centerX(inner);
  const cy = centerY(inner);
  return cx >= outer.x1 && cx <= outer.x2 && cy >= outer.y1 && cy <= outer.y2;
}

/** Türkçe/İngilizce uygulama adlarını Android TV paket adlarıyla eşler (TV'deki kurulu listeye bakmadan). */
export function resolveTvAppTarget(rawApp: string): TvAppMapping | null {
  const entry = findCatalogEntry(rawApp);
  if (!entry) return null;
  return {
    displayName: entry.displayName,
    canonicalKey: entry.canonicalKey,
    packageName: entry.packages[0] as string,
  };
}

/**
 * `dumpsys media_session` çıktısında verilen paketin oturum durumunu döndürür
 * (PLAYING, PAUSED, BUFFERING, NONE…); oturum yoksa `null`.
 */
export function readTvMediaSessionState(dump: string, packageName: string): string | null {
  const marker = `package=${packageName}`;
  const idx = dump.indexOf(marker);
  if (idx < 0) return null;
  const nextIdx = dump.indexOf('package=', idx + marker.length);
  const block = dump.slice(idx, nextIdx > idx ? nextIdx : idx + 2_000);
  const match = /state=PlaybackState \{state=([A-Z_]+)/.exec(block);
  return match?.[1] ?? null;
}

/** `input text` için güvenli ASCII metin (boşluklar %s); Türkçe harfler katlanır. */
export function toTvInputText(raw: string): string {
  return foldAscii(raw)
    .replace(/[^a-z0-9 .,@_-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
    .replace(/ /g, '%s');
}

const TV_SHELL_SAFE_URL_RE = /^(?:https:\/\/|spotify:)[A-Za-z0-9:/?=&%._~+-]+$/;
const TV_YOUTUBE_VIDEO_ID_RE = /"videoId":"([A-Za-z0-9_-]{11})"/;

function encodeStrict(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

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
      join(home, 'Android', 'Sdk', 'platform-tools'),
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

const TV_DISCOVER_COOLDOWN_MS = 15_000;

/** MAC adresini 6 baytlık Buffer'a çevirir; macOS `arp -a` tek haneli baytlarını (ör. `44:f:...`) da kabul eder. */
function parseMacBytes(raw: string): Buffer | null {
  const parts = raw.trim().toLowerCase().split(/[:-]/);
  if (parts.length !== 6) return null;
  const bytes = Buffer.alloc(6);
  for (let i = 0; i < 6; i++) {
    const part = parts[i];
    if (!part || !/^[0-9a-f]{1,2}$/.test(part)) return null;
    bytes[i] = Number.parseInt(part, 16);
  }
  return bytes;
}

function normalizeMacHex(raw: string): string | null {
  const bytes = parseMacBytes(raw);
  return bytes ? bytes.toString('hex') : null;
}

/** `arp -a` çıktısından hedef MAC adresine ait IPv4 adresini ayıklar. */
export function parseArpIpForMac(arpOutput: string, targetMac: string): string | null {
  const wanted = normalizeMacHex(targetMac);
  if (!wanted) return null;
  for (const line of arpOutput.split(/\r?\n/)) {
    const ipMatch = /\((\d{1,3}(?:\.\d{1,3}){3})\)\s+at\s+([0-9a-fA-F:]{7,17})/.exec(line);
    if (!ipMatch?.[1] || !ipMatch[2]) continue;
    if (normalizeMacHex(ipMatch[2]) === wanted) {
      return ipMatch[1];
    }
  }
  return null;
}

function extractHostAndPort(target: string, fallbackPort = 5555): { host: string; port: number } {
  const trimmed = target.trim();
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx > 0) {
    const port = Number.parseInt(trimmed.slice(colonIdx + 1), 10);
    if (Number.isFinite(port) && port > 0 && port <= 65535) {
      return { host: trimmed.slice(0, colonIdx), port };
    }
  }
  return { host: trimmed, port: fallbackPort };
}

function subnetBroadcastForIp(ip: string): string | null {
  const m = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/.exec(ip.trim());
  return m?.[1] ? `${m[1]}.255` : null;
}

/** Yerel ağda standart UDP Wake-on-LAN (magic packet) gönderir. */
async function defaultSendTvWol(mac: string, broadcastIps: readonly string[]): Promise<boolean> {
  const macBytes = parseMacBytes(mac);
  if (!macBytes) return false;
  const packet = Buffer.alloc(6 + 16 * 6);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i++) {
    macBytes.copy(packet, 6 + i * 6);
  }
  const targets = [...new Set(['255.255.255.255', ...broadcastIps.filter(Boolean)])];
  return new Promise<boolean>((resolve) => {
    const socket = createSocket('udp4');
    let sentAny = false;
    let pending = targets.length * 2;
    const finish = () => {
      try {
        socket.close();
      } catch {
        // yoksay
      }
      resolve(sentAny);
    };
    socket.on('error', () => finish());
    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
      } catch {
        // bazı ortamlarda broadcast ayarı hata verebilir; yine de dene
      }
      for (const host of targets) {
        for (const port of [9, 7]) {
          socket.send(packet, 0, packet.length, port, host, (err) => {
            if (!err) sentAny = true;
            pending--;
            if (pending <= 0) finish();
          });
        }
      }
    });
  });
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
  private tvBekciUrl: string | null;
  private tvAdbTarget: string;
  private readonly tvHostname: string;
  private readonly tvMac: string;
  private readonly sendTvWolFn: (mac: string, broadcastIps: readonly string[]) => Promise<boolean>;
  private lastTvDiscoverAt = 0;
  private readonly dropnioUrl: string | null;
  private readonly merceHealthUrl: string | null;
  private readonly canselleraiHealthUrl: string | null;
  private readonly hermesForwardUrl: string | null;
  private readonly huaweiSshHost: string;
  private readonly mediaOutputDir: string;
  readonly vacuum: HeySovraVacuumController;
  readonly smartHome: HeySovraSmartHomeController;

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
    this.tvHostname = sanitizeSingleLine(
      deps.tvHostname ?? process.env.TV_HOSTNAME ?? DEFAULT_TV_HOSTNAME,
      128
    );
    this.tvMac = sanitizeSingleLine(deps.tvMac ?? process.env.TV_MAC ?? DEFAULT_TV_MAC, 32);
    this.sendTvWolFn = deps.sendTvWol ?? defaultSendTvWol;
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
    this.smartHome =
      deps.smartHomeController ??
      new HeySovraSmartHomeController({
        fetchFn: this.fetchFn,
        now: this.now,
        ...(deps.logger ? { logger: deps.logger } : {}),
        getVacuumStatusSummary: async () => {
          const cfg = await this.vacuum.getConfigSummary({ scanLan: false });
          if (!cfg.configured) return null;
          const res = await this.vacuum.execute({ action: 'status' });
          return res.ok ? res.summary : null;
        },
        getVacuumInspectSummary: async () => {
          const cfg = await this.vacuum.getConfigSummary({ scanLan: false });
          if (!cfg.configured) return null;
          const res = await this.vacuum.execute({ action: 'inspect' });
          return res.ok ? res.summary : null;
        },
      });
    this.vacuum =
      deps.vacuumController ??
      new HeySovraVacuumController({
        fetchFn: this.fetchFn,
        now: this.now,
        getXiaomiCloudAuth: () => this.smartHome.getXiaomiCloudAuth(),
        ...(deps.logger ? { logger: deps.logger } : {}),
      });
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

  // 2. TV KONTROL SESLİ KUMANDA (doğrudan ADB -> tv-kopru / TV Bekçi yedeği)

  /**
   * Evdeki Google TV'yi sesle yönetir. Önce kablosuz ADB (en hızlı ve tam yetenekli yol;
   * bağlantı düşmüşse kendini yeniden bağlar, TV uyuyorsa önce uyandırır); ADB yoksa
   * tv-kopru / TV Bekçi HTTP köprülerine düşer.
   */
  async tvControl(request: TvControlRequest): Promise<EcosystemActionResult> {
    if (request.action === 'health') {
      const adbOk = await this.isTvAdbReachable();
      if (adbOk) {
        const awake = await this.readTvAwake();
        return {
          ok: true,
          summary: awake
            ? 'Televizyon açık ve komut göndermeye hazır.'
            : 'Televizyon uyku modunda ama bağlı; "televizyonu aç" dersen uyandırırım.',
          data: { adb: true, awake },
        };
      }
      return this.tvControlViaBridges(request);
    }

    if (!(await this.isTvAdbReachable())) {
      if (['power_on', 'open_app', 'power_off', 'volume_up', 'volume_down', 'mute', 'play_pause', 'home', 'back'].includes(request.action)) {
        return this.tvControlViaBridges(request);
      }
      return {
        ok: false,
        summary: 'Televizyona şu an ulaşılamıyor; TV prize takılı ve aynı ağdayken tekrar dene.',
      };
    }

    switch (request.action) {
      case 'power_on': {
        const wasAwake = await this.readTvAwake();
        // TCL "ekransız mod"dan dönüşte Android uyanık görünse de panel kapalı kalabiliyor;
        // uyandırma tuşu zararsız olduğu için her durumda gönderilir.
        await this.tvKey('KEYCODE_WAKEUP');
        return {
          ok: true,
          summary: wasAwake ? 'Zaten açık.' : 'Açtım.',
          data: { via: 'adb', action: 'power_on' },
        };
      }
      case 'open_app':
        return this.tvOpenApp(request.app ?? '');
      case 'youtube_play':
        return this.tvYoutubePlay(request.query ?? '', false);
      case 'music_play': {
        const appName = cleanTvAppName(request.app ?? '');
        if (/spotif|spoti/.test(appName)) return this.tvSpotifySearch(request.query ?? '');
        return this.tvYoutubePlay(request.query ?? '', true);
      }
      case 'volume_set':
        return this.tvVolumeSet(request.level);
      case 'type_text':
        return this.tvTypeText(request.text ?? request.query ?? '');
      case 'list_apps':
        return this.tvListApps();
      case 'mute':
      case 'unmute':
        return this.tvSetMuted(request.action === 'mute');
      case 'channel_number':
        return this.tvTuneNumber(request.level ?? Number(request.query ?? NaN));
      case 'channel':
        return this.tvTuneNamedChannel(request.query ?? request.app ?? '', request.level);
      case 'search':
        return this.tvGlobalSearch(request.query ?? request.text ?? '');
      case 'screen':
        return this.tvScreenCommand(request.query ?? request.text ?? '');
      case 'screen_describe':
        return this.tvDescribeScreen();
      case 'volume_up': {
        // Ses kapalıyken "sesi aç" önce sesi geri açar.
        await this.ensureTvAwake();
        const dump = await this.tvAdb(['shell', 'dumpsys audio | grep -A1 "^- STREAM_MUSIC"']);
        if (/Muted: true/.test(dump?.stdout ?? '')) {
          await this.tvKey('KEYCODE_VOLUME_UP');
          await this.tvKey('KEYCODE_VOLUME_DOWN');
        }
        break;
      }
      default:
        break;
    }

    const keySpec = TV_KEYCODE_MAP[request.action as TvKeyAction];
    if (!keySpec) {
      return { ok: false, summary: 'Bu televizyon komutunu anlayamadım.' };
    }
    if (request.action !== 'power_off') await this.ensureTvAwake();
    const repeat = Math.max(1, Math.min(30, Math.round(request.repeat ?? keySpec.repeat ?? 1)));
    const ok = await this.tvKey(keySpec.keycode, repeat);
    return ok
      ? { ok: true, summary: keySpec.labelTr, data: { via: 'adb', keycode: keySpec.keycode, repeat } }
      : { ok: false, summary: 'Televizyona komut gönderilemedi; birazdan tekrar dene.' };
  }

  private tvSleep(ms: number): Promise<void> {
    return this.deps.sleep ? this.deps.sleep(ms) : new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** DHCP IP değişiminde yerel DNS adı veya ARP/MAC eşleşmesiyle güncel TV IP'sini bulur. */
  private async discoverTvIp(): Promise<string | null> {
    if (this.deps.discoverTvIp) {
      return this.deps.discoverTvIp().catch(() => null);
    }
    if (this.tvHostname) {
      try {
        const looked = await dnsLookup(this.tvHostname, { family: 4 });
        if (looked?.address) return looked.address;
      } catch {
        // yerel DNS çözümlenemediyse ARP tablosuna düş
      }
    }
    if (this.tvMac) {
      const arpBin = this.resolveBinary('arp') ?? '/usr/sbin/arp';
      const arpRes = await this.execFile(arpBin, ['-a'], { timeoutMs: 2_000 }).catch(() => null);
      if (arpRes?.ok) {
        const ip = parseArpIpForMac(arpRes.stdout, this.tvMac);
        if (ip) return ip;
      }
    }
    return null;
  }

  private async maybeRefreshTvTarget(): Promise<boolean> {
    const now = this.now();
    if (now - this.lastTvDiscoverAt < TV_DISCOVER_COOLDOWN_MS) return false;
    this.lastTvDiscoverAt = now;
    const discovered = await this.discoverTvIp();
    if (!discovered) return false;
    const { host, port } = extractHostAndPort(this.tvAdbTarget, 5555);
    if (discovered === host) return false;
    this.tvAdbTarget = `${discovered}:${port}`;
    this.tvBekciUrl = isSafeHttpEndpoint(`http://${discovered}:9093`) ?? this.tvBekciUrl;
    this.deps.logger?.info('TV adresi yerel ağda otomatik güncellendi', {
      previousHost: host,
      tvAdbTarget: this.tvAdbTarget,
    });
    return true;
  }

  /** `adb -s <TV> ...` çalıştırır; bağlantı düşmüşse önce yeniden bağlanır, olmazsa yerel ağda yeni TV IP'sini arar. */
  private async tvAdb(args: readonly string[], timeoutMs = TV_ADB_TIMEOUT_MS): Promise<EcosystemExecResult | null> {
    const adbBin = this.resolveBinary('adb');
    if (!adbBin || !this.tvAdbTarget) return null;
    const run = () => this.execFile(adbBin, ['-s', this.tvAdbTarget, ...args], { timeoutMs });
    let res = await run();
    if (
      !res.ok &&
      /not found|offline|unauthori|no devices|closed|refused|cannot connect|failed to connect|protocol fault|device .* not/i.test(
        `${res.stderr} ${res.stdout}`
      )
    ) {
      await this.execFile(adbBin, ['connect', this.tvAdbTarget], { timeoutMs: 5_000 });
      res = await run();
      if (!res.ok && (await this.maybeRefreshTvTarget())) {
        await this.execFile(adbBin, ['connect', this.tvAdbTarget], { timeoutMs: 5_000 });
        res = await run();
      }
    }
    return res;
  }

  private async isTvAdbReachable(): Promise<boolean> {
    const res = await this.tvAdb(['get-state'], TV_TIMEOUT_MS);
    return Boolean(res?.ok && res.stdout.trim() === 'device');
  }

  private async readTvAwake(): Promise<boolean> {
    const res = await this.tvAdb(['shell', 'dumpsys power | grep mWakefulness=']);
    return Boolean(res?.ok && /mWakefulness=Awake/.test(res.stdout));
  }

  /** TV uykudaysa uyandırır ve arayüzün gelmesini bekler. */
  private async ensureTvAwake(): Promise<void> {
    if (await this.readTvAwake()) return;
    await this.tvKey('KEYCODE_WAKEUP');
    await this.tvSleep(2_500);
  }

  private async tvKey(keycode: string, repeat = 1): Promise<boolean> {
    const keys = Array.from({ length: Math.max(1, repeat) }, () => keycode);
    const res = await this.tvAdb(['shell', 'input', 'keyevent', ...keys]);
    return Boolean(res?.ok);
  }

  /** TV'de başlatılabilir (Leanback/launcher) uygulama paketleri; 10 dk önbelleklenir. */
  private tvPackagesCache: { at: number; packages: string[] } | null = null;

  private async listTvLaunchablePackages(): Promise<string[]> {
    if (this.tvPackagesCache && this.now() - this.tvPackagesCache.at < 10 * 60_000) {
      return this.tvPackagesCache.packages;
    }
    const res = await this.tvAdb(
      ['shell', 'cmd package query-activities --brief -a android.intent.action.MAIN -c android.intent.category.LEANBACK_LAUNCHER'],
      6_000
    );
    const packages = res?.ok
      ? [
          ...new Set(
            res.stdout
              .split('\n')
              .map((line) => line.trim())
              .filter((line) => line.includes('/'))
              .map((line) => line.split('/')[0] as string)
              .filter((pkg) => /^[A-Za-z0-9._]+$/.test(pkg))
          ),
        ]
      : [];
    if (packages.length > 0) this.tvPackagesCache = { at: this.now(), packages };
    return packages;
  }

  /** Uygulama adını TV'de kurulu pakete çözer: önce katalog, sonra paket adında bulanık arama. */
  private async resolveInstalledTvApp(
    rawApp: string
  ): Promise<{ displayName: string; packageName: string } | null> {
    const installed = await this.listTvLaunchablePackages();
    const entry = findCatalogEntry(rawApp);
    if (entry) {
      const pkg = entry.packages.find((candidate) => installed.includes(candidate)) ?? entry.packages[0];
      return pkg ? { displayName: entry.displayName, packageName: pkg } : null;
    }
    const name = cleanTvAppName(rawApp).replace(/\s+/g, '');
    if (name.length < 3) return null;
    const hit = installed.find((pkg) => pkg.toLowerCase().replace(/[._]/g, '').includes(name));
    return hit ? { displayName: cleanTvAppName(rawApp), packageName: hit } : null;
  }

  private async tvOpenApp(rawApp: string): Promise<EcosystemActionResult> {
    const app = await this.resolveInstalledTvApp(rawApp);
    if (!app) {
      return {
        ok: false,
        summary: `Televizyonda "${rawApp.trim() || 'bu'}" adında bir uygulama bulamadım.`,
      };
    }
    await this.ensureTvAwake();
    let res = await this.tvAdb([
      'shell',
      'monkey',
      '-p',
      app.packageName,
      '-c',
      'android.intent.category.LEANBACK_LAUNCHER',
      '1',
    ]);
    if (!res?.ok || /No activities found|monkey aborted/i.test(res.stdout)) {
      res = await this.tvAdb(['shell', 'monkey', '-p', app.packageName, '-c', 'android.intent.category.LAUNCHER', '1']);
    }
    if (!res?.ok || /No activities found|monkey aborted/i.test(res.stdout)) {
      return { ok: false, summary: `Televizyonda ${app.displayName} açılamadı.` };
    }
    return {
      ok: true,
      summary: `${app.displayName} açıldı.`,
      data: { via: 'adb', package: app.packageName },
    };
  }

  /** YouTube arama sonuç sayfasından ilk video kimliğini bulur (API anahtarı gerekmez). */
  private async findYoutubeVideoId(query: string): Promise<string | null> {
    const res = await fetchWithTimeout(
      this.fetchFn,
      `https://www.youtube.com/results?search_query=${encodeStrict(query)}&hl=tr&gl=TR`,
      {
        method: 'GET',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
          'Accept-Language': 'tr-TR,tr;q=0.9,en;q=0.8',
        },
      },
      6_000
    );
    if (!res?.ok) return null;
    return TV_YOUTUBE_VIDEO_ID_RE.exec(res.text)?.[1] ?? null;
  }

  private async readTvSessionState(packageName: string): Promise<string | null> {
    const res = await this.tvAdb(['shell', 'dumpsys media_session']);
    return res?.ok ? readTvMediaSessionState(res.stdout, packageName) : null;
  }

  private async waitForTvPlayback(packageName: string, maxMs: number): Promise<string | null> {
    let state: string | null = null;
    for (let waited = 0; waited <= maxMs; waited += 1_000) {
      state = await this.readTvSessionState(packageName);
      if (state === 'PLAYING') return state;
      await this.tvSleep(1_000);
    }
    return state;
  }

  /** YouTube / YouTube Music'te ilk sonucu doğrudan tam ekran oynatır. */
  private async tvYoutubePlay(rawQuery: string, music: boolean): Promise<EcosystemActionResult> {
    const query = rawQuery.replace(/\s+/g, ' ').trim();
    const appName = music ? 'YouTube Music' : 'YouTube';
    if (!query) {
      return this.tvOpenApp(appName);
    }
    const pkg = music ? 'com.google.android.youtube.tvmusic' : 'com.google.android.youtube.tv';
    const videoId = await this.findYoutubeVideoId(query);
    const url = videoId
      ? music
        ? `https://music.youtube.com/watch?v=${videoId}`
        : `https://www.youtube.com/watch?v=${videoId}`
      : `https://www.youtube.com/results?search_query=${encodeStrict(query)}`;
    if (!TV_SHELL_SAFE_URL_RE.test(url)) {
      return { ok: false, summary: `${appName} bağlantısı güvenli biçimde oluşturulamadı.` };
    }
    await this.ensureTvAwake();
    const start = await this.tvAdb(['shell', `am start -a android.intent.action.VIEW -d '${url}' ${pkg}`]);
    if (!start?.ok || /Error:/i.test(start.stdout)) {
      return { ok: false, summary: `Televizyonda ${appName} açılamadı.` };
    }
    if (!videoId) {
      return {
        ok: true,
        summary: `Televizyonda ${appName}'da "${query}" aramasını açtım.`,
        data: { via: 'adb', package: pkg, query },
      };
    }
    let state = await this.waitForTvPlayback(pkg, 7_000);
    if (state !== 'PLAYING' && (state === null || state === 'NONE' || state === 'STOPPED')) {
      // Soğuk açılışta "Kim izliyor?" profil ekranı çıkar: seçili hesabı onayla.
      await this.tvKey('KEYCODE_DPAD_CENTER');
      state = await this.waitForTvPlayback(pkg, 8_000);
    }
    return {
      ok: true,
      summary:
        state === 'PLAYING' ? `Açtım: ${query}.` : `Açılıyor: ${query}.`,
      data: { via: 'adb', package: pkg, videoId, playing: state === 'PLAYING' },
    };
  }

  /** Spotify'da aramayı açar (şarkı kimliği Spotify geliştirici anahtarı olmadan alınamıyor). */
  private async tvSpotifySearch(rawQuery: string): Promise<EcosystemActionResult> {
    const query = rawQuery.replace(/\s+/g, ' ').trim();
    if (!query) return this.tvOpenApp('Spotify');
    const uri = `spotify:search:${encodeStrict(query)}`;
    if (!TV_SHELL_SAFE_URL_RE.test(uri)) {
      return { ok: false, summary: 'Spotify araması güvenli biçimde oluşturulamadı.' };
    }
    await this.ensureTvAwake();
    const start = await this.tvAdb([
      'shell',
      `am start -a android.intent.action.VIEW -d '${uri}' com.spotify.tv.android`,
    ]);
    if (!start?.ok || /Error:/i.test(start.stdout)) {
      return { ok: false, summary: 'Televizyonda Spotify açılamadı.' };
    }
    return {
      ok: true,
      summary: `Spotify'da aradım: ${query}.`,
      data: { via: 'adb', package: 'com.spotify.tv.android', query },
    };
  }

  private async tvVolumeSet(rawLevel: number | undefined): Promise<EcosystemActionResult> {
    if (rawLevel === undefined || !Number.isFinite(rawLevel)) {
      return { ok: false, summary: 'Televizyonun sesini kaça ayarlayayım?' };
    }
    const target = Math.max(0, Math.min(100, Math.round(rawLevel)));
    await this.ensureTvAwake();
    const cur = await this.tvAdb(['shell', 'cmd media_session volume --stream 3 --get']);
    const current = Number(/volume is (\d+)/.exec(cur?.stdout ?? '')?.[1] ?? NaN);
    if (!Number.isFinite(current)) {
      return { ok: false, summary: 'Televizyonun şu anki ses seviyesini okuyamadım.' };
    }
    const diff = target - current;
    if (diff !== 0) {
      await this.tvKey(diff > 0 ? 'KEYCODE_VOLUME_UP' : 'KEYCODE_VOLUME_DOWN', Math.min(60, Math.abs(diff)));
    }
    return {
      ok: true,
      summary: `Ses ${target}.`,
      data: { via: 'adb', from: current, to: target },
    };
  }

  /**
   * Sessiz tuşu durum değiştirdiği için önce TV'nin gerçek sessiz durumu okunur. Sesi açmak için
   * ses aç + kıs tuşları kullanılır (bazı TCL modellerinde ikinci sessiz tuşu işlenmiyor).
   */
  private async tvSetMuted(mute: boolean): Promise<EcosystemActionResult> {
    await this.ensureTvAwake();
    const dump = await this.tvAdb(['shell', 'dumpsys audio | grep -A1 "^- STREAM_MUSIC"']);
    const muted = /Muted: true/.test(dump?.stdout ?? '');
    if (mute && !muted) await this.tvKey('KEYCODE_VOLUME_MUTE');
    if (!mute && muted) {
      await this.tvKey('KEYCODE_VOLUME_UP');
      await this.tvKey('KEYCODE_VOLUME_DOWN');
    }
    return {
      ok: true,
      summary: mute ? 'Sesi kapattım.' : 'Sesi açtım.',
      data: { via: 'adb', muted: mute },
    };
  }

  private async tvTypeText(raw: string): Promise<EcosystemActionResult> {
    const text = toTvInputText(raw);
    if (!text) return { ok: false, summary: 'Televizyona ne yazayım?' };
    await this.ensureTvAwake();
    const res = await this.tvAdb(['shell', 'input', 'text', text]);
    return res?.ok
      ? { ok: true, summary: 'Televizyondaki alana yazdım.', data: { via: 'adb' } }
      : { ok: false, summary: 'Televizyona yazı gönderilemedi.' };
  }

  private async tvListApps(): Promise<EcosystemActionResult> {
    const installed = await this.listTvLaunchablePackages();
    if (installed.length === 0) {
      return { ok: false, summary: 'Televizyondaki uygulama listesini alamadım.' };
    }
    const names = installed
      .map((pkg) => TV_APP_CATALOG.find((entry) => entry.packages.includes(pkg))?.displayName)
      .filter((name): name is string => Boolean(name));
    return {
      ok: true,
      summary: `Televizyonda şunlar var: ${[...new Set(names)].join(', ')}.`,
      data: { packages: installed },
    };
  }

  // --- Kanal, arama ve öğrenilen kanal adları ---

  private tvChannelMapCache: Record<string, number> | null = null;

  private get tvChannelStorePath(): string {
    return this.deps.tvChannelStorePath ?? join(homedir(), '.sovra', 'tv-kanallar.json');
  }

  private async loadTvChannelMap(): Promise<Record<string, number>> {
    if (this.tvChannelMapCache) return this.tvChannelMapCache;
    try {
      const raw = JSON.parse(await readFile(this.tvChannelStorePath, 'utf8')) as Record<string, unknown>;
      const map: Record<string, number> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === 'number' && Number.isInteger(v) && v > 0 && v < 10_000) map[k] = v;
      }
      this.tvChannelMapCache = map;
    } catch {
      this.tvChannelMapCache = {};
    }
    return this.tvChannelMapCache;
  }

  private async saveTvChannel(name: string, number: number): Promise<void> {
    const map = { ...(await this.loadTvChannelMap()), [name]: number };
    this.tvChannelMapCache = map;
    try {
      await mkdir(dirname(this.tvChannelStorePath), { recursive: true });
      await writeFile(this.tvChannelStorePath, JSON.stringify(map, null, 2), 'utf8');
    } catch {
      // Kalıcı yazılamazsa oturum boyunca bellekte kalır.
    }
  }

  /** Hızlı yolun bilinen kanal adlarını tanıması için öğrenilmiş adlar. */
  async listTvChannelNames(): Promise<string[]> {
    return Object.keys(await this.loadTvChannelMap());
  }

  private async isLiveTvForeground(): Promise<boolean> {
    const res = await this.tvAdb(['shell', 'dumpsys activity activities | grep topResumedActivity']);
    return Boolean(res?.ok && /com\.tcl\.tv\//.test(res.stdout));
  }

  /** Canlı TV'yi öne getirip kanal numarasını kumanda rakamlarıyla girer. */
  private async tvTuneNumber(rawNumber: number): Promise<EcosystemActionResult> {
    const number = Math.round(rawNumber);
    if (!Number.isFinite(number) || number <= 0 || number > 9_999) {
      return { ok: false, summary: 'Kaçıncı kanal?' };
    }
    await this.ensureTvAwake();
    if (!(await this.isLiveTvForeground())) {
      const opened = await this.tvOpenApp('canlı tv');
      if (!opened.ok) return opened;
      await this.tvSleep(2_500);
    }
    const digits = String(number)
      .split('')
      .map((d) => `KEYCODE_${d}`);
    const res = await this.tvAdb(['shell', 'input', 'keyevent', ...digits]);
    return res?.ok
      ? { ok: true, summary: `Kanal ${number}.`, data: { via: 'adb', channel: number } }
      : { ok: false, summary: 'Kanal değiştirilemedi.' };
  }

  /**
   * Kanalı adıyla açar ("ATV"). TCL kanal listesi dışarıya kapalı olduğundan numara bir kez
   * öğrenilir ("ATV 5") ve saklanır; sonra yalnız adı söylemek yeter.
   */
  private async tvTuneNamedChannel(rawName: string, learnNumber?: number): Promise<EcosystemActionResult> {
    const name = foldAscii(rawName)
      .replace(/\b(kanali|kanalini|kanal|kanalina|kanalinda|hd|yi|i|u|yu|ni|nu|ac|acar misin)\b/g, ' ')
      .replace(/[^a-z0-9 ]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!name) return { ok: false, summary: 'Hangi kanal?' };
    if (learnNumber !== undefined && Number.isFinite(learnNumber) && learnNumber > 0) {
      await this.saveTvChannel(name, Math.round(learnNumber));
      const tuned = await this.tvTuneNumber(learnNumber);
      return tuned.ok ? { ...tuned, summary: `${rawName.trim().toUpperCase()} kaydedildi, açtım.` } : tuned;
    }
    const map = await this.loadTvChannelMap();
    const number = map[name] ?? Object.entries(map).find(([k]) => k.replace(/\s+/g, '') === name.replace(/\s+/g, ''))?.[1];
    if (number) {
      const tuned = await this.tvTuneNumber(number);
      return tuned.ok ? { ...tuned, summary: `${rawName.trim().toUpperCase()} açtım.` } : tuned;
    }
    // Kanala benzemeyen ad ("House'u aç") büyük olasılıkla ekranda duran bir içeriktir.
    if (!looksLikeChannelName(name)) {
      const nodes = await this.readTvUi();
      const match = nodes ? findTvNode(nodes, name) : null;
      if (match && (await this.navigateTvFocusTo(match, nodes))) {
        await this.tvKey('KEYCODE_DPAD_CENTER');
        return { ok: true, summary: 'Tamam.', data: { via: 'ui', target: match.label } };
      }
    }
    return {
      ok: false,
      summary: `${rawName.trim().toUpperCase()} kaçıncı kanalda? Numarasını söyle, öğreneyim.`,
      data: { needsChannelNumber: name },
    };
  }

  /** Google TV'nin genel aramasını (tüm uygulamalarda) sorguyla açar. */
  private async tvGlobalSearch(rawQuery: string): Promise<EcosystemActionResult> {
    const query = foldAscii(rawQuery)
      .replace(/[^a-z0-9 ]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    if (!query) return { ok: false, summary: 'Ne arayayım?' };
    await this.ensureTvAwake();
    const res = await this.tvAdb([
      'shell',
      `am start -a android.search.action.GLOBAL_SEARCH --es query '${query}'`,
    ]);
    return res?.ok && !/Error:/i.test(res.stdout)
      ? { ok: true, summary: `Aradım: ${rawQuery.trim()}.`, data: { via: 'adb', query } }
      : { ok: false, summary: 'Arama açılamadı.' };
  }

  // --- TV ekranını görüp kumandayla yönlendirme ---

  /** TV arayüz ağacını (uiautomator) okur: yazılar, konumlar ve odaklanmış öğe. */
  private async readTvUi(): Promise<TvUiNode[] | null> {
    const res = await this.tvAdb(
      ['shell', 'uiautomator dump /sdcard/sovra-ui.xml >/dev/null 2>&1; cat /sdcard/sovra-ui.xml'],
      9_000
    );
    if (!res?.ok || !res.stdout.includes('<node')) return null;
    return parseTvUiNodes(res.stdout);
  }

  private async captureTvScreen(): Promise<{ mimeType: string; dataBase64: string } | null> {
    const adbBin = this.resolveBinary('adb');
    if (!adbBin) return null;
    const res = await this.execFile(adbBin, ['-s', this.tvAdbTarget, 'exec-out', 'screencap -p | base64'], {
      timeoutMs: 9_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (!res.ok || res.stdout.length < 1_000) return null;
    const png = Buffer.from(res.stdout.replace(/\s+/g, ''), 'base64');
    const shrunk = this.deps.shrinkScreenshot?.(png);
    return shrunk ?? { mimeType: 'image/png', dataBase64: png.toString('base64') };
  }

  private async pressTvKeys(keys: readonly string[]): Promise<void> {
    const codes = keys
      .map((k) => TV_VISION_KEYS[k.trim().toLowerCase()])
      .filter((c): c is string => Boolean(c))
      .slice(0, 12);
    if (codes.length > 0) await this.tvAdb(['shell', 'input', 'keyevent', ...codes]);
  }

  /**
   * "Şimdi değil'e bas", "S Sport'a gir", "House'u aç" gibi ekran komutları: önce ekrandaki
   * yazıları okuyup seçimi oklarla hedefe götürür (hızlı, yapay zekâsız); ekranda yazı
   * yoksa/eşleşmezse ekran görüntüsünü modele gösterip basılacak tuşları ondan alır.
   */
  private async tvScreenCommand(rawGoal: string): Promise<EcosystemActionResult> {
    const goal = rawGoal.replace(/\s+/g, ' ').trim();
    if (!goal) return { ok: false, summary: 'Ne yapayım?' };
    await this.ensureTvAwake();
    this.deps.tvVision?.warmUp?.();
    const target = extractScreenTarget(goal);
    // "Buraya tıkla / bunu seç": hedef söylenmedi, seçili öğeye basılır.
    if (!target && wantsActivation(goal)) {
      await this.tvKey('KEYCODE_DPAD_CENTER');
      return { ok: true, summary: 'Tamam.', data: { via: 'ok' } };
    }
    // Yazı ağacı yetmezse beklememek için ekran görüntüsünü aynı anda al.
    const shotPromise = this.deps.tvVision ? this.captureTvScreen().catch(() => null) : null;
    const nodes = await this.readTvUi();
    const match = nodes && target ? findTvNode(nodes, target) : null;
    if (match) {
      {
        const reached = await this.navigateTvFocusTo(match, nodes);
        if (reached) {
          if (wantsActivation(goal)) await this.tvKey('KEYCODE_DPAD_CENTER');
          return { ok: true, summary: 'Tamam.', data: { via: 'ui', target: match.label } };
        }
      }
    }
    // Ekranda hiç yoksa kanal olabilir ("TRT 1 aç").
    if (!match && target && looksLikeChannelName(target)) {
      return this.tvTuneNamedChannel(target);
    }
    return this.tvVisionCommand(goal, nodes, shotPromise);
  }

  /**
   * Odağı ok tuşlarıyla hedef öğeye taşır; ulaşınca true. Ekranı okumak ~2,5 sn sürdüğü
   * için adımları tek tek değil, satır/sütun sayarak toplu basar ve sonra bir kez doğrular.
   * Satırlar kaydıkça hedefin yeri değiştiğinden her okumada hedefi adıyla yeniden bulur.
   */
  private async navigateTvFocusTo(initial: TvUiNode, firstNodes?: TvUiNode[] | null): Promise<boolean> {
    let nodes = firstNodes ?? (await this.readTvUi());
    let lastFocusKey = '';
    let lastWasHorizontal = false;
    for (let round = 0; round < 3 && nodes; round++) {
      // Hedefi birebir adıyla yeniden bul (bulanık eşleşme kayan şeritte komşu kartı seçebilir).
      const target = round === 0 ? initial : nodes.find((n) => n.norm === initial.norm) ?? null;
      const current = nodes.find((n) => n.focused);
      if (!current) return false;
      const focusKey = `${current.label}|${current.x1},${current.y1},${current.x2},${current.y2}`;
      if (!target) {
        // Yalnız yatay kaydırdık ve hedef kart kayboldu: kayan şeritte odaklanınca büyüyüp
        // önizlemeye dönüştü (S Sport kanal şeridi gibi); hedef artık odaktadır.
        return lastWasHorizontal;
      }
      if (containsCenter(current, target) || containsCenter(target, current)) return true;
      if (focusKey === lastFocusKey && !lastWasHorizontal) return false;
      lastFocusKey = focusKey;
      const plan = planTvFocusMoves(nodes, current, target);
      if (plan.length === 0) return false;
      for (const [key, count] of plan) await this.tvKey(key, count);
      lastWasHorizontal = plan.every(([key]) => key === 'KEYCODE_DPAD_LEFT' || key === 'KEYCODE_DPAD_RIGHT');
      await this.tvSleep(250);
      nodes = await this.readTvUi();
    }
    return false;
  }

  /** Ekran görüntüsüyle modelden tuş dizisi alır; en çok iki tur. */
  private async tvVisionCommand(
    goal: string,
    firstNodes: TvUiNode[] | null,
    firstShot?: Promise<{ mimeType: string; dataBase64: string } | null> | null
  ): Promise<EcosystemActionResult> {
    const vision = this.deps.tvVision;
    if (!vision) return { ok: false, summary: 'Ekranı şu an göremiyorum.' };
    let nodes = firstNodes;
    let lastSay = '';
    const startedAt = Date.now();
    for (let round = 0; round < 2; round++) {
      // Sesli tur 26 sn ile sınırlı: ikinci bakış ancak süre kaldıysa.
      if (round > 0 && Date.now() - startedAt > 9_000) break;
      const shot = (round === 0 && firstShot ? await firstShot : null) ?? (await this.captureTvScreen());
      if (!shot) return { ok: false, summary: 'Ekran görüntüsü alınamadı.' };
      const focused = nodes?.find((n) => n.focused)?.label ?? '';
      const visible = (nodes ?? [])
        .filter((n) => n.label)
        .slice(0, 40)
        .map((n) => `${n.focused ? '[SEÇİLİ] ' : ''}${n.label} @${centerX(n)},${centerY(n)}`)
        .join('\n');
      const prompt = [
        'Sen evdeki Android TV (Google TV) için sesli kumandasın. Ekte TV ekranının görüntüsü var (1920x1080).',
        'Seçili (odaklı) öğe genelde beyaz çerçeveli, büyütülmüş veya parlak görünür.',
        focused ? `Seçili öğe: ${focused}` : '',
        visible ? `Ekranda okunan yazılar (konumlarıyla):\n${visible}` : '',
        `Kullanıcının isteği: "${goal}"`,
        'Bu isteği yapmak için basılacak kumanda tuşlarını sırayla ver. Kullanılabilir tuşlar: up, down, left, right, ok, back, home, play_pause.',
        'Sadece şu JSON\'u döndür: {"target":"basılacak öğenin ekranda okunan adı (listede varsa birebir)","keys":["right","ok"],"say":"en fazla 4 kelime Türkçe","done":true}',
        'Hedef yukarıdaki yazı listesinde varsa target alanını doldurman yeterli, keys boş kalabilir; yoksa target boş, keys dolu olsun.',
        'done=false yalnız tuşlardan sonra ekranı yeniden görmen gerekiyorsa. İstek ekranda yapılamıyorsa keys boş ve say kısa açıklama olsun.',
      ]
        .filter(Boolean)
        .join('\n');
      let reply: { target?: unknown; keys?: unknown; say?: unknown; done?: unknown } = {};
      try {
        const raw = await vision.ask(prompt, shot);
        const json = raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1);
        reply = JSON.parse(json) as typeof reply;
      } catch {
        return { ok: false, summary: 'Ekranı anlayamadım.' };
      }
      const keys = Array.isArray(reply.keys) ? reply.keys.map(String) : [];
      lastSay = typeof reply.say === 'string' ? reply.say.trim().slice(0, 60) : '';
      // Model ekrandaki bir yazıyı işaret ettiyse oraya hesaplanan yolla git (tuş saymaktan güvenilir).
      const named = typeof reply.target === 'string' && nodes ? findTvNode(nodes, reply.target) : null;
      if (named && (await this.navigateTvFocusTo(named, nodes))) {
        if (wantsActivation(goal)) await this.tvKey('KEYCODE_DPAD_CENTER');
        return { ok: true, summary: lastSay || 'Tamam.', data: { via: 'vision-ui', target: named.label } };
      }
      if (keys.length === 0) return { ok: false, summary: lastSay || 'Ekranda bulamadım.' };
      await this.pressTvKeys(keys);
      if (reply.done !== false) break;
      await this.tvSleep(900);
      nodes = await this.readTvUi();
    }
    return { ok: true, summary: lastSay || 'Tamam.', data: { via: 'vision' } };
  }

  /** "Ekranda ne var?" — ekranı kısaca anlatır. */
  private async tvDescribeScreen(): Promise<EcosystemActionResult> {
    await this.ensureTvAwake();
    const nodes = await this.readTvUi();
    const vision = this.deps.tvVision;
    const shot = vision ? await this.captureTvScreen() : null;
    if (vision && shot) {
      try {
        const raw = await vision.ask(
          'Ekte evdeki TV ekranının görüntüsü var. Hangi uygulamada olduğunu, seçili öğeyi ve ekranda öne çıkanı en fazla iki kısa Türkçe cümleyle anlat. Sadece cümleleri yaz.',
          shot
        );
        const text = raw.replace(/\s+/g, ' ').trim().slice(0, 240);
        if (text) return { ok: true, summary: text, data: { via: 'vision' } };
      } catch {
        // Yazı ağacına düş.
      }
    }
    const focused = nodes?.find((n) => n.focused && n.label)?.label;
    const labels = (nodes ?? []).filter((n) => n.label).slice(0, 6).map((n) => n.label);
    if (!labels.length) return { ok: false, summary: 'Ekranı okuyamadım.' };
    return {
      ok: true,
      summary: `${focused ? `Seçili: ${focused}. ` : ''}Ekranda: ${labels.join(', ')}.`,
      data: { via: 'ui' },
    };
  }

  /** Eski köprü yolunun ve sağlık denetiminin kullandığı basit ADB çağrısı. */
  private async runTvAdb(subArgs: readonly string[]): Promise<boolean> {
    const res = await this.tvAdb(subArgs);
    return Boolean(res?.ok);
  }


  /** ADB'ye ulaşılamadığında tv-kopru / TV Bekçi HTTP köprüleriyle temel komutlar. */
  private async tvControlViaBridges(request: TvControlRequest): Promise<EcosystemActionResult> {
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
      if (this.tvMac) {
        const { host } = extractHostAndPort(this.tvAdbTarget, 5555);
        const subnetBcast = subnetBroadcastForIp(host);
        const wolOk = await this.sendTvWolFn(
          this.tvMac,
          [subnetBcast ?? '', host].filter(Boolean)
        ).catch(() => false);
        if (wolOk) {
          return {
            ok: true,
            summary: 'Televizyona yerel ağdan uyandırma sinyali gönderdim; birkaç saniye içinde açılacaktır.',
            data: { via: 'wol', action: 'power_on', mac: this.tvMac },
          };
        }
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

    if (!(request.action in TV_KEYCODE_MAP)) {
      return {
        ok: false,
        summary: 'Televizyona şu an ulaşılamıyor; TV açık ve aynı ağa bağlı olduğunda tekrar deneyebilirsin.',
      };
    }
    const keySpec = TV_KEYCODE_MAP[request.action as TvKeyAction];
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

  /** Evdeki akıllı robot süpürgeyi (Xiaomi / Mi Home) yerel ağ üzerinden kontrol eder. */
  async vacuumControl(request: VacuumControlRequest): Promise<EcosystemActionResult> {
    return this.vacuum.execute(request);
  }

  /** Evdeki diğer akıllı ev cihazlarını (hava temizleyici, kedi tuvaleti, mama kabı, beyaz eşyalar) yönetir. */
  async smartHomeControl(request: SmartHomeControlRequest): Promise<EcosystemActionResult> {
    return this.smartHome.execute(request);
  }

  /** Smart Life canlı olay dinleyicisini (kedi kilosu & ziyaret takibi) başlatır. */
  startSmartHomeTracking(): void {
    this.smartHome.startLiveTracking();
  }

  /** Arka plandaki akıllı ev dinleyicilerini temizce kapatır. */
  dispose(): void {
    this.smartHome.dispose();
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
