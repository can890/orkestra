import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Logger } from '@orkestra/shared/logger';
import { createIcseePort, type IcseePort } from './icsee-feeder';
import { encodeQr, qrToSvgPath } from '@core/features/remote-access/api/qr-code';
import {
  controlRefrigerator,
  createSmartThingsPort,
  type RefrigeratorSnapshot,
  type SmartThingsHistoryEvent,
  type SmartThingsPort,
} from './smartthings-refrigerator';
import {
  formatCatWeightKg,
  formatDurationSecTr,
  formatTurkishDateTime,
  SmartHomeHistoryStore,
  TuyaSharingMqClient,
  type TuyaMqBrokerConfig,
} from './smart-home-history';
import {
  callXiaomiCloudEncrypted,
  createUdpMiioTransport,
  discoverXiaomiCloudDevices,
  fetchMiotSpecDocument,
  fetchServiceTokenFromLocation,
  generateXiaomiAgent,
  stripXiaomiJsonPrefix,
  type MiioTransport,
  type VacuumDiscoveredCloudDevice,
} from './vacuum-control';

export type SmartHomeProviderId =
  | 'google_home'
  | 'xiaomi'
  | 'smart_life'
  | 'smartthings'
  | 'haier_hon'
  | 'beko_homewhiz'
  | 'icsee';

export type SmartHomeDeviceKind =
  | 'air_purifier'
  | 'cat_litter_box'
  | 'pet_feeder'
  | 'refrigerator'
  | 'washer'
  | 'dryer'
  | 'dishwasher'
  | 'other';

export type SmartHomeActionKind =
  | 'status'
  | 'inspect'
  | 'history'
  | 'maintenance'
  | 'list_programs'
  | 'list_scenes'
  | 'trigger_scene'
  | 'turn_on'
  | 'turn_off'
  | 'start'
  | 'pause'
  | 'resume'
  | 'stop'
  | 'clean'
  | 'empty'
  | 'deodorize'
  | 'feed'
  | 'set_mode'
  | 'set_fan'
  | 'set_fan_level'
  | 'set_temperature'
  | 'rapid_cool_on'
  | 'rapid_cool_off'
  | 'rapid_freeze_on'
  | 'rapid_freeze_off'
  | 'set_child_lock'
  | 'set_display'
  | 'set_sound'
  | 'set_light'
  | 'set_auto_clean'
  | 'set_delay'
  | 'set_vacation_mode'
  | 'set_door_alarm'
  | 'set_energy_saving'
  | 'self_check'
  | 'reset_filter'
  | 'home_status';

export const SMART_HOME_DEVICE_KINDS: ReadonlySet<SmartHomeDeviceKind> = new Set([
  'air_purifier',
  'cat_litter_box',
  'pet_feeder',
  'refrigerator',
  'washer',
  'dryer',
  'dishwasher',
  'other',
]);

export const SMART_HOME_ACTION_KINDS: ReadonlySet<SmartHomeActionKind> = new Set([
  'status',
  'inspect',
  'history',
  'maintenance',
  'list_programs',
  'list_scenes',
  'trigger_scene',
  'turn_on',
  'turn_off',
  'start',
  'pause',
  'resume',
  'stop',
  'clean',
  'empty',
  'deodorize',
  'feed',
  'set_mode',
  'set_fan',
  'set_fan_level',
  'set_temperature',
  'rapid_cool_on',
  'rapid_cool_off',
  'rapid_freeze_on',
  'rapid_freeze_off',
  'set_child_lock',
  'set_display',
  'set_sound',
  'set_light',
  'set_auto_clean',
  'set_delay',
  'set_vacation_mode',
  'set_door_alarm',
  'set_energy_saving',
  'self_check',
  'reset_filter',
  'home_status',
]);

export type SmartHomeControlRequest = {
  readonly target: SmartHomeDeviceKind | 'all';
  readonly action: SmartHomeActionKind;
  readonly mode?: string;
  readonly fanLevel?: 'low' | 'medium' | 'high';
  readonly fanSpeed?: number;
  readonly portions?: number;
  readonly zone?: 'fridge' | 'freezer';
  readonly temperature?: number;
  readonly deviceName?: string;
  readonly enabled?: boolean;
  readonly displayLevel?: 'off' | 'dim' | 'bright';
  readonly lightLevel?: 'low' | 'medium' | 'high';
  readonly lightSetting?: 'interior' | 'night' | 'gradual';
  readonly delaySeconds?: number;
  readonly delayMinutes?: number;
  readonly alarmSound?: number;
  readonly energyLevel?: number;
  readonly program?: string;
  readonly spinSpeed?: number;
  readonly dryLevel?: string;
  readonly steam?: boolean;
  readonly antiCrease?: boolean;
  readonly sceneName?: string;
};

export type SmartHomeControlResult = {
  readonly ok: boolean;
  readonly summary: string;
  readonly data?: Record<string, unknown>;
};

/* -------------------------------------------------------------------------- */
/*  Kalıcı Yapılandırma Tipleri (~/.sovra/smart-home.json, 0600)              */
/* -------------------------------------------------------------------------- */

export type MiotPropSpec = {
  readonly siid: number;
  readonly piid: number;
  readonly valueList?: ReadonlyArray<{ readonly value: number; readonly description: string }>;
};

export type XiaomiAirPurifierMiotSpec = {
  readonly model: string;
  readonly urn?: string;
  readonly fetchedAt: number;
  readonly on?: MiotPropSpec;
  readonly fault?: MiotPropSpec;
  readonly mode?: MiotPropSpec;
  readonly fanLevel?: MiotPropSpec;
  readonly pm25?: MiotPropSpec;
  readonly temperature?: MiotPropSpec;
  readonly humidity?: MiotPropSpec;
  readonly filterLife?: MiotPropSpec;
  readonly filterUsedHours?: MiotPropSpec;
  readonly filterLeftDays?: MiotPropSpec;
  readonly alarm?: MiotPropSpec;
  readonly childLock?: MiotPropSpec;
  readonly screenBrightness?: MiotPropSpec;
  readonly motorRpm?: MiotPropSpec;
  readonly favoriteLevel?: MiotPropSpec;
  readonly resetFilterAction?: { readonly siid: number; readonly aiid: number };
};

export type StoredXiaomiDevice = {
  readonly did: string;
  readonly name: string;
  readonly model: string;
  readonly kind: SmartHomeDeviceKind;
  readonly token: string;
  readonly localIp: string;
  readonly mac?: string;
  readonly server: string;
  readonly miotSpec?: XiaomiAirPurifierMiotSpec;
};

export type StoredXiaomiCloudAuth = {
  readonly userId: string;
  readonly ssecurity: string;
  readonly serviceToken: string;
  readonly agent: string;
  readonly updatedAt: number;
};

export type StoredTuyaDpSpec = {
  readonly code: string;
  readonly type: string;
  readonly values?: string;
};

export type StoredSmartLifeDevice = {
  readonly id: string;
  readonly name: string;
  readonly category: string;
  readonly productName?: string;
  readonly kind: SmartHomeDeviceKind;
  readonly online?: boolean;
  readonly functions?: readonly StoredTuyaDpSpec[];
  readonly statusSpecs?: readonly StoredTuyaDpSpec[];
};

export type StoredSmartLifeConfig = {
  readonly userCode: string;
  readonly endpoint: string;
  readonly uid: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expireTimeMs: number;
  readonly terminalId?: string;
  readonly devices: readonly StoredSmartLifeDevice[];
  readonly updatedAt: number;
};

export type StoredSmartThingsDevice = {
  readonly deviceId: string;
  readonly name: string;
  readonly label?: string;
  readonly kind: SmartHomeDeviceKind;
  readonly capabilities: readonly string[];
  readonly components?: readonly string[];
};

export type StoredSmartThingsConfig = {
  readonly authMode: 'pat' | 'oauth' | 'cli';
  readonly accessToken?: string;
  readonly refreshToken?: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly expiresAtMs?: number;
  readonly devices: readonly StoredSmartThingsDevice[];
  readonly updatedAt: number;
};

export type StoredHaierDevice = {
  readonly macAddress: string;
  readonly name: string;
  readonly applianceType: string;
  readonly applianceModelId?: string;
  readonly code?: string;
  readonly series?: string;
  readonly eepromId?: string;
  readonly fwVersion?: string;
  readonly kind: SmartHomeDeviceKind;
};

export type StoredHaierHonConfig = {
  readonly email: string;
  readonly mobileId: string;
  readonly sessionId?: string;
  readonly codeVerifier?: string;
  readonly idToken?: string;
  readonly accessToken?: string;
  readonly refreshToken?: string;
  readonly cognitoToken?: string;
  readonly tokenObtainedAtMs?: number;
  readonly devices: readonly StoredHaierDevice[];
  readonly updatedAt: number;
};

export type StoredHomeWhizByteMap = {
  readonly stateReadIndex?: number;
  readonly stateWriteIndex?: number;
  readonly stateValues?: Readonly<Record<string, number>>;
  readonly stateLabels?: Readonly<Record<number, string>>;
  readonly remainingHourIndex?: number;
  readonly remainingMinuteIndex?: number;
  readonly remoteControlReadIndex?: number;
  readonly programReadIndex?: number;
  readonly programLabels?: Readonly<Record<number, string>>;
};

export type StoredBekoDevice = {
  readonly applianceId: string;
  readonly name: string;
  readonly model: string;
  readonly applianceType: number;
  readonly connectivity: string;
  readonly kind: SmartHomeDeviceKind;
  readonly byteMap?: StoredHomeWhizByteMap;
};

export type StoredBekoHomeWhizConfig = {
  readonly username: string;
  readonly password: string;
  readonly accessKey?: string;
  readonly secretKey?: string;
  readonly sessionToken?: string;
  readonly expirationMs?: number;
  readonly devices: readonly StoredBekoDevice[];
  readonly updatedAt: number;
};

export type StoredGoogleHomeDevice = {
  readonly resourceId: string;
  readonly name: string;
  readonly deviceType?: string;
  readonly room?: string;
  readonly kind: SmartHomeDeviceKind;
  readonly traits?: readonly string[];
};

export type StoredGoogleHomeConfig = {
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAtMs?: number;
  readonly accountEmail?: string;
  readonly structureId?: string;
  readonly structureName?: string;
  readonly devices: readonly StoredGoogleHomeDevice[];
  readonly updatedAt: number;
};

export type StoredIcseeConfig = {
  readonly enabled: boolean;
  readonly name: string;
  // Kimliksiz eski telefon ayarları kendiliğinden etkinleşmez.
  readonly shortcutId?: string;
  readonly updatedAt: number;
};

export type SmartHomeStoredConfig = {
  readonly version: 1;
  readonly googleHome?: StoredGoogleHomeConfig;
  readonly xiaomi?: {
    readonly cloudAuth?: StoredXiaomiCloudAuth;
    readonly devices: readonly StoredXiaomiDevice[];
    readonly updatedAt: number;
  };
  readonly smartLife?: StoredSmartLifeConfig;
  readonly smartThings?: StoredSmartThingsConfig;
  readonly haierHon?: StoredHaierHonConfig;
  readonly bekoHomeWhiz?: StoredBekoHomeWhizConfig;
  readonly icsee?: StoredIcseeConfig;
};

export type SmartHomePublicDevice = {
  readonly id: string;
  readonly provider: SmartHomeProviderId;
  readonly kind: SmartHomeDeviceKind;
  readonly name: string;
  readonly model?: string;
  readonly online?: boolean;
};

export type SmartHomeProviderStatus = {
  readonly provider: SmartHomeProviderId;
  readonly connected: boolean;
  readonly label: string;
  readonly accountHint?: string;
  readonly deviceCount: number;
  readonly updatedAt?: number;
};

export type SmartHomePublicState = {
  readonly providers: readonly SmartHomeProviderStatus[];
  readonly devices: readonly SmartHomePublicDevice[];
};

export type SmartHomeQrStartResult =
  | {
      readonly ok: true;
      readonly sessionId: string;
      readonly qrDataUrl: string;
      readonly loginUrl?: string;
      readonly expiresAt: number;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export type SmartHomeQrPollResult = {
  readonly status: 'waiting' | 'fetching_devices' | 'completed' | 'expired' | 'error';
  readonly error?: string;
  readonly devices?: readonly SmartHomePublicDevice[];
  readonly state?: SmartHomePublicState;
};

export type SmartHomeConnectResult = {
  readonly ok: boolean;
  readonly error?: string;
  readonly summary?: string;
  readonly state?: SmartHomePublicState;
};

export type SmartHomeControllerDeps = {
  readonly icseePort?: IcseePort;
  readonly smartThingsPort?: SmartThingsPort;
  readonly storePath?: string;
  readonly historyStorePath?: string;
  readonly fetchFn?: typeof fetch;
  readonly transport?: MiioTransport;
  readonly now?: () => number;
  readonly logger?: Pick<Logger, 'info' | 'warn' | 'debug'>;
  /** Genel ev durumu sorgusunda süpürge özetini de eklemek için isteğe bağlı kanca. */
  readonly getVacuumStatusSummary?: () => Promise<string | null>;
  /** Detaylı ev / bakım incelemesinde süpürge raporunu eklemek için isteğe bağlı kanca. */
  readonly getVacuumInspectSummary?: () => Promise<string | null>;
};

const DEFAULT_SMART_HOME_STORE_PATH = (): string => join(homedir(), '.sovra', 'smart-home.json');

const GOOGLE_HOME_MCP_URL = 'https://home.googleapis.com/mcp';
const GOOGLE_OAUTH_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_HOME_SCOPE = 'https://www.googleapis.com/auth/home.platform.v2';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';

const TUYA_QR_HOST = 'apigw.iotbing.com';
const TUYA_CLIENT_ID = 'HA_3y9q4ak7g4ephrvke';
const TUYA_SCHEMA = 'haauthorize';

const SMARTTHINGS_API_BASE = 'https://api.smartthings.com/v1';
const SMARTTHINGS_OAUTH_TOKEN_URL = 'https://api.smartthings.com/oauth/token';

const HAIER_HON_API_URL = 'https://api-iot.he.services';
/** Smart Life erişim anahtarı bu kadar süre kala yenilenir. */
const TUYA_REFRESH_MARGIN_MS = 10 * 60_000;
/** Oturum bekçisinin bakma aralığı. */
const SESSION_KEEP_ALIVE_INTERVAL_MS = 5 * 60_000;
const HAIER_HON_API_KEY = 'GRCqFhC6Gk@ikWXm1RmnSmX1cm,MxY-configuration';
const HAIER_HON_APP_VERSION = '2.27.9';

const HOMEWHIZ_AUTH_URL = 'https://api.arcelikiot.com/auth/login';
const HOMEWHIZ_API_HOST = 'api.arcelikiot.com';
const HOMEWHIZ_SMARTHOME_HOST = 'smarthome.arcelikiot.com';
const HOMEWHIZ_IOT_HOST = 'ajf7v9dcoe69w-ats.iot.eu-west-1.amazonaws.com';
const HOMEWHIZ_REGION = 'eu-west-1';

const AIR_PURIFIER_RE = /airpurifier|airp|purifier|hava\s*temiz/i;
const CAT_LITTER_RE = /cwts|mws|litter|tuvalet|kum\s*kab|catbox|petkit.*pura|catlink|haustier\s+cb001/i;
const PET_FEEDER_RE = /cwwsq|cwtswsq|feeder|mama|besle/i;
const FRIDGE_RE = /refrigerator|fridge|buzdolab|oic\.d\.refrigerator/i;
const WASHER_RE = /\bwm\b|\bwd\b|washer|washing|camasir|çamaşır/i;
const DRYER_RE = /\btd\b|dryer|tumble|kurut/i;
const DISHWASHER_RE = /\bdw\b|dishwasher|bulasik|bulaşık/i;

/* -------------------------------------------------------------------------- */
/*  Yardımcı Fonksiyonlar (Maskeleme, QR SVG, Zaman Aşımı, AWS4, Tuya GCM)    */
/* -------------------------------------------------------------------------- */

function maskAccountHint(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes('@')) {
    const [user, domain] = trimmed.split('@');
    if (user && domain) {
      const head = user.slice(0, Math.min(2, user.length));
      return `${head}***@${domain}`;
    }
  }
  if (trimmed.length <= 6) return '***';
  return `${trimmed.slice(0, 3)}…${trimmed.slice(-3)}`;
}

export function renderQrSvgDataUrl(payload: string): string {
  const matrix = encodeQr(payload);
  const { d, viewSize } = qrToSvgPath(matrix, 4);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges">` +
    `<rect width="100%" height="100%" fill="#ffffff"/>` +
    `<path d="${d}" fill="#111111"/>` +
    `</svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit = {},
  timeoutMs = 12_000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function classifySmartHomeKind(hints: {
  readonly model?: string;
  readonly category?: string;
  readonly name?: string;
  readonly applianceType?: string | number;
  readonly capabilities?: readonly string[];
}): SmartHomeDeviceKind {
  const combined = [
    hints.model ?? '',
    hints.category ?? '',
    hints.name ?? '',
    typeof hints.applianceType === 'string' ? hints.applianceType : '',
    ...(hints.capabilities ?? []),
  ]
    .join(' ')
    .toLowerCase();

  if (typeof hints.applianceType === 'number') {
    // Beko HomeWhiz cihaz tipi kodları (1=Çamaşır, 2=Buzdolabı, 3=Bulaşık, 4=Fırın, 5=Kurutma)
    if (hints.applianceType === 3) return 'dishwasher';
    if (hints.applianceType === 1) return 'washer';
    if (hints.applianceType === 5) return 'dryer';
    if (hints.applianceType === 2) return 'refrigerator';
  }

  if (AIR_PURIFIER_RE.test(combined)) return 'air_purifier';
  if (CAT_LITTER_RE.test(combined)) return 'cat_litter_box';
  if (PET_FEEDER_RE.test(combined)) return 'pet_feeder';
  if (FRIDGE_RE.test(combined) || (hints.capabilities ?? []).includes('refrigeration')) {
    return 'refrigerator';
  }
  if (DISHWASHER_RE.test(combined)) return 'dishwasher';
  if (DRYER_RE.test(combined)) return 'dryer';
  if (WASHER_RE.test(combined)) return 'washer';
  return 'other';
}

function formatRemainingTr(minutes: number): string {
  const clean = Math.max(0, Math.round(minutes));
  if (clean <= 0) return 'bitmek üzere';
  const h = Math.floor(clean / 60);
  const m = clean % 60;
  if (h > 0 && m > 0) return `${h} saat ${m} dakika`;
  if (h > 0) return `${h} saat`;
  return `${m} dakika`;
}

/* -------------------------------------------------------------------------- */
/*  Tuya / Smart Life Customer API Kripto Yardımcıları (Zero-Dep)             */
/* -------------------------------------------------------------------------- */

const TUYA_NONCE_ALPHABET = 'ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678';

function tuyaRandomNonce(len = 12): string {
  const bytes = randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += TUYA_NONCE_ALPHABET[bytes[i]! % TUYA_NONCE_ALPHABET.length];
  }
  return out;
}

export function tuyaDeriveSecret(rid: string, sid: string, hashKey: string): string {
  let message = hashKey;
  if (sid) {
    const mod = 16;
    const len = Math.min(sid.length, mod);
    let ecode = '';
    for (let i = 0; i < len; i += 1) {
      const idx = sid.charCodeAt(i) % mod;
      ecode += sid[idx] ?? '';
    }
    message += `_${ecode}`;
  }
  const digestHex = createHmac('sha256', Buffer.from(rid, 'utf8'))
    .update(Buffer.from(message, 'utf8'))
    .digest('hex');
  return digestHex.slice(0, 16);
}

export function tuyaAesGcmEncrypt(rawJson: string, secret: string, fixedNonce?: string): string {
  const nonceStr = fixedNonce ?? tuyaRandomNonce(12);
  const nonce = Buffer.from(nonceStr, 'utf8');
  const key = Buffer.from(secret, 'utf8');
  const cipher = createCipheriv('aes-128-gcm', key, nonce);
  const encrypted = Buffer.concat([cipher.update(Buffer.from(rawJson, 'utf8')), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const combinedCiphertext = Buffer.concat([encrypted, authTag]);
  return nonce.toString('base64') + combinedCiphertext.toString('base64');
}

export function tuyaAesGcmDecrypt(cipherDataB64: string, secret: string): string {
  const raw = Buffer.from(cipherDataB64, 'base64');
  if (raw.length < 28) {
    throw new Error('Smart Life şifreli yanıtı geçersiz.');
  }
  const nonce = raw.subarray(0, 12);
  const ciphertext = raw.subarray(12, raw.length - 16);
  const authTag = raw.subarray(raw.length - 16);
  const key = Buffer.from(secret, 'utf8');
  const decipher = createDecipheriv('aes-128-gcm', key, nonce);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

export function tuyaRestfulSign(
  hashKey: string,
  queryEncdata: string,
  bodyEncdata: string,
  headers: Readonly<Record<string, string>>
): string {
  const signKeys = ['X-appKey', 'X-requestId', 'X-sid', 'X-time', 'X-token'];
  const headerParts: string[] = [];
  for (const key of signKeys) {
    const val = headers[key];
    if (val) headerParts.push(`${key}=${val}`);
  }
  let signStr = headerParts.join('||');
  if (queryEncdata) signStr += queryEncdata;
  if (bodyEncdata) signStr += bodyEncdata;
  return createHmac('sha256', Buffer.from(hashKey, 'utf8'))
    .update(Buffer.from(signStr, 'utf8'))
    .digest('hex');
}

/* -------------------------------------------------------------------------- */
/*  AWS Signature V4 Yardımcıları (Beko HomeWhiz REST & IoT Data Plane)       */
/* -------------------------------------------------------------------------- */

function hmacSha256(key: Buffer | string, msg: string): Buffer {
  return createHmac('sha256', key).update(msg, 'utf8').digest();
}

function sha256Hex(payload: string): string {
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

export function buildAwsV4SignedHeaders(input: {
  readonly method: 'GET' | 'POST';
  readonly host: string;
  readonly canonicalUri: string;
  readonly canonicalQueryString?: string;
  readonly body?: string;
  readonly region: string;
  readonly service: 'execute-api' | 'iotdata';
  readonly accessKey: string;
  readonly secretKey: string;
  readonly sessionToken: string;
  readonly nowMs?: number;
}): Record<string, string> {
  const date = new Date(input.nowMs ?? Date.now());
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const amzDate = `${iso.slice(0, 15)}Z`;
  const dateStamp = iso.slice(0, 8);
  const bodyStr = input.body ?? '';
  const payloadHash = sha256Hex(bodyStr);

  const canonicalHeaders =
    `host:${input.host}\n` +
    `x-amz-date:${amzDate}\n` +
    `x-amz-security-token:${input.sessionToken}\n`;
  const signedHeaders = 'host;x-amz-date;x-amz-security-token';
  const canonicalRequest = [
    input.method,
    input.canonicalUri,
    input.canonicalQueryString ?? '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${input.secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, input.region);
  const kService = hmacSha256(kRegion, input.service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = hmacSha256(kSigning, stringToSign).toString('hex');

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${input.accessKey}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    'x-amz-date': amzDate,
    'x-amz-security-token': input.sessionToken,
    Authorization: authorization,
    'User-Agent': 'HomeWhiz/1.0',
    Accept: 'application/json',
    ...(bodyStr ? { 'Content-Type': 'application/json' } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/*  Xiaomi Hava Temizleyici MIoT-Spec v2 Ayrıştırıcı                          */
/* -------------------------------------------------------------------------- */

function extractMiotName(urn: string): string {
  const parts = urn.toLowerCase().split(':');
  return parts[3] ?? urn.toLowerCase();
}

export function parseMiotAirPurifierSpecJson(
  model: string,
  specJson: Record<string, unknown>,
  urn?: string,
  nowMs = Date.now()
): XiaomiAirPurifierMiotSpec | null {
  const services = Array.isArray(specJson.services)
    ? (specJson.services as Array<Record<string, unknown>>)
    : [];
  if (services.length === 0) return null;

  let on: MiotPropSpec | undefined;
  let fault: MiotPropSpec | undefined;
  let mode: MiotPropSpec | undefined;
  let fanLevel: MiotPropSpec | undefined;
  let pm25: MiotPropSpec | undefined;
  let temperature: MiotPropSpec | undefined;
  let humidity: MiotPropSpec | undefined;
  let filterLife: MiotPropSpec | undefined;
  let filterUsedHours: MiotPropSpec | undefined;
  let filterLeftDays: MiotPropSpec | undefined;
  let alarm: MiotPropSpec | undefined;
  let childLock: MiotPropSpec | undefined;
  let screenBrightness: MiotPropSpec | undefined;
  let motorRpm: MiotPropSpec | undefined;
  let favoriteLevel: MiotPropSpec | undefined;
  let resetFilterAction: { siid: number; aiid: number } | undefined;

  for (const svc of services) {
    if (typeof svc.iid !== 'number' || typeof svc.type !== 'string') continue;
    const siid = svc.iid;
    const svcName = extractMiotName(svc.type);
    const props = Array.isArray(svc.properties)
      ? (svc.properties as Array<Record<string, unknown>>)
      : [];

    for (const prop of props) {
      if (typeof prop.iid !== 'number' || typeof prop.type !== 'string') continue;
      const piid = prop.iid;
      const propName = extractMiotName(prop.type);
      const rawVals = Array.isArray(prop['value-list']) ? prop['value-list'] : undefined;
      const valueList = rawVals
        ?.filter(
          (v): v is { value: number; description: string } =>
            Boolean(v && typeof v === 'object' && typeof (v as { value?: unknown }).value === 'number' && typeof (v as { description?: unknown }).description === 'string')
        )
        .map((v) => ({ value: v.value, description: v.description }));

      const ref: MiotPropSpec = {
        siid,
        piid,
        ...(valueList && valueList.length > 0 ? { valueList } : {}),
      };

      if (svcName === 'air-purifier' || svcName === 'air-fresh') {
        if (propName === 'on' && !on) on = ref;
        else if (propName === 'fault' && !fault) fault = ref;
        else if (propName === 'mode' && !mode) mode = ref;
        else if (propName === 'fan-level' && !fanLevel) fanLevel = ref;
      } else if (svcName === 'environment') {
        if ((propName === 'pm2.5-density' || propName === 'air-quality') && !pm25) pm25 = ref;
        else if (propName === 'temperature' && !temperature) temperature = ref;
        else if (propName === 'relative-humidity' && !humidity) humidity = ref;
      } else if (svcName === 'filter') {
        if ((propName === 'filter-life-level' || propName === 'filter-left-level') && !filterLife) {
          filterLife = ref;
        } else if (propName === 'filter-used-time' && !filterUsedHours) {
          filterUsedHours = ref;
        } else if (propName === 'filter-left-time' && !filterLeftDays) {
          filterLeftDays = ref;
        }
      } else if (svcName === 'alarm') {
        if (propName === 'alarm' && !alarm) alarm = ref;
      } else if (svcName === 'physical-controls-locked') {
        if (propName === 'physical-controls-locked' && !childLock) childLock = ref;
      } else if (svcName === 'screen' || svcName === 'indicator-light') {
        if ((propName === 'brightness' || propName === 'on') && !screenBrightness) {
          screenBrightness = ref;
        }
      } else if (svcName === 'custom-service') {
        if (propName === 'motor-speed-rpm' && !motorRpm) motorRpm = ref;
        else if (propName === 'favorite-level' && !favoriteLevel) favoriteLevel = ref;
      }
    }

    const actions = Array.isArray(svc.actions)
      ? (svc.actions as Array<Record<string, unknown>>)
      : [];
    for (const act of actions) {
      if (typeof act.iid !== 'number' || typeof act.type !== 'string') continue;
      if (extractMiotName(act.type) === 'reset-filter-life' && !resetFilterAction) {
        resetFilterAction = { siid, aiid: act.iid };
      }
    }
  }

  if (!on && !mode && !pm25) return null;
  return {
    model,
    ...(urn ? { urn } : {}),
    fetchedAt: nowMs,
    ...(on ? { on } : {}),
    ...(fault ? { fault } : {}),
    ...(mode ? { mode } : {}),
    ...(fanLevel ? { fanLevel } : {}),
    ...(pm25 ? { pm25 } : {}),
    ...(temperature ? { temperature } : {}),
    ...(humidity ? { humidity } : {}),
    ...(filterLife ? { filterLife } : {}),
    ...(filterUsedHours ? { filterUsedHours } : {}),
    ...(filterLeftDays ? { filterLeftDays } : {}),
    ...(alarm ? { alarm } : {}),
    ...(childLock ? { childLock } : {}),
    ...(screenBrightness ? { screenBrightness } : {}),
    ...(motorRpm ? { motorRpm } : {}),
    ...(favoriteLevel ? { favoriteLevel } : {}),
    ...(resetFilterAction ? { resetFilterAction } : {}),
  };
}

function buildDefaultAirPurifierSpec(model: string, nowMs = Date.now()): XiaomiAirPurifierMiotSpec {
  // 4 Compact'ta 2/2 bir hata kodudur. Güç ve mod, diğer modellerden farklıdır.
  if (model === 'xiaomi.airp.cpa4') {
    return {
      model,
      fetchedAt: nowMs,
      on: { siid: 2, piid: 1 },
      fault: {
        siid: 2,
        piid: 2,
        valueList: [
          { value: 0, description: 'No Faults' },
          { value: 2, description: 'Motor Stuck' },
          { value: 3, description: 'Sensor Lost' },
        ],
      },
      mode: {
        siid: 2,
        piid: 4,
        valueList: [
          { value: 0, description: 'Auto' },
          { value: 1, description: 'Sleep' },
          { value: 2, description: 'Manual' },
        ],
      },
      pm25: { siid: 3, piid: 4 },
      filterLife: { siid: 4, piid: 1 },
      filterUsedHours: { siid: 4, piid: 3 },
      filterLeftDays: { siid: 4, piid: 4 },
      alarm: { siid: 6, piid: 1 },
      childLock: { siid: 8, piid: 1 },
      screenBrightness: {
        siid: 13,
        piid: 2,
        valueList: [
          { value: 0, description: 'Close' },
          { value: 1, description: 'Bright' },
          { value: 2, description: 'Brightness' },
        ],
      },
      motorRpm: { siid: 9, piid: 1 },
      favoriteLevel: { siid: 9, piid: 11 },
      resetFilterAction: { siid: 4, aiid: 1 },
    };
  }
  return {
    model,
    fetchedAt: nowMs,
    on: { siid: 2, piid: 2 },
    mode: {
      siid: 2,
      piid: 5,
      valueList: [
        { value: 0, description: 'Auto' },
        { value: 1, description: 'Sleep' },
        { value: 2, description: 'Favorite' },
      ],
    },
    fanLevel: {
      siid: 2,
      piid: 4,
      valueList: [
        { value: 1, description: 'Level 1' },
        { value: 2, description: 'Level 2' },
        { value: 3, description: 'Level 3' },
      ],
    },
    pm25: { siid: 3, piid: 6 },
    humidity: { siid: 3, piid: 7 },
    temperature: { siid: 3, piid: 8 },
    filterLife: { siid: 4, piid: 3 },
  };
}

function describeAirQualityTr(pm25: number): string {
  if (pm25 <= 20) return 'çok temiz';
  if (pm25 <= 50) return 'iyi';
  if (pm25 <= 100) return 'orta';
  return 'kirli';
}

/* -------------------------------------------------------------------------- */
/*  Smart Life Arıza Biti & Haier Program Çevirici Yardımcıları               */
/* -------------------------------------------------------------------------- */

const TUYA_FAULT_TR_LABELS: Readonly<Record<string, string>> = {
  motor_fault: 'motor arızası',
  g_sensor_fault: 'ağırlık sensörü hatası',
  full_fault: 'atık haznesi dolu',
  box_out: 'atık çekmecesi yerinde değil',
  filter_fault: 'filtre / sensör uyarısı',
  pinch_fault: 'sıkışma koruması',
  door_open: 'kapak açık',
};

export function decodeTuyaFaultBitmap(
  rawFault: unknown,
  statusSpecs?: readonly StoredTuyaDpSpec[]
): { readonly mask: number; readonly labels: readonly string[] } {
  const mask = typeof rawFault === 'number' && Number.isFinite(rawFault) ? Math.max(0, Math.trunc(rawFault)) : 0;
  if (mask === 0) return { mask: 0, labels: [] };
  const faultSpec = statusSpecs?.find((s) => s.code.toLowerCase() === 'fault');
  let specLabels: string[] = [];
  if (faultSpec?.values) {
    try {
      const parsed = JSON.parse(faultSpec.values) as { label?: unknown };
      if (Array.isArray(parsed.label)) {
        specLabels = parsed.label.filter((x): x is string => typeof x === 'string');
      }
    } catch {
      // Varsayılan etiketlere düş.
    }
  }
  if (specLabels.length === 0) {
    specLabels = ['motor_fault', 'g_sensor_fault', 'full_fault', 'box_out', 'filter_fault'];
  }
  const active: string[] = [];
  for (let bit = 0; bit < specLabels.length; bit += 1) {
    if ((mask & (1 << bit)) !== 0) {
      const key = specLabels[bit]!;
      active.push(TUYA_FAULT_TR_LABELS[key] ?? key.replace(/_/g, ' '));
    }
  }
  if (active.length === 0) {
    active.push(`arıza kodu ${mask}`);
  }
  return { mask, labels: active };
}

function translateLitterStatusTr(status: unknown): string {
  const s = String(status ?? '').toLowerCase();
  if (s === 'standby' || s === 'idle') return 'beklemede';
  if (s === 'sleep') return 'uyku modunda';
  if (s === 'uv') return 'UV sterilizasyon modunda';
  if (s === 'cleaning' || s === 'clean') return 'temizliyor';
  if (s === 'empty' || s === 'emptying') return 'kum boşaltıyor';
  return s || 'bilinmiyor';
}

const HAIER_PROGRAM_TR_LABELS: Readonly<Record<string, string>> = {
  HQD_SMART: 'Akıllı A.I.',
  HQD_COTTONS: 'Pamuklu',
  HQD_COTTON: 'Pamuklu',
  HQD_ECO_40_60_DEGREES: 'Eko 40-60',
  HQD_QUICK_15: 'Hızlı 15 dk',
  HQD_QUICK_30: 'Hızlı 30 dk',
  HQD_QUICK_DRY: 'Hızlı Kurutma',
  HQD_MIX: 'Karışık',
  HQD_SYNTHETIC_AND_COLOURED: 'Sentetik ve Renkliler',
  HQD_SYNTHETICS: 'Sentetik',
  HQD_DELICATE: 'Narin',
  HQD_HANDWASH_WOOL: 'Elde Yıkama / Yünlü',
  HQD_WOOL: 'Yünlü',
  HQD_NIGHT_WASH: 'Gece Yıkama',
  HQD_NIGHT_DRY: 'Gece Kurutma',
  HQD_ALLERGY: 'Alerji / Hijyen',
  HQD_HYGIENIC: 'Hijyenik',
  HQD_BABYCARE: 'Bebek Bakımı',
  HQD_BABY_CARE: 'Bebek Bakımı',
  HQD_SPORT: 'Spor',
  HQD_SPORTS: 'Spor',
  HQD_SHIRTS: 'Gömlek',
  HQD_SHIRT: 'Gömlek',
  HQD_BULKY: 'Yorgan / Büyük Parça',
  HQD_DUVET: 'Yorgan',
  HQD_QUILT: 'Yorgan / Battaniye',
  HQD_TOWEL: 'Havlu',
  HQD_BED_SHEETS: 'Çarşaf / Nevresim',
  HQD_JEANS: 'Kot',
  HQD_AUTOCLEAN: 'Kazan Temizleme',
  HQD_SPIN: 'Sıkma',
  HQD_RINSE: 'Durulama',
  HQD_REFRESH: 'Havalandırma / Yenileme',
  HQD_I_REFRESH: 'I-Refresh Buharlı Yenileme',
  HQD_20_DEGREES: '20 Derece',
  HQD_FEATHER: 'Kaz Tüyü',
  HQD_UNDERWEAR: 'İç Çamaşırı',
  HQD_CURTAIN: 'Perde',
  HQD_SILK: 'İpek',
  HQD_SHOES: 'Ayakkabı',
  HQD_JACKET: 'Mont / Ceket',
  HQD_CASUAL: 'Günlük',
  HQD_OUTDOOR: 'Outdoor',
  HQD_TIMER: 'Zamanlı Kurutma',
  HQD_HOT_WIND_TIMING: 'Sıcak Hava Zamanlı',
  HQD_COLD_WIND_TIMING: 'Soğuk Hava Zamanlı',
  IOT_DRY_PET_HAIR_REMOVAL: 'Evcil Hayvan Tüyü Giderme',
  IOT_DRY_PET_ACCESSORIES: 'Evcil Hayvan Eşyaları',
  IOT_WASH_DENIM_JEANS: 'Kot Pantolon',
  IOT_WASH_CURTAINS: 'Perde',
  IOT_WASH_BED_LINEN: 'Nevresim',
  IOT_WASH_PERFECT_WHITE: 'Beyazlar',
  IOT_WASH_ANTI_MITES: 'Akar Önleyici',
};

function translateHaierProgramTr(rawName: string): string {
  const short = rawName
    .replace(/^PROGRAMS\.(?:WM_WD|WM|WD|TD|DW)\./i, '')
    .trim()
    .toUpperCase();
  if (HAIER_PROGRAM_TR_LABELS[short]) return HAIER_PROGRAM_TR_LABELS[short]!;
  const stripped = short.replace(/^(?:HQD|IOT_(?:WASH|DRY)|IOT)_/i, '');
  if (HAIER_PROGRAM_TR_LABELS[`HQD_${stripped}`]) return HAIER_PROGRAM_TR_LABELS[`HQD_${stripped}`]!;
  return stripped.replace(/_/g, ' ').toLowerCase();
}

function foldForMatch(raw: string): string {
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
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

type HaierProgramParamSpec = {
  readonly typology?: string;
  readonly fixedValue?: string | number;
  readonly defaultValue?: string | number;
  readonly enumValues?: readonly string[];
  readonly minimumValue?: string | number;
  readonly maximumValue?: string | number;
};

type HaierProgramDefinition = {
  readonly key: string;
  readonly labelTr: string;
  readonly description?: string;
  readonly parameters: Readonly<Record<string, HaierProgramParamSpec>>;
  readonly ancillaryParameters?: Readonly<Record<string, unknown>>;
};

function resolveHaierProgramKey(
  query: string,
  programs: Readonly<Record<string, HaierProgramDefinition>>
): HaierProgramDefinition | null {
  const q = foldForMatch(query);
  if (!q) return null;
  const entries = Object.values(programs);
  // 1. Tam anahtar veya tam Türkçe ad eşleşmesi
  for (const p of entries) {
    if (foldForMatch(p.key) === q || foldForMatch(p.labelTr) === q) return p;
  }
  // 2. Yaygın Türkçe takma adlar
  const aliasMatchers: ReadonlyArray<readonly [RegExp, RegExp]> = [
    [/\b(?:pamuk\w*|cotton)\b/, /HQD_COTTONS?$/],
    [/\b(?:eko|eco)\b/, /HQD_ECO_40_60/],
    [/\b(?:hizli\s*15|15\s*dk|15\s*dakika|kisa)\b/, /HQD_QUICK_15/],
    [/\b(?:hizli\s*30|30\s*dk|30\s*dakika)\b/, /HQD_QUICK_30/],
    [/\b(?:hizli|cabuk|quick)\b/, /HQD_QUICK_(?:15|30|DRY)/],
    [/\b(?:akilli|smart|ai|otomatik)\b/, /HQD_SMART/],
    [/\b(?:karisik|mix)\b/, /HQD_MIX/],
    [/\b(?:narin|hassas|delicate)\b/, /HQD_DELICATE/],
    [/\b(?:yun\w*|wool|elde)\b/, /HQD_(?:HANDWASH_)?WOOL/],
    [/\b(?:sentetik|renkli\w*|synthetic)\b/, /HQD_SYNTHETIC/],
    [/\b(?:gece|sessiz|night)\b/, /HQD_NIGHT/],
    [/\b(?:alerji|hijyen|buhar|hygien)\b/, /HQD_(?:ALLERGY|HYGIENIC)/],
    [/\b(?:bebek|baby)\b/, /HQD_BABY/],
    [/\b(?:spor|sport)\b/, /HQD_SPORT/],
    [/\b(?:gomlek|shirt)\b/, /HQD_SHIRT/],
    [/\b(?:yorgan|battaniye|buyuk|bulky|duvet)\b/, /HQD_(?:BULKY|DUVET|QUILT)/],
    [/\b(?:havlu|towel)\b/, /HQD_TOWEL/],
    [/\b(?:carsaf|nevresim|yatak|sheet|linen)\b/, /HQD_BED_SHEETS|IOT_WASH_BED_LINEN/],
    [/\b(?:kot|jean|denim)\b/, /HQD_JEANS|IOT_WASH_DENIM/],
    [/\b(?:kazan|temizle\w*|autoclean)\b/, /HQD_AUTOCLEAN/],
    [/\b(?:sikma|spin)\b/, /HQD_SPIN/],
    [/\b(?:durula\w*|rinse)\b/, /HQD_RINSE/],
    [/\b(?:havalandir\w*|yenile\w*|refresh)\b/, /HQD_(?:I_)?REFRESH/],
    [/\b(?:tuy|kedi|evcil|pet)\b/, /IOT_DRY_PET_HAIR/],
    [/\b(?:perde|curtain)\b/, /CURTAIN/],
    [/\b(?:ayakkabi|shoe)\b/, /SHOES/],
    [/\b(?:beyaz\w*|white)\b/, /PERFECT_WHITE/],
  ];
  for (const [qRe, keyRe] of aliasMatchers) {
    if (qRe.test(q)) {
      const matched = entries.find((p) => keyRe.test(p.key));
      if (matched) return matched;
    }
  }
  // 3. Kısmi kelime eşleşmesi
  const tokens = q.split(' ').filter((t) => t.length >= 3);
  for (const p of entries) {
    const hay = `${foldForMatch(p.key)} ${foldForMatch(p.labelTr)}`;
    if (tokens.length > 0 && tokens.every((t) => hay.includes(t))) return p;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/*  Beko HomeWhiz Byte-Map Çözümleyici                                        */
/* -------------------------------------------------------------------------- */

function homeWhizClamp(byteVal: number): number {
  return byteVal < 128 ? byteVal : byteVal - 128;
}

export function extractHomeWhizByteMap(configJson: Record<string, unknown>): StoredHomeWhizByteMap {
  const deviceStates = configJson.deviceStates as Record<string, unknown> | undefined;
  const stateReadIndex =
    typeof deviceStates?.wifiArrayReadIndex === 'number'
      ? deviceStates.wifiArrayReadIndex
      : typeof deviceStates?.wfaIndex === 'number'
        ? deviceStates.wfaIndex
        : undefined;
  const stateWriteIndex =
    typeof deviceStates?.wifiArrayWriteIndex === 'number'
      ? deviceStates.wifiArrayWriteIndex
      : stateReadIndex;

  const stateValues: Record<string, number> = {};
  const stateLabels: Record<number, string> = {};
  const statesArr = Array.isArray(deviceStates?.states)
    ? (deviceStates.states as Array<Record<string, unknown>>)
    : [];
  for (const s of statesArr) {
    const key = typeof s.strKey === 'string' ? s.strKey : '';
    const val = typeof s.wifiArrayValue === 'number' ? s.wifiArrayValue : null;
    if (key && val !== null) {
      stateValues[key] = val;
      stateLabels[val] = key;
    }
  }

  const progress = configJson.progressVariables as Record<string, unknown> | undefined;
  const remaining =
    (progress?.remaining as Record<string, unknown> | undefined) ??
    (progress?.remainingOrElapsed as Record<string, unknown> | undefined);
  const remHour = remaining?.hour as Record<string, unknown> | undefined;
  const remMin = remaining?.minute as Record<string, unknown> | undefined;

  const remoteCtrl = configJson.remoteControl as Record<string, unknown> | undefined;
  const remoteControlReadIndex =
    typeof remoteCtrl?.wifiArrayReadIndex === 'number' ? remoteCtrl.wifiArrayReadIndex : undefined;

  const program = configJson.program as Record<string, unknown> | undefined;
  const programReadIndex =
    typeof program?.wifiArrayIndex === 'number' ? program.wifiArrayIndex : undefined;
  const programLabels: Record<number, string> = {};
  const progValues = Array.isArray(program?.values)
    ? (program.values as Array<Record<string, unknown>>)
    : [];
  for (const p of progValues) {
    const key = typeof p.strKey === 'string' ? p.strKey : '';
    const val = typeof p.wifiArrayValue === 'number' ? p.wifiArrayValue : null;
    if (key && val !== null) programLabels[val] = key;
  }

  return {
    ...(stateReadIndex !== undefined ? { stateReadIndex } : {}),
    ...(stateWriteIndex !== undefined ? { stateWriteIndex } : {}),
    ...(Object.keys(stateValues).length > 0 ? { stateValues, stateLabels } : {}),
    ...(typeof remHour?.wifiArrayIndex === 'number' ? { remainingHourIndex: remHour.wifiArrayIndex } : {}),
    ...(typeof remMin?.wifiArrayIndex === 'number' ? { remainingMinuteIndex: remMin.wifiArrayIndex } : {}),
    ...(remoteControlReadIndex !== undefined ? { remoteControlReadIndex } : {}),
    ...(programReadIndex !== undefined ? { programReadIndex } : {}),
    ...(Object.keys(programLabels).length > 0 ? { programLabels } : {}),
  };
}

function translateHomeWhizStateTr(rawKey: string | undefined): string {
  const k = (rawKey ?? '').toUpperCase();
  if (k.includes('RUNNING') || k.includes('WASH') || k.includes('SPIN') || k.includes('DRY')) {
    return 'çalışıyor';
  }
  if (k.includes('PAUS')) return 'duraklatıldı';
  if (k.includes('FINISH') || k.includes('END') || k.includes('DONE') || k.includes('READY')) {
    return 'bitti';
  }
  if (k.includes('OFF') || k.includes('STANDBY')) return 'kapalı';
  if (k.includes('ON') || k.includes('IDLE')) return 'hazır';
  if (k.includes('TIME_DELAY') || k.includes('DELAY')) return 'zaman ertelemede';
  return rawKey ? rawKey.toLowerCase().replace(/_/g, ' ') : 'hazır';
}

/* -------------------------------------------------------------------------- */
/*  QR Oturum Tipleri                                                         */
/* -------------------------------------------------------------------------- */

type SmartHomeQrSession = {
  readonly id: string;
  readonly provider: 'xiaomi' | 'smart_life';
  readonly expiresAt: number;
  status: 'waiting' | 'fetching_devices' | 'completed' | 'expired' | 'error';
  error?: string;
  devices: readonly SmartHomePublicDevice[];
  aborted: boolean;
};

type GoogleHomeOAuthSession = {
  readonly id: string;
  readonly stateToken: string;
  readonly expiresAt: number;
  readonly redirectUri: string;
  readonly authUrl: string;
  status: 'waiting' | 'fetching_devices' | 'completed' | 'expired' | 'error';
  error?: string;
  devices: readonly SmartHomePublicDevice[];
  server?: Server;
  timer?: ReturnType<typeof setTimeout>;
};

export type GoogleHomeOAuthStartResult =
  | {
      readonly ok: true;
      readonly sessionId: string;
      readonly authUrl: string;
      readonly redirectUri: string;
      readonly expiresAt: number;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

/* -------------------------------------------------------------------------- */
/*  Ana Çoklu Akıllı Ev Denetleyicisi                                         */
/* -------------------------------------------------------------------------- */

export class HeySovraSmartHomeController {
  private readonly icseePort: IcseePort;
  private feeding = false;
  private lastFeedAttempt: number | undefined;
  private readonly smartThingsPort: SmartThingsPort;
  private readonly storePath: string;
  private readonly historyStore: SmartHomeHistoryStore;
  private readonly fetchFn: typeof fetch;
  private readonly transport: MiioTransport;
  private readonly now: () => number;
  private readonly logger?: Pick<Logger, 'info' | 'warn' | 'debug'>;
  private readonly getVacuumStatusSummary?: () => Promise<string | null>;
  private readonly getVacuumInspectSummary?: () => Promise<string | null>;
  private readonly qrSessions = new Map<string, SmartHomeQrSession>();
  private readonly googleOAuthSessions = new Map<string, GoogleHomeOAuthSession>();
  private tuyaRefreshInFlight: Promise<StoredSmartLifeConfig> | null = null;
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private haierRefreshInFlight: Promise<StoredHaierHonConfig> | null = null;
  private tuyaMq: TuyaSharingMqClient | null = null;
  private readonly haierProgramsCache = new Map<
    string,
    { readonly fetchedAt: number; readonly programs: Readonly<Record<string, HaierProgramDefinition>> }
  >();

  constructor(deps: SmartHomeControllerDeps = {}) {
    this.icseePort = deps.icseePort ?? createIcseePort();
    this.smartThingsPort = deps.smartThingsPort ?? createSmartThingsPort();
    this.storePath = deps.storePath ?? DEFAULT_SMART_HOME_STORE_PATH();
    this.now = deps.now ?? Date.now;
    this.historyStore = new SmartHomeHistoryStore({
      storePath:
        deps.historyStorePath ??
        (deps.storePath ? join(dirname(deps.storePath), 'smart-home-history.json') : undefined),
      now: this.now,
    });
    this.fetchFn = deps.fetchFn ?? fetch;
    this.transport = deps.transport ?? createUdpMiioTransport();
    this.logger = deps.logger;
    this.getVacuumStatusSummary = deps.getVacuumStatusSummary;
    this.getVacuumInspectSummary = deps.getVacuumInspectSummary;
  }

  async getXiaomiCloudAuth(): Promise<StoredXiaomiCloudAuth | undefined> {
    const config = await this.loadConfig();
    return config.xiaomi?.cloudAuth;
  }

  /**
   * Smart Life (Tuya SharingMQ) canlı akış dinleyicisini başlatır.
   * Kedi tuvalete girdiğinde anlık `cat_weight` ve kullanım süresi kayıtlarını kaçırmadan
   * `~/.sovra/smart-home-history.json` içine yazar.
   */
  startLiveTracking(): void {
    this.startSessionKeepAlive();
    if (this.tuyaMq) return;
    this.tuyaMq = new TuyaSharingMqClient({
      logger: this.logger,
      fetchBrokerConfig: () => this.fetchTuyaMqBrokerConfig(),
      onDeviceStatus: (ev) => {
        void this.handleTuyaLiveStatusEvent(ev.devId, ev.status);
      },
      onDeviceOnline: (ev) => {
        void this.handleTuyaLiveOnlineEvent(ev.devId, ev.online);
      },
    });
    this.tuyaMq.start();
  }

  /**
   * Bağlantılar ertesi gün kopmasın: Smart Life erişim anahtarı ~2 saatte, hOn kimlik jetonu
   * ~8 saatte doluyor. Kullanılmasa da süresi dolmadan tazele; yedek anahtarlar böylece canlı kalır.
   */
  private startSessionKeepAlive(): void {
    if (this.keepAliveTimer) return;
    const tick = (): void => {
      void this.keepSessionsAlive().catch(() => undefined);
    };
    this.keepAliveTimer = setInterval(tick, SESSION_KEEP_ALIVE_INTERVAL_MS);
    this.keepAliveTimer.unref?.();
    const first = setTimeout(tick, 30_000);
    first.unref?.();
  }

  /** Süresi yaklaşan oturumları yeniler; hatalar yalnız günlüğe yazılır. */
  async keepSessionsAlive(): Promise<void> {
    const cfg = await this.loadConfig();
    const sl = cfg.smartLife;
    if (sl?.refreshToken && sl.expireTimeMs - TUYA_REFRESH_MARGIN_MS <= this.now()) {
      try {
        await this.tuyaRequest(sl, 'GET', '/v1.0/m/life/users/homes');
      } catch (error) {
        this.logger?.warn('Akıllı ev: Smart Life oturumu tazelenemedi', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (cfg.haierHon) {
      try {
        await this.ensureHaierTokens(cfg.haierHon);
      } catch (error) {
        this.logger?.warn('Akıllı ev: hOn oturumu tazelenemedi', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  dispose(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    if (this.tuyaMq) {
      this.tuyaMq.stop();
      this.tuyaMq = null;
    }
    for (const session of this.qrSessions.values()) {
      session.aborted = true;
    }
    this.qrSessions.clear();
    for (const session of this.googleOAuthSessions.values()) {
      this.closeGoogleOAuthSession(session);
    }
    this.googleOAuthSessions.clear();
  }

  private async fetchTuyaMqBrokerConfig(): Promise<TuyaMqBrokerConfig | null> {
    const config = await this.loadConfig();
    const sl = config.smartLife;
    if (!sl?.accessToken || !sl.refreshToken || sl.devices.length === 0) return null;
    const linkId = `sovra-smart-home.${randomUUID()}`;
    const res = await this.tuyaRequest(sl, 'POST', '/v1.0/m/life/ha/access/config', undefined, {
      linkId,
    });
    const obj = res.result as {
      url?: string;
      clientId?: string;
      username?: string;
      password?: string;
      expireTime?: number;
      topic?: { ownerId?: { sub?: string }; devId?: { sub?: string } };
    } | null;
    if (!obj?.url || !obj.clientId || !obj.username || !obj.password) return null;
    const devTpl = obj.topic?.devId?.sub ?? '';
    const topics: string[] = [];
    if (devTpl) {
      for (const dev of sl.devices) {
        topics.push(`${devTpl.replace('{devId}', dev.id)}/sta`);
      }
    }
    if (topics.length === 0) return null;
    return {
      url: obj.url,
      clientId: obj.clientId,
      username: obj.username,
      password: obj.password,
      expireTimeSec: typeof obj.expireTime === 'number' && obj.expireTime > 120 ? obj.expireTime : 7_200,
      topics,
    };
  }

  private async handleTuyaLiveStatusEvent(
    devId: string,
    statusItems: ReadonlyArray<{ readonly code: string; readonly value: unknown; readonly t?: number }>
  ): Promise<void> {
    const config = await this.loadConfig();
    const dev = config.smartLife?.devices.find((d) => d.id === devId);
    if (!dev || dev.kind !== 'cat_litter_box') return;
    const map = new Map<string, unknown>();
    let latestTs: number | undefined;
    for (const item of statusItems) {
      map.set(item.code.toLowerCase(), item.value);
      if (typeof item.t === 'number' && item.t > 1_000_000_000_000) {
        latestTs = Math.max(latestTs ?? 0, item.t);
      }
    }
    const weightRaw = map.get('cat_weight');
    const countRaw = map.get('excretion_times_day') ?? map.get('toilet_times') ?? map.get('clean_times');
    const durRaw = map.get('excretion_time_day');
    const faultRaw = map.get('fault');
    const faultDecoded = faultRaw !== undefined ? decodeTuyaFaultBitmap(faultRaw, dev.statusSpecs) : undefined;
    const statusRaw = map.get('status');
    const switchRaw = map.get('switch');
    const autoCleanRaw = map.get('auto_clean');
    const delayRaw = map.get('delay_clean_time');
    const lightRaw = map.get('light');

    await this.historyStore
      .recordCatLitterUpdate({
        deviceId: dev.id,
        deviceName: dev.name,
        source: 'mqtt',
        ...(latestTs ? { timestamp: latestTs } : {}),
        online: true,
        ...(typeof statusRaw === 'string' ? { status: statusRaw } : {}),
        ...(typeof switchRaw === 'boolean' ? { switchOn: switchRaw } : {}),
        ...(typeof autoCleanRaw === 'boolean' ? { autoClean: autoCleanRaw } : {}),
        ...(typeof delayRaw === 'number' ? { delayCleanTimeSec: delayRaw } : {}),
        ...(typeof lightRaw === 'boolean' ? { light: lightRaw } : {}),
        ...(typeof weightRaw === 'number' ? { weightGrams: weightRaw } : {}),
        ...(typeof countRaw === 'number' ? { dailyCount: countRaw } : {}),
        ...(typeof durRaw === 'number' ? { dailyDurationSec: durRaw } : {}),
        ...(faultDecoded ? { faultMask: faultDecoded.mask, faultLabels: faultDecoded.labels } : {}),
      })
      .catch(() => {});
  }

  private async handleTuyaLiveOnlineEvent(devId: string, online: boolean): Promise<void> {
    const config = await this.loadConfig();
    const dev = config.smartLife?.devices.find((d) => d.id === devId);
    if (!dev || dev.kind !== 'cat_litter_box') return;
    await this.historyStore
      .recordCatLitterUpdate({
        deviceId: dev.id,
        deviceName: dev.name,
        source: 'mqtt',
        online,
      })
      .catch(() => {});
  }

  private async loadConfig(): Promise<SmartHomeStoredConfig> {
    // Ayrı bir eşleştirme penceresi de aynı ev hesaplarını güncelleyebilir.
    try {
      const raw = await readFile(this.storePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<SmartHomeStoredConfig>;
      if (parsed && parsed.version === 1) {
        return parsed as SmartHomeStoredConfig;
      }
    } catch {
      // İlk eşleştirmeye kadar yapılandırma olmayabilir.
    }
    return { version: 1 };
  }

  private async saveConfig(next: SmartHomeStoredConfig): Promise<void> {
    await mkdir(dirname(this.storePath), { recursive: true, mode: 0o700 });
    const temporary = this.storePath + '.' + randomUUID();
    try {
      await writeFile(temporary, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await rename(temporary, this.storePath);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  private toPublicState(config: SmartHomeStoredConfig): SmartHomePublicState {
    const devices: SmartHomePublicDevice[] = [];

    for (const d of config.googleHome?.devices ?? []) {
      devices.push({
        id: d.resourceId,
        provider: 'google_home',
        kind: d.kind,
        name: d.name,
        model: d.deviceType || 'Google Home',
      });
    }
    for (const d of config.xiaomi?.devices ?? []) {
      devices.push({
        id: d.did,
        provider: 'xiaomi',
        kind: d.kind,
        name: d.name,
        model: d.model || undefined,
      });
    }
    for (const d of config.smartLife?.devices ?? []) {
      devices.push({
        id: d.id,
        provider: 'smart_life',
        kind: d.kind,
        name: d.name,
        model: d.productName || d.category || undefined,
        online: d.online,
      });
    }
    for (const d of config.smartThings?.devices ?? []) {
      devices.push({
        id: d.deviceId,
        provider: 'smartthings',
        kind: d.kind,
        name: d.label || d.name,
      });
    }
    for (const d of config.haierHon?.devices ?? []) {
      devices.push({
        id: d.macAddress,
        provider: 'haier_hon',
        kind: d.kind,
        name: d.name,
        model: d.applianceType || undefined,
      });
    }
    for (const d of config.bekoHomeWhiz?.devices ?? []) {
      devices.push({
        id: d.applianceId,
        provider: 'beko_homewhiz',
        kind: d.kind,
        name: d.name,
        model: d.model || undefined,
      });
    }

    const feeder = config.icsee?.enabled && config.icsee.shortcutId ? config.icsee : undefined;
    if (feeder?.shortcutId) {
      devices.push({
        id: feeder.shortcutId, provider: 'icsee', kind: 'pet_feeder', name: feeder.name,
        model: 'iCSee Home · 1 porsiyon',
      });
    }

    const providers: SmartHomeProviderStatus[] = [
      {
        provider: 'icsee',
        connected: Boolean(feeder),
        label: 'iCSee Home (Mama kabı)',
        deviceCount: feeder ? 1 : 0,
        accountHint: feeder ? feeder.name + ' · Mac kestirmesi' : undefined,
        updatedAt: feeder?.updatedAt,
      },
      {
        provider: 'google_home',
        connected: Boolean(config.googleHome?.accessToken),
        label: 'Google Home',
        accountHint:
          maskAccountHint(config.googleHome?.accountEmail) ??
          config.googleHome?.structureName ??
          (config.googleHome?.accessToken ? 'Gmail bağlı' : undefined),
        deviceCount: config.googleHome?.devices.length ?? 0,
        updatedAt: config.googleHome?.updatedAt,
      },
      {
        provider: 'xiaomi',
        connected: Boolean((config.xiaomi?.devices.length ?? 0) > 0),
        label: 'Xiaomi Home (Hava Temizleyici)',
        accountHint: config.xiaomi?.cloudAuth ? maskAccountHint(config.xiaomi.cloudAuth.userId) : undefined,
        deviceCount: config.xiaomi?.devices.length ?? 0,
        updatedAt: config.xiaomi?.updatedAt,
      },
      {
        provider: 'smart_life',
        connected: Boolean(config.smartLife?.accessToken),
        label: 'Smart Life (Kedi Tuvaleti)',
        accountHint: maskAccountHint(config.smartLife?.userCode),
        deviceCount: config.smartLife?.devices.length ?? 0,
        updatedAt: config.smartLife?.updatedAt,
      },
      {
        provider: 'smartthings',
        connected: Boolean(
          (config.smartThings?.authMode === 'cli' || config.smartThings?.accessToken) &&
            config.smartThings?.devices.some((d) => d.kind === 'refrigerator')
        ),
        label: 'Samsung SmartThings (Buzdolabı)',
        accountHint: config.smartThings?.authMode === 'cli' ? 'Samsung hesabı' :
          config.smartThings?.authMode === 'oauth' ? 'OAuth2' : config.smartThings?.accessToken ? 'Geçici erişim' : undefined,
        deviceCount: config.smartThings?.devices.length ?? 0,
        updatedAt: config.smartThings?.updatedAt,
      },
      {
        provider: 'haier_hon',
        connected: Boolean(config.haierHon?.email),
        label: 'Haier hOn (Çamaşır & Kurutma)',
        accountHint: maskAccountHint(config.haierHon?.email),
        deviceCount: config.haierHon?.devices.length ?? 0,
        updatedAt: config.haierHon?.updatedAt,
      },
      {
        provider: 'beko_homewhiz',
        connected: Boolean(config.bekoHomeWhiz?.username),
        label: 'Beko HomeWhiz (Bulaşık Makinesi)',
        accountHint: maskAccountHint(config.bekoHomeWhiz?.username),
        deviceCount: config.bekoHomeWhiz?.devices.length ?? 0,
        updatedAt: config.bekoHomeWhiz?.updatedAt,
      },
    ];

    return { providers, devices };
  }

  async getState(): Promise<SmartHomePublicState> {
    const config = await this.loadConfig();
    const feeder = config.icsee;
    if (feeder?.enabled && feeder.shortcutId && !(await this.icseeAvailable(feeder))) {
      return this.toPublicState({ ...config, icsee: { ...feeder, enabled: false } });
    }
    return this.toPublicState(config);
  }

  async disconnectProvider(provider: SmartHomeProviderId): Promise<SmartHomePublicState> {
    const current = await this.loadConfig();
    if (provider === 'smartthings' && current.smartThings?.authMode === 'cli') {
      await this.smartThingsPort.logout();
    }
    const next: SmartHomeStoredConfig = {
      version: 1,
      ...(provider !== 'google_home' && current.googleHome ? { googleHome: current.googleHome } : {}),
      ...(provider !== 'xiaomi' && current.xiaomi ? { xiaomi: current.xiaomi } : {}),
      ...(provider !== 'smart_life' && current.smartLife ? { smartLife: current.smartLife } : {}),
      ...(provider !== 'smartthings' && current.smartThings ? { smartThings: current.smartThings } : {}),
      ...(provider !== 'haier_hon' && current.haierHon ? { haierHon: current.haierHon } : {}),
      ...(provider !== 'beko_homewhiz' && current.bekoHomeWhiz
        ? { bekoHomeWhiz: current.bekoHomeWhiz }
        : {}),
      ...(provider !== 'icsee' && current.icsee ? { icsee: current.icsee } : {}),
    };
    await this.saveConfig(next);
    return this.toPublicState(next);
  }

  /* ------------------------------------------------------------------------ */
  /*  1. Xiaomi Home QR Eşleştirme (Hava Temizleyici + Diğer Wi-Fi Cihazlar)  */
  /* ------------------------------------------------------------------------ */

  async startXiaomiQrPairing(): Promise<SmartHomeQrStartResult> {
    for (const [id, prev] of this.qrSessions) {
      if (prev.provider === 'xiaomi') {
        prev.aborted = true;
        this.qrSessions.delete(id);
      }
    }

    const agent = generateXiaomiAgent();
    const loginParams = new URLSearchParams({
      _qrsize: '320',
      qs: '%3Fsid%3Dxiaomiio%26_json%3Dtrue',
      callback: 'https://sts.api.io.mi.com/sts',
      _hasLogo: 'false',
      sid: 'xiaomiio',
      serviceParam: '',
      _locale: 'tr_TR',
      _dc: String(this.now()),
    });

    try {
      const initRes = await fetchWithTimeout(
        this.fetchFn,
        `https://account.xiaomi.com/longPolling/loginUrl?${loginParams.toString()}`,
        { headers: { 'User-Agent': agent } }
      );
      if (!initRes.ok) {
        return { ok: false, error: 'Xiaomi QR giriş bağlantısı alınamadı.' };
      }
      const initJson = stripXiaomiJsonPrefix(await initRes.text());
      const qrUrl = typeof initJson.qr === 'string' ? initJson.qr : '';
      const loginUrl = typeof initJson.loginUrl === 'string' ? initJson.loginUrl : '';
      const lpUrl = typeof initJson.lp === 'string' ? initJson.lp : '';
      const timeoutSec =
        typeof initJson.timeout === 'number' && initJson.timeout > 30 ? initJson.timeout : 300;
      if (!qrUrl || !lpUrl) {
        return { ok: false, error: 'Xiaomi QR kodu üretilemedi.' };
      }

      const qrImgRes = await fetchWithTimeout(this.fetchFn, qrUrl, {
        headers: { 'User-Agent': agent },
      });
      if (!qrImgRes.ok) {
        return { ok: false, error: 'Xiaomi QR görseli indirilemedi.' };
      }
      const imgBuf = Buffer.from(await qrImgRes.arrayBuffer());
      const mime = qrImgRes.headers.get('content-type') || 'image/png';
      const qrDataUrl = `data:${mime};base64,${imgBuf.toString('base64')}`;

      const sessionId = randomUUID();
      const expiresAt = this.now() + timeoutSec * 1_000;
      const session: SmartHomeQrSession = {
        id: sessionId,
        provider: 'xiaomi',
        expiresAt,
        status: 'waiting',
        devices: [],
        aborted: false,
      };
      this.qrSessions.set(sessionId, session);
      void this.runXiaomiQrLongPoll(session, lpUrl, agent);

      return { ok: true, sessionId, qrDataUrl, loginUrl, expiresAt };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Xiaomi QR bağlantısı başlatılamadı.',
      };
    }
  }

  private async runXiaomiQrLongPoll(
    session: SmartHomeQrSession,
    lpUrl: string,
    agent: string
  ): Promise<void> {
    try {
      while (!session.aborted && this.now() < session.expiresAt) {
        let res: Response | null = null;
        try {
          res = await fetchWithTimeout(this.fetchFn, lpUrl, { headers: { 'User-Agent': agent } }, 12_000);
        } catch {
          continue;
        }
        if (session.aborted) return;
        if (!res || res.status !== 200) {
          if (res && res.status >= 400 && res.status < 500) {
            session.status = 'expired';
            session.error = 'Xiaomi QR kodunun süresi doldu.';
            return;
          }
          continue;
        }

        const body = stripXiaomiJsonPrefix(await res.text());
        const userId = body.userId !== undefined ? String(body.userId) : '';
        const ssecurity = typeof body.ssecurity === 'string' ? body.ssecurity : '';
        const location = typeof body.location === 'string' ? body.location : '';
        if (!userId || !ssecurity || !location) {
          session.status = 'error';
          session.error = 'Xiaomi giriş yanıtı eksik geldi.';
          return;
        }

        session.status = 'fetching_devices';
        const serviceToken = await fetchServiceTokenFromLocation(this.fetchFn, location, agent);
        if (!serviceToken) {
          session.status = 'error';
          session.error = 'Xiaomi servis oturumu açılamadı.';
          return;
        }

        const cloudAuth: StoredXiaomiCloudAuth = {
          userId,
          ssecurity,
          serviceToken,
          agent,
          updatedAt: this.now(),
        };
        const discovered = await discoverXiaomiCloudDevices(this.fetchFn, cloudAuth);
        const imported = await this.importXiaomiCloudDevices(discovered, cloudAuth);
        if (imported.length === 0) {
          session.status = 'error';
          session.error = 'Xiaomi hesabında desteklenen bir hava temizleyici bulunamadı.';
          return;
        }

        session.devices = imported.map((d) => ({
          id: d.did,
          provider: 'xiaomi',
          kind: d.kind,
          name: d.name,
          model: d.model,
        }));
        session.status = 'completed';
        return;
      }

      if (!session.aborted && session.status === 'waiting') {
        session.status = 'expired';
        session.error = 'QR kodunun süresi doldu.';
      }
    } catch (err) {
      if (!session.aborted) {
        session.status = 'error';
        session.error = err instanceof Error ? err.message : 'Xiaomi eşleştirmesi başarısız oldu.';
      }
    }
  }

  async importXiaomiCloudDevices(
    discovered: readonly VacuumDiscoveredCloudDevice[],
    cloudAuth?: StoredXiaomiCloudAuth
  ): Promise<readonly StoredXiaomiDevice[]> {
    const nonVacuums = discovered.filter((d) => !d.isVacuum &&
      classifySmartHomeKind({ model: d.model, name: d.name }) === 'air_purifier');
    if (!nonVacuums.length) return [];
    const storedDevices: StoredXiaomiDevice[] = [];

    for (const dev of nonVacuums) {
      const kind = classifySmartHomeKind({ model: dev.model, name: dev.name });
      let miotSpec: XiaomiAirPurifierMiotSpec | undefined;
      if (dev.model === 'xiaomi.airp.cpa4') {
        miotSpec = buildDefaultAirPurifierSpec(dev.model, this.now());
      } else if (kind === 'air_purifier') {
        const doc = await fetchMiotSpecDocument(dev.model, this.fetchFn).catch(() => null);
        miotSpec =
          (doc ? parseMiotAirPurifierSpecJson(dev.model, doc.specJson, doc.urn, this.now()) : null) ??
          buildDefaultAirPurifierSpec(dev.model, this.now());
      }
      storedDevices.push({
        did: dev.did,
        name: dev.name,
        model: dev.model,
        kind,
        token: dev.token,
        localIp: dev.localIp,
        ...(dev.mac ? { mac: dev.mac } : {}),
        server: dev.server,
        ...(miotSpec ? { miotSpec } : {}),
      });
    }

    const current = await this.loadConfig();
    await this.saveConfig({
      ...current,
      xiaomi: {
        ...(cloudAuth ? { cloudAuth } : current.xiaomi?.cloudAuth ? { cloudAuth: current.xiaomi.cloudAuth } : {}),
        devices: storedDevices,
        updatedAt: this.now(),
      },
    });
    return storedDevices;
  }

  /* ------------------------------------------------------------------------ */
  /*  2. Smart Life / Tuya QR Eşleştirme & Customer API                       */
  /* ------------------------------------------------------------------------ */

  async startSmartLifeQrPairing(userCodeRaw: string): Promise<SmartHomeQrStartResult> {
    const userCode = userCodeRaw.trim();
    if (!userCode || userCode.length < 4) {
      return {
        ok: false,
        error:
          'Smart Life uygulamasından Kullanıcı Kodunu gir (Ben → Ayarlar → Hesap ve Güvenlik → Kullanıcı Kodu).',
      };
    }

    for (const [id, prev] of this.qrSessions) {
      if (prev.provider === 'smart_life') {
        prev.aborted = true;
        this.qrSessions.delete(id);
      }
    }

    try {
      const qs = new URLSearchParams({
        clientid: TUYA_CLIENT_ID,
        usercode: userCode,
        schema: TUYA_SCHEMA,
      });
      const res = await fetchWithTimeout(
        this.fetchFn,
        `https://${TUYA_QR_HOST}/v1.0/m/life/home-assistant/qrcode/tokens?${qs.toString()}`,
        { method: 'POST' }
      );
      const body = (await res.json()) as {
        success?: boolean;
        msg?: string;
        result?: { qrcode?: string };
      };
      const qrToken = body.result?.qrcode?.trim() ?? '';
      if (!body.success || !qrToken) {
        return {
          ok: false,
          error: body.msg || 'Smart Life QR kodu oluşturulamadı; Kullanıcı Kodunu kontrol et.',
        };
      }

      const loginPayload = `tuyaSmart--qrLogin?token=${qrToken}`;
      const qrDataUrl = renderQrSvgDataUrl(loginPayload);
      const sessionId = randomUUID();
      const expiresAt = this.now() + 180_000;
      const session: SmartHomeQrSession = {
        id: sessionId,
        provider: 'smart_life',
        expiresAt,
        status: 'waiting',
        devices: [],
        aborted: false,
      };
      this.qrSessions.set(sessionId, session);
      void this.runSmartLifeQrPoll(session, qrToken, userCode);

      return { ok: true, sessionId, qrDataUrl, loginUrl: loginPayload, expiresAt };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Smart Life QR başlatılamadı.',
      };
    }
  }

  private async runSmartLifeQrPoll(
    session: SmartHomeQrSession,
    qrToken: string,
    userCode: string
  ): Promise<void> {
    try {
      while (!session.aborted && this.now() < session.expiresAt) {
        await new Promise((r) => setTimeout(r, 2_000));
        if (session.aborted) return;

        const qs = new URLSearchParams({ clientid: TUYA_CLIENT_ID, usercode: userCode });
        let body: {
          success?: boolean;
          code?: number;
          msg?: string;
          t?: number;
          result?: {
            access_token?: string;
            refresh_token?: string;
            expire_time?: number;
            uid?: string;
            endpoint?: string;
            terminal_id?: string;
          };
        };
        try {
          const res = await fetchWithTimeout(
            this.fetchFn,
            `https://${TUYA_QR_HOST}/v1.0/m/life/home-assistant/qrcode/tokens/${encodeURIComponent(qrToken)}?${qs.toString()}`,
            { method: 'GET' }
          );
          body = (await res.json()) as typeof body;
        } catch {
          continue;
        }

        if (!body.success) {
          // 1106 / waiting benzeri kodlar kullanıcı henüz okutmadı demektir
          if (body.code === 1010 || /expire/i.test(body.msg ?? '')) {
            session.status = 'expired';
            session.error = 'Smart Life QR kodunun süresi doldu.';
            return;
          }
          continue;
        }

        const result = body.result;
        if (!result?.access_token || !result.refresh_token || !result.endpoint) {
          session.status = 'error';
          session.error = 'Smart Life giriş yanıtı eksik geldi.';
          return;
        }

        session.status = 'fetching_devices';
        const baseTimeMs = typeof body.t === 'number' && body.t > 0 ? body.t : this.now();
        const expireSec = typeof result.expire_time === 'number' ? result.expire_time : 7_200;
        let smartLifeCfg: StoredSmartLifeConfig = {
          userCode,
          endpoint: result.endpoint.replace(/\/+$/, ''),
          uid: result.uid ?? '',
          accessToken: result.access_token,
          refreshToken: result.refresh_token,
          expireTimeMs: baseTimeMs + expireSec * 1_000,
          ...(result.terminal_id ? { terminalId: result.terminal_id } : {}),
          devices: [],
          updatedAt: this.now(),
        };

        const devices = await this.discoverSmartLifeDevices(smartLifeCfg);
      if (!devices.length) {
        session.status = 'error';
        session.error = 'Smart Life hesabında paylaşılan cihaz bulunamadı.';
        return;
      }
        smartLifeCfg = { ...smartLifeCfg, devices, updatedAt: this.now() };
        const current = await this.loadConfig();
        await this.saveConfig({ ...current, smartLife: smartLifeCfg });
        if (this.tuyaMq) {
          this.tuyaMq.restart();
        }

        session.devices = devices.map((d) => ({
          id: d.id,
          provider: 'smart_life',
          kind: d.kind,
          name: d.name,
          model: d.productName || d.category,
          online: d.online,
        }));
        session.status = 'completed';
        return;
      }

      if (!session.aborted && session.status === 'waiting') {
        session.status = 'expired';
        session.error = 'Smart Life QR kodunun süresi doldu.';
      }
    } catch (err) {
      if (!session.aborted) {
        session.status = 'error';
        session.error = err instanceof Error ? err.message : 'Smart Life eşleştirmesi başarısız.';
      }
    }
  }

  async pollQrPairing(sessionId: string): Promise<SmartHomeQrPollResult> {
    const session = this.qrSessions.get(sessionId);
    if (!session) {
      return { status: 'expired', error: 'Eşleştirme oturumu bulunamadı.' };
    }
    const state = session.status === 'completed' ? await this.getState() : undefined;
    return {
      status: session.status,
      ...(session.error ? { error: session.error } : {}),
      ...(session.devices.length > 0 ? { devices: session.devices } : {}),
      ...(state ? { state } : {}),
    };
  }

  private async tuyaRequest(
    cfg: StoredSmartLifeConfig,
    method: 'GET' | 'POST',
    path: string,
    params?: Record<string, unknown>,
    body?: Record<string, unknown>,
    skipRefresh = false
  ): Promise<{ result: unknown; updatedCfg: StoredSmartLifeConfig }> {
    let activeCfg = cfg;
    if (!skipRefresh && activeCfg.expireTimeMs - TUYA_REFRESH_MARGIN_MS <= this.now()) {
      // Eşzamanlı çağrıların tek kullanımlık refresh token'ı yarışla bozmasını engelle.
      if (!this.tuyaRefreshInFlight) {
        this.tuyaRefreshInFlight = (async () => {
          const latest = (await this.loadConfig()).smartLife ?? activeCfg;
          if (latest.expireTimeMs - TUYA_REFRESH_MARGIN_MS > this.now()) return latest;
          // Resmi Tuya paylaşım kütüphanesi gibi: yenileme isteğinde süresi dolmuş erişim anahtarı
          // gönderilmez. Gönderilirse Tuya yenilemeyi reddediyor ve bağlantı ertesi gün kopuyordu.
          const refreshed = await this.tuyaRequest(
            { ...latest, accessToken: '' },
            'GET',
            `/v1.0/m/token/${encodeURIComponent(latest.refreshToken)}`,
            undefined,
            undefined,
            true
          );
          const resObj = refreshed.result as Record<string, unknown> | null;
          if (resObj && typeof resObj.accessToken === 'string' && typeof resObj.refreshToken === 'string') {
            const expireSec = typeof resObj.expireTime === 'number' ? resObj.expireTime : 7_200;
            const nextCfg: StoredSmartLifeConfig = {
              ...latest,
              accessToken: resObj.accessToken,
              refreshToken: resObj.refreshToken,
              uid: typeof resObj.uid === 'string' ? resObj.uid : latest.uid,
              expireTimeMs: this.now() + expireSec * 1_000,
              updatedAt: this.now(),
            };
            const current = await this.loadConfig();
            await this.saveConfig({ ...current, smartLife: nextCfg });
            return nextCfg;
          }
          return latest;
        })().finally(() => {
          this.tuyaRefreshInFlight = null;
        });
      }
      activeCfg = await this.tuyaRefreshInFlight;
    }

    const rid = randomUUID();
    const sid = '';
    const hashKey = createHash('md5')
      .update(`${rid}${activeCfg.refreshToken}`, 'utf8')
      .digest('hex');
    const secret = tuyaDeriveSecret(rid, sid, hashKey);

    let queryEncdata = '';
    let url = `${activeCfg.endpoint}${path}`;
    if (params && Object.keys(params).length > 0) {
      queryEncdata = tuyaAesGcmEncrypt(JSON.stringify(params), secret);
      const qs = new URLSearchParams({ encdata: queryEncdata });
      url = `${url}?${qs.toString()}`;
    }

    let bodyEncdata = '';
    let bodyPayload: string | undefined;
    if (body && Object.keys(body).length > 0) {
      bodyEncdata = tuyaAesGcmEncrypt(JSON.stringify(body), secret);
      bodyPayload = JSON.stringify({ encdata: bodyEncdata });
    }

    const headers: Record<string, string> = {
      'X-appKey': TUYA_CLIENT_ID,
      'X-requestId': rid,
      'X-sid': sid,
      'X-time': String(this.now()),
      ...(activeCfg.accessToken ? { 'X-token': activeCfg.accessToken } : {}),
    };
    headers['X-sign'] = tuyaRestfulSign(hashKey, queryEncdata, bodyEncdata, headers);
    if (bodyPayload) headers['Content-Type'] = 'application/json';

    const res = await fetchWithTimeout(this.fetchFn, url, {
      method,
      headers,
      ...(bodyPayload ? { body: bodyPayload } : {}),
    });
    if (!res.ok) {
      throw new Error(`Smart Life isteği başarısız oldu (HTTP ${res.status}).`);
    }
    const rawJson = (await res.json()) as {
      success?: boolean;
      code?: unknown;
      msg?: string;
      result?: unknown;
    };
    if (!rawJson.success || (method === 'POST' && rawJson.result === false)) {
      throw new Error(rawJson.msg || `Smart Life hatası (${String(rawJson.code ?? '')})`);
    }
    if (typeof rawJson.result === 'string' && rawJson.result.length > 0) {
      const decrypted = tuyaAesGcmDecrypt(rawJson.result, secret);
      try {
        return { result: JSON.parse(decrypted), updatedCfg: activeCfg };
      } catch {
        return { result: decrypted, updatedCfg: activeCfg };
      }
    }
    return { result: rawJson.result, updatedCfg: activeCfg };
  }

  private async discoverSmartLifeDevices(
    cfg: StoredSmartLifeConfig
  ): Promise<readonly StoredSmartLifeDevice[]> {
    const homesRes = await this.tuyaRequest(cfg, 'GET', '/v1.0/m/life/users/homes');
    const homes = Array.isArray(homesRes.result)
      ? (homesRes.result as Array<Record<string, unknown>>)
      : [];
    const devices: StoredSmartLifeDevice[] = [];
    const seen = new Set<string>();

    for (const home of homes) {
      const homeId = home.ownerId !== undefined ? String(home.ownerId) : '';
      if (!homeId) continue;
      const devRes = await this.tuyaRequest(homesRes.updatedCfg, 'GET', '/v1.0/m/life/ha/home/devices', {
        homeId,
      });
      const list = Array.isArray(devRes.result)
        ? (devRes.result as Array<Record<string, unknown>>)
        : [];
      for (const item of list) {
        const id = typeof item.id === 'string' ? item.id : '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const name = typeof item.name === 'string' ? item.name : 'Smart Life Cihaz';
        const category = typeof item.category === 'string' ? item.category : '';
        const productName = typeof item.product_name === 'string' ? item.product_name : undefined;
        const online = typeof item.online === 'boolean' ? item.online : undefined;

        let functions: StoredTuyaDpSpec[] | undefined;
        let statusSpecs: StoredTuyaDpSpec[] | undefined;
        try {
          const specRes = await this.tuyaRequest(
            devRes.updatedCfg,
            'GET',
            `/v1.1/m/life/${encodeURIComponent(id)}/specifications`
          );
          const specObj = specRes.result as Record<string, unknown> | null;
          if (specObj && Array.isArray(specObj.functions)) {
            functions = (specObj.functions as Array<Record<string, unknown>>)
              .filter((f) => typeof f.code === 'string')
              .map((f) => ({
                code: String(f.code),
                type: typeof f.type === 'string' ? f.type : 'Boolean',
                ...(typeof f.values === 'string' ? { values: f.values } : {}),
              }));
          }
          if (specObj && Array.isArray(specObj.status)) {
            statusSpecs = (specObj.status as Array<Record<string, unknown>>)
              .filter((s) => typeof s.code === 'string')
              .map((s) => ({
                code: String(s.code),
                type: typeof s.type === 'string' ? s.type : 'String',
                ...(typeof s.values === 'string' ? { values: s.values } : {}),
              }));
          }
        } catch {
          // Özellik şeması alınamazsa cihazı yine de kaydet.
        }

        const kind = classifySmartHomeKind({
          category,
          model: productName,
          name,
          capabilities: [
            ...(functions?.map((f) => f.code) ?? []),
            ...(statusSpecs?.map((s) => s.code) ?? []),
          ],
        });

        devices.push({
          id,
          name,
          category,
          ...(productName ? { productName } : {}),
          kind,
          ...(online !== undefined ? { online } : {}),
          ...(functions ? { functions } : {}),
          ...(statusSpecs ? { statusSpecs } : {}),
        });
      }
    }

    return devices;
  }

  /* ------------------------------------------------------------------------ */
  /*  3. Samsung SmartThings Bağlantısı (Buzdolabı)                           */
  /* ------------------------------------------------------------------------ */

  async connectSmartThings(input: {
    readonly useCli?: boolean;
    readonly accessToken?: string;
    readonly refreshToken?: string;
    readonly clientId?: string;
    readonly clientSecret?: string;
  }): Promise<SmartHomeConnectResult> {
    const accessToken = input.accessToken?.trim();
    if (!input.useCli && !accessToken) {
      return { ok: false, error: 'Samsung hesabına giriş yap veya geçici erişim anahtarı gir.' };
    }
    try {
      let items: Array<Record<string, unknown>>;
      if (input.useCli) {
        items = await this.smartThingsPort.devices();
      } else {
        const res = await fetchWithTimeout(this.fetchFn, `${SMARTTHINGS_API_BASE}/devices`, {
          headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        });
        if (res.status === 401 || res.status === 403) {
          return { ok: false, error: 'SmartThings oturumu geçersiz veya yetkisiz.' };
        }
        if (!res.ok) {
          return { ok: false, error: `SmartThings bağlantı hatası (HTTP ${res.status}).` };
        }
        const body = (await res.json()) as { items?: Array<Record<string, unknown>> };
        items = Array.isArray(body.items) ? body.items : [];
      }
      const devices: StoredSmartThingsDevice[] = items
        .filter((d) => typeof d.deviceId === 'string')
        .map((d) => {
          const componentsRaw = Array.isArray(d.components)
            ? (d.components as Array<Record<string, unknown>>)
            : [];
          const capabilities: string[] = [];
          const components: string[] = [];
          for (const comp of componentsRaw) {
            if (typeof comp.id === 'string') components.push(comp.id);
            const caps = Array.isArray(comp.capabilities)
              ? (comp.capabilities as Array<Record<string, unknown>>)
              : [];
            for (const c of caps) {
              if (typeof c.id === 'string' && !capabilities.includes(c.id)) capabilities.push(c.id);
            }
          }
          const name = typeof d.name === 'string' ? d.name : 'Samsung Cihaz';
          const label = typeof d.label === 'string' && d.label.trim() ? d.label.trim() : undefined;
          const ocf = d.ocf as Record<string, unknown> | undefined;
          const model =
            (typeof ocf?.ocfDeviceType === 'string' ? ocf.ocfDeviceType : '') ||
            (typeof d.deviceTypeName === 'string' ? d.deviceTypeName : '');

          const kind = classifySmartHomeKind({
            name: [name, label].filter(Boolean).join(' '),
            model,
            capabilities,
          });
          return {
            deviceId: String(d.deviceId),
            name,
            ...(label ? { label } : {}),
            kind,
            capabilities,
            components,
          };
        })
        .filter((device) => device.kind === 'refrigerator');
      if (!devices.length) {
        return { ok: false, error: 'Samsung hesabında buzdolabı bulunamadı. SmartThings’teki ev ve hesap seçimini kontrol et.' };
      }
      const hasOAuth = !input.useCli && Boolean(input.refreshToken?.trim() && input.clientId?.trim() && input.clientSecret?.trim());
      const stored: StoredSmartThingsConfig = {
        authMode: input.useCli ? 'cli' : hasOAuth ? 'oauth' : 'pat',
        ...(!input.useCli && accessToken ? { accessToken } : {}),
        ...(hasOAuth
          ? {
              refreshToken: input.refreshToken!.trim(),
              clientId: input.clientId!.trim(),
              clientSecret: input.clientSecret!.trim(),
              expiresAtMs: this.now() + 23 * 3_600_000,
            }
          : {}),
        devices,
        updatedAt: this.now(),
      };
      const current = await this.loadConfig();
      await this.saveConfig({ ...current, smartThings: stored });

      const state = this.toPublicState({ ...current, smartThings: stored });
      return {
        ok: true,
        summary: `Samsung hesabı bağlandı. ${devices.length} buzdolabı kaydı bulundu.`,
        state,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'SmartThings bağlantısı kurulamadı.',
      };
    }
  }

  private async ensureSmartThingsToken(cfg: StoredSmartThingsConfig): Promise<StoredSmartThingsConfig> {
    if (
      cfg.authMode !== 'oauth' ||
      !cfg.refreshToken ||
      !cfg.clientId ||
      !cfg.clientSecret ||
      (cfg.expiresAtMs && cfg.expiresAtMs - 120_000 > this.now())
    ) {
      return cfg;
    }

    const basic = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`, 'utf8').toString('base64');
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: cfg.refreshToken,
    });
    const res = await fetchWithTimeout(this.fetchFn, SMARTTHINGS_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });
    if (!res.ok) return cfg;
    const json = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!json.access_token) return cfg;
    const next: StoredSmartThingsConfig = {
      ...cfg,
      accessToken: json.access_token,
      refreshToken: json.refresh_token || cfg.refreshToken,
      expiresAtMs: this.now() + (typeof json.expires_in === 'number' ? json.expires_in : 86_400) * 1_000,
      updatedAt: this.now(),
    };
    const current = await this.loadConfig();
    await this.saveConfig({ ...current, smartThings: next });
    return next;
  }

  /* ------------------------------------------------------------------------ */
  /*  4. Haier hOn Bağlantısı (2026 CIAM PKCE — Çamaşır & Kurutma Makinesi)   */
  /* ------------------------------------------------------------------------ */

  private async authenticateHaierHon(
    email: string,
    password: string | undefined,
    existing?: { sessionId?: string; codeVerifier?: string; refreshToken?: string }
  ): Promise<{
    sessionId: string;
    codeVerifier: string;
    idToken: string;
    accessToken: string;
    refreshToken: string;
    cognitoToken: string;
  }> {
    const baseHeaders = {
      'x-api-key': HAIER_HON_API_KEY,
      'User-Agent': 'Chrome/999.999.999.999',
      Accept: 'application/json',
    };

    const exchangeToken = async (sessionId: string, codeVerifier: string) => {
      const res = await fetchWithTimeout(this.fetchFn, `${HAIER_HON_API_URL}/ciam/token`, {
        method: 'POST',
        headers: { ...baseHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId, code_verifier: codeVerifier }),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as {
        tokens?: {
          id_token?: string;
          access_token?: string;
          refresh_token?: string;
          cognito_token?: string;
        };
      };
      const t = json.tokens;
      if (!t?.id_token || !t.cognito_token) return null;
      return {
        sessionId,
        codeVerifier,
        idToken: t.id_token,
        accessToken: t.access_token ?? '',
        refreshToken: t.refresh_token ?? '',
        cognitoToken: t.cognito_token,
      };
    };

    // Kalıcı yenileme: kimlik jetonu ~8 saatte doluyor. hOn uygulaması gibi yenileme anahtarı +
    // oturum kimliğiyle tazele (eski yol yalnız ikinci jetonu yeniliyor, kimlik jetonunu eski
    // bıraktığı için sunucu ertesi gün 403 veriyordu).
    if (existing?.sessionId && existing.refreshToken) {
      const res = await fetchWithTimeout(this.fetchFn, `${HAIER_HON_API_URL}/ciam/refresh`, {
        method: 'POST',
        headers: { ...baseHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: existing.refreshToken, session_id: existing.sessionId }),
      }).catch(() => null);
      if (res?.ok) {
        const json = (await res.json().catch(() => null)) as {
          tokens?: {
            id_token?: string;
            access_token?: string;
            refresh_token?: string;
            cognito_token?: string;
          };
        } | null;
        const t = json?.tokens;
        if (t?.id_token && t.cognito_token) {
          return {
            sessionId: existing.sessionId,
            codeVerifier: existing.codeVerifier ?? '',
            idToken: t.id_token,
            accessToken: t.access_token ?? '',
            refreshToken: t.refresh_token || existing.refreshToken,
            cognitoToken: t.cognito_token,
          };
        }
      }
    }

    // Önce mevcut oturumla ucuz yenileme dene
    if (existing?.sessionId && existing.codeVerifier) {
      const renewed = await exchangeToken(existing.sessionId, existing.codeVerifier).catch(() => null);
      if (renewed) return renewed;
    }

    if (!password) {
      throw new Error('hOn oturumu yenilenemedi. Ayarlardan hOn hesabına yeniden giriş yap.');
    }

    // Tam CIAM PKCE girişi
    const codeVerifier = randomBytes(64).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier, 'utf8').digest('base64url');
    const qs = new URLSearchParams({
      username: email,
      password,
      code_challenge: codeChallenge,
    });
    // Yetkilendirme adresi kimlik bilgisi içeriyor. Hata metnine veya yönlendirmeye taşıma.
    const authRes = await fetchWithTimeout(
      this.fetchFn,
      `${HAIER_HON_API_URL}/ciam/authorize?${qs.toString()}`,
      { method: 'GET', headers: baseHeaders, redirect: 'error' }
    ).catch(() => null);
    if (!authRes) throw new Error('hOn giriş hizmetine erişilemedi.');
    if (authRes.status === 401) {
      throw new Error('Haier hOn e-posta veya şifresi hatalı.');
    }
    if (!authRes.ok) {
      throw new Error(`Haier hOn girişi başarısız oldu (HTTP ${authRes.status}).`);
    }
    const authJson = (await authRes.json()) as { session_id?: string };
    const sessionId = authJson.session_id ?? '';
    if (!sessionId) {
      throw new Error('Haier hOn oturum kimliği alınamadı.');
    }

    const tokens = await exchangeToken(sessionId, codeVerifier);
    if (!tokens) {
      throw new Error('Haier hOn erişim belirteci alınamadı.');
    }
    return tokens;
  }

  async connectHaierHon(input: {
    readonly email: string;
    readonly password: string;
  }): Promise<SmartHomeConnectResult> {
    const email = input.email.trim();
    const password = input.password;
    if (!email || !password) {
      return { ok: false, error: 'Haier hOn e-posta ve şifresini gir.' };
    }

    try {
      const tokens = await this.authenticateHaierHon(email, password);
      const mobileId = `sovra-${randomBytes(4).toString('hex')}`;
      const apiHeaders = {
        'x-api-key': HAIER_HON_API_KEY,
        'id-token': tokens.idToken,
        'cognito-token': tokens.cognitoToken,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };

      let rawAppliances: Array<Record<string, unknown>> = [];
      const unifiedRes = await fetchWithTimeout(
        this.fetchFn,
        `${HAIER_HON_API_URL}/unified-api/v1/view/appliance-list`,
        {
          method: 'POST',
          headers: apiHeaders,
          body: JSON.stringify({ deviceId: mobileId }),
        }
      );
      if (unifiedRes.ok) {
        const uJson = (await unifiedRes.json()) as {
          modules?: { applianceList?: { payload?: { appliances?: Array<Record<string, unknown>> } } };
        };
        rawAppliances = uJson.modules?.applianceList?.payload?.appliances ?? [];
      }

      if (rawAppliances.length === 0) {
        const legacyRes = await fetchWithTimeout(
          this.fetchFn,
          `${HAIER_HON_API_URL}/commands/v1/appliance`,
          { method: 'GET', headers: apiHeaders }
        );
        if (legacyRes.ok) {
          const lJson = (await legacyRes.json()) as {
            payload?: { appliances?: Array<Record<string, unknown>> };
          };
          rawAppliances = lJson.payload?.appliances ?? [];
        }
      }

      const devices: StoredHaierDevice[] = rawAppliances
        .filter((a) => typeof a.macAddress === 'string')
        .map((a) => {
          const applianceType = typeof a.applianceTypeName === 'string'
            ? a.applianceTypeName
            : typeof a.applianceType === 'string'
              ? a.applianceType
              : '';
          const nick =
            (typeof a.nickName === 'string' && a.nickName.trim()) ||
            (typeof a.modelName === 'string' && a.modelName.trim()) ||
            `Haier ${applianceType || 'Cihaz'}`;
          const kind = classifySmartHomeKind({
            applianceType,
            name: nick,
            model: typeof a.modelName === 'string' ? a.modelName : undefined,
          });
          return {
            macAddress: String(a.macAddress),
            name: nick,
            applianceType,
            ...(a.applianceModelId !== undefined ? { applianceModelId: String(a.applianceModelId) } : {}),
            ...(typeof a.code === 'string' ? { code: a.code } : {}),
            ...(typeof a.series === 'string' ? { series: a.series } : {}),
            ...(a.eepromId !== undefined ? { eepromId: String(a.eepromId) } : {}),
            ...(typeof a.fwVersion === 'string' ? { fwVersion: a.fwVersion } : {}),
            kind,
          };
        });

      if (!devices.some((d) => d.kind === 'washer' || d.kind === 'dryer' || d.kind === 'dishwasher')) {
        return {
          ok: false,
          error: rawAppliances.length
            ? 'hOn hesabında uyumlu bir makine bulunamadı.'
            : 'hOn makine listesi alınamadı. Cihazların kayıtlı olduğu hesabı kontrol et.',
        };
      }
      const stored: StoredHaierHonConfig = {
        email,
        mobileId,
        sessionId: tokens.sessionId,
        codeVerifier: tokens.codeVerifier,
        idToken: tokens.idToken,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        cognitoToken: tokens.cognitoToken,
        tokenObtainedAtMs: this.now(),
        devices,
        updatedAt: this.now(),
      };
      const current = await this.loadConfig();
      await this.saveConfig({ ...current, haierHon: stored });
      return {
        ok: true,
        summary: `Haier hOn bağlandı (${devices.length} cihaz bulundu).`,
        state: this.toPublicState({ ...current, haierHon: stored }),
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Haier hOn bağlantısı kurulamadı.',
      };
    }
  }

  private async ensureHaierTokens(cfg: StoredHaierHonConfig): Promise<StoredHaierHonConfig> {
    const sevenHoursMs = 7 * 3_600_000;
    if (
      cfg.idToken &&
      cfg.cognitoToken &&
      cfg.tokenObtainedAtMs &&
      this.now() - cfg.tokenObtainedAtMs < sevenHoursMs
    ) {
      return cfg;
    }
    if (!this.haierRefreshInFlight) {
      this.haierRefreshInFlight = (async () => {
        const latest = (await this.loadConfig()).haierHon ?? cfg;
        if (
          latest.idToken &&
          latest.cognitoToken &&
          latest.tokenObtainedAtMs &&
          this.now() - latest.tokenObtainedAtMs < sevenHoursMs
        ) {
          return latest;
        }
        const tokens = await this.authenticateHaierHon(latest.email, undefined, {
          sessionId: latest.sessionId,
          codeVerifier: latest.codeVerifier,
          refreshToken: latest.refreshToken,
        });
        const next: StoredHaierHonConfig = {
          email: latest.email,
          mobileId: latest.mobileId,
          devices: latest.devices,
          sessionId: tokens.sessionId,
          codeVerifier: tokens.codeVerifier,
          idToken: tokens.idToken,
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          cognitoToken: tokens.cognitoToken,
          tokenObtainedAtMs: this.now(),
          updatedAt: this.now(),
        };
        const current = await this.loadConfig();
        await this.saveConfig({ ...current, haierHon: next });
        return next;
      })().finally(() => {
        this.haierRefreshInFlight = null;
      });
    }
    return this.haierRefreshInFlight;
  }

  /* ------------------------------------------------------------------------ */
  /*  5. Beko HomeWhiz Bağlantısı (Arçelik/Beko Cloud + AWS IoT Data Plane)   */
  /* ------------------------------------------------------------------------ */

  private async loginHomeWhiz(username: string, password: string): Promise<{
    accessKey: string;
    secretKey: string;
    sessionToken: string;
    expirationMs: number;
  }> {
    const res = await fetchWithTimeout(this.fetchFn, HOMEWHIZ_AUTH_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'HomeWhiz/1.0',
        Accept: 'application/json',
      },
      body: JSON.stringify({ username, password }),
    });
    const body = (await res.json()) as {
      success?: boolean;
      message?: string;
      data?: {
        credentials?: {
          accessKey?: string;
          secretKey?: string;
          sessionToken?: string;
          expiration?: number;
        };
      };
    };
    const creds = body.data?.credentials;
    if (!res.ok || body.success === false || !creds?.accessKey || !creds.secretKey || !creds.sessionToken) {
      throw new Error(
        body.message ||
          'Beko HomeWhiz girişi başarısız. Google ile açtıysan HomeWhiz uygulamasından hesap şifresi belirlemelisin.'
      );
    }
    return {
      accessKey: creds.accessKey,
      secretKey: creds.secretKey,
      sessionToken: creds.sessionToken,
      expirationMs: typeof creds.expiration === 'number' ? creds.expiration : this.now() + 3_000_000,
    };
  }

  private async homeWhizSignedRequest(
    creds: { accessKey: string; secretKey: string; sessionToken: string },
    input: {
      readonly method: 'GET' | 'POST';
      readonly host: string;
      readonly canonicalUri: string;
      readonly canonicalQueryString?: string;
      readonly body?: string;
      readonly service: 'execute-api' | 'iotdata';
    }
  ): Promise<Response> {
    const headers = buildAwsV4SignedHeaders({
      method: input.method,
      host: input.host,
      canonicalUri: input.canonicalUri,
      canonicalQueryString: input.canonicalQueryString,
      body: input.body,
      region: HOMEWHIZ_REGION,
      service: input.service,
      accessKey: creds.accessKey,
      secretKey: creds.secretKey,
      sessionToken: creds.sessionToken,
      nowMs: this.now(),
    });
    const url =
      `https://${input.host}${input.canonicalUri}` +
      (input.canonicalQueryString ? `?${input.canonicalQueryString}` : '');
    return fetchWithTimeout(this.fetchFn, url, {
      method: input.method,
      headers,
      ...(input.body ? { body: input.body } : {}),
    });
  }

  async connectBekoHomeWhiz(input: {
    readonly username: string;
    readonly password: string;
  }): Promise<SmartHomeConnectResult> {
    const username = input.username.trim();
    const password = input.password;
    if (!username || !password) {
      return { ok: false, error: 'Beko HomeWhiz e-posta ve şifresini gir.' };
    }

    try {
      const creds = await this.loginHomeWhiz(username, password);
      const homesRes = await this.homeWhizSignedRequest(creds, {
        method: 'GET',
        host: HOMEWHIZ_SMARTHOME_HOST,
        canonicalUri: '/my-homes',
        service: 'execute-api',
      });
      if (!homesRes.ok) {
        return { ok: false, error: `HomeWhiz ev listesi alınamadı (HTTP ${homesRes.status}).` };
      }
      const homesJson = (await homesRes.json()) as { data?: Array<{ id?: number }> };
      const homes = Array.isArray(homesJson.data) ? homesJson.data : [];
      const devices: StoredBekoDevice[] = [];

      for (const home of homes) {
        if (typeof home.id !== 'number') continue;
        const devRes = await this.homeWhizSignedRequest(creds, {
          method: 'GET',
          host: HOMEWHIZ_SMARTHOME_HOST,
          canonicalUri: `/my-homes/${home.id}`,
          service: 'execute-api',
        });
        if (!devRes.ok) continue;
        const devJson = (await devRes.json()) as {
          data?: { appliances?: Array<Record<string, unknown>> };
        };
        const list = devJson.data?.appliances ?? [];
        for (const a of list) {
          const applianceId = typeof a.applianceId === 'string' ? a.applianceId : '';
          if (!applianceId) continue;
          const name = typeof a.name === 'string' && a.name.trim() ? a.name.trim() : 'Beko Cihaz';
          const model = typeof a.model === 'string' ? a.model : '';
          const applianceType = typeof a.applianceType === 'number' ? a.applianceType : 0;
          const connectivity = typeof a.connectivity === 'string' ? a.connectivity : 'WIFI';
          const kind = classifySmartHomeKind({ applianceType, model, name });

          let byteMap: StoredHomeWhizByteMap | undefined;
          try {
            const idxRes = await this.homeWhizSignedRequest(creds, {
              method: 'GET',
              host: HOMEWHIZ_API_HOST,
              canonicalUri: '/procam/contents',
              canonicalQueryString: `applianceId=${encodeURIComponent(applianceId)}&ctype=CONFIGURATION&lang=en-GB&testMode=true`,
              service: 'execute-api',
            });
            if (idxRes.ok) {
              const idxJson = (await idxRes.json()) as {
                data?: { results?: Array<{ cid?: string; ctype?: string; ver?: number; lang?: string }> };
              };
              const cfgDesc = idxJson.data?.results?.find((r) => r.ctype === 'CONFIGURATION');
              if (cfgDesc?.cid && cfgDesc.ver !== undefined && cfgDesc.lang) {
                const s3Url = `https://s3-eu-west-1.amazonaws.com/procam-contents/CONFIGURATIONS/${cfgDesc.cid}/v${cfgDesc.ver}/${cfgDesc.cid}.${cfgDesc.lang}.json`;
                const s3Res = await fetchWithTimeout(this.fetchFn, s3Url);
                if (s3Res.ok) {
                  const cfgJson = (await s3Res.json()) as Record<string, unknown>;
                  byteMap = extractHomeWhizByteMap(cfgJson);
                }
              }
            }
          } catch {
            // Byte haritası opsiyonel; gölge ham olarak yine okunabilir.
          }

          devices.push({
            applianceId,
            name,
            model,
            applianceType,
            connectivity,
            kind,
            ...(byteMap ? { byteMap } : {}),
          });
        }
      }

      const stored: StoredBekoHomeWhizConfig = {
        username,
        password,
        accessKey: creds.accessKey,
        secretKey: creds.secretKey,
        sessionToken: creds.sessionToken,
        expirationMs: creds.expirationMs,
        devices,
        updatedAt: this.now(),
      };
      const current = await this.loadConfig();
      await this.saveConfig({ ...current, bekoHomeWhiz: stored });
      return {
        ok: true,
        summary: `Beko HomeWhiz bağlandı (${devices.length} cihaz bulundu).`,
        state: this.toPublicState({ ...current, bekoHomeWhiz: stored }),
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Beko HomeWhiz bağlantısı kurulamadı.',
      };
    }
  }

  private async ensureHomeWhizCreds(cfg: StoredBekoHomeWhizConfig): Promise<StoredBekoHomeWhizConfig> {
    if (
      cfg.accessKey &&
      cfg.secretKey &&
      cfg.sessionToken &&
      cfg.expirationMs &&
      cfg.expirationMs - 120_000 > this.now()
    ) {
      return cfg;
    }
    const creds = await this.loginHomeWhiz(cfg.username, cfg.password);
    const next: StoredBekoHomeWhizConfig = {
      ...cfg,
      accessKey: creds.accessKey,
      secretKey: creds.secretKey,
      sessionToken: creds.sessionToken,
      expirationMs: creds.expirationMs,
      updatedAt: this.now(),
    };
    const current = await this.loadConfig();
    await this.saveConfig({ ...current, bekoHomeWhiz: next });
    return next;
  }

  /* ------------------------------------------------------------------------ */
  private async icseeAvailable(feeder: StoredIcseeConfig): Promise<boolean> {
    if (!feeder.enabled || !feeder.shortcutId) return false;
    const id = await this.icseePort.find(feeder.name).catch(() => null);
    return id === feeder.shortcutId;
  }

  async configureIcseeFeeder(input: { readonly enabled: boolean; readonly name?: string }): Promise<SmartHomeConnectResult> {
    if (!input.enabled) {
      return { ok: true, summary: 'iCSee bağlantısı kaldırıldı.', state: await this.disconnectProvider('icsee') };
    }
    const name = input.name?.trim().normalize('NFC');
    if (!name || !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u.test(name)) {
      return { ok: false, error: 'iCSee Home’daki cihaz adını gir.' };
    }
    const shortcutId = await this.icseePort.find(name).catch(() => null);
    if (!shortcutId) {
      return { ok: false, error: 'Mac’te “' + name + ' 1 Porsiyon” adlı tek bir iCSee kestirmesi bulunmalı.' };
    }
    const current = await this.loadConfig();
    const icsee = { enabled: true, name, shortcutId, updatedAt: this.now() };
    await this.saveConfig({ ...current, icsee });
    return { ok: true, summary: name + ' için tek porsiyon komutu bağlandı. Mama verilmedi.', state: this.toPublicState({ ...current, icsee }) };
  }

  /* ------------------------------------------------------------------------ */
  /*  0. Google Home (Tek Gmail OAuth2 + Home MCP Streamable HTTP)            */
  /* ------------------------------------------------------------------------ */

  private closeGoogleOAuthSession(session: GoogleHomeOAuthSession): void {
    if (session.timer) {
      clearTimeout(session.timer);
      session.timer = undefined;
    }
    if (session.server) {
      try {
        session.server.close();
      } catch {
        // Zaten kapalı
      }
      session.server = undefined;
    }
  }

  async startGoogleHomeOAuth(input: {
    readonly clientId: string;
    readonly clientSecret: string;
    readonly redirectPort?: number;
  }): Promise<GoogleHomeOAuthStartResult> {
    const clientId = input.clientId.trim();
    const clientSecret = input.clientSecret.trim();
    if (!clientId || !clientSecret) {
      return {
        ok: false,
        error: 'Google Cloud OAuth İstemci Kimliği (Client ID) ve Gizli Anahtarını (Client Secret) gir.',
      };
    }

    for (const prev of this.googleOAuthSessions.values()) {
      this.closeGoogleOAuthSession(prev);
    }
    this.googleOAuthSessions.clear();

    const sessionId = randomUUID();
    const stateToken = randomBytes(16).toString('hex');
    const port = input.redirectPort && input.redirectPort > 1024 ? input.redirectPort : 8989;
    const expiresAt = this.now() + 300_000;

    return new Promise<GoogleHomeOAuthStartResult>((resolve) => {
      const server = createServer((req, res) => {
        const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
        if (reqUrl.pathname !== '/oauth/callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not found');
          return;
        }
        const code = reqUrl.searchParams.get('code') ?? '';
        const returnedState = reqUrl.searchParams.get('state') ?? '';
        const oauthError = reqUrl.searchParams.get('error') ?? '';
        const activeSession = this.googleOAuthSessions.get(sessionId);

        if (!activeSession || returnedState !== activeSession.stateToken) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h3>Geçersiz veya süresi dolmuş Google giriş oturumu.</h3>');
          return;
        }
        if (oauthError || !code) {
          activeSession.status = 'error';
          activeSession.error = oauthError
            ? `Google girişi iptal edildi veya reddedildi (${oauthError}).`
            : 'Google yetkilendirme kodu gelmedi.';
          this.closeGoogleOAuthSession(activeSession);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h3>Giriş tamamlanamadı. Bu sekmeyi kapatabilirsin.</h3>');
          return;
        }

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<!doctype html><html lang="tr"><body style="font-family:system-ui;padding:32px;text-align:center;">' +
            '<h2>Google Home bağlantısı alındı</h2>' +
            '<p>Sovra evindeki cihazları yüklüyor. Bu sekmeyi kapatıp Sovra’ya dönebilirsin.</p>' +
            '</body></html>'
        );

        activeSession.status = 'fetching_devices';
        this.closeGoogleOAuthSession(activeSession);
        void this.completeGoogleHomeOAuth(
          activeSession,
          clientId,
          clientSecret,
          code,
          activeSession.redirectUri
        );
      });

      let boundPort = port;
      const startListen = (targetPort: number, allowFallback: boolean) => {
        server.once('error', () => {
          if (allowFallback && targetPort !== 0) {
            startListen(0, false);
          } else {
            resolve({ ok: false, error: 'Yerel Google giriş dinleyicisi başlatılamadı.' });
          }
        });
        server.listen(targetPort, '127.0.0.1', () => {
          const addr = server.address();
          boundPort = typeof addr === 'object' && addr ? addr.port : targetPort;
          const redirectUri = `http://127.0.0.1:${boundPort}/oauth/callback`;
          const params = new URLSearchParams({
            client_id: clientId,
            redirect_uri: redirectUri,
            response_type: 'code',
            scope: `${GOOGLE_HOME_SCOPE} email`,
            access_type: 'offline',
            prompt: 'consent',
            state: stateToken,
          });
          const authUrl = `${GOOGLE_OAUTH_AUTH_URL}?${params.toString()}`;
          const session: GoogleHomeOAuthSession = {
            id: sessionId,
            stateToken,
            expiresAt,
            redirectUri,
            authUrl,
            status: 'waiting',
            devices: [],
            server,
          };
          session.timer = setTimeout(() => {
            if (session.status === 'waiting') {
              session.status = 'expired';
              session.error = 'Google giriş süresi doldu; yeniden başlatabilirsin.';
            }
            this.closeGoogleOAuthSession(session);
          }, 300_000);
          session.timer.unref();
          this.googleOAuthSessions.set(sessionId, session);
          resolve({ ok: true, sessionId, authUrl, redirectUri, expiresAt });
        });
      };

      startListen(port, true);
    });
  }

  private async completeGoogleHomeOAuth(
    session: GoogleHomeOAuthSession,
    clientId: string,
    clientSecret: string,
    code: string,
    redirectUri: string
  ): Promise<void> {
    try {
      const tokenRes = await fetchWithTimeout(this.fetchFn, GOOGLE_OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        }).toString(),
      });
      const tokenJson = (await tokenRes.json()) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        error_description?: string;
        error?: string;
      };
      if (!tokenRes.ok || !tokenJson.access_token) {
        session.status = 'error';
        session.error =
          tokenJson.error_description || tokenJson.error || 'Google erişim belirteci alınamadı.';
        return;
      }

      let accountEmail: string | undefined;
      try {
        const uiRes = await fetchWithTimeout(this.fetchFn, GOOGLE_USERINFO_URL, {
          headers: { Authorization: `Bearer ${tokenJson.access_token}` },
        });
        if (uiRes.ok) {
          const uiJson = (await uiRes.json()) as { email?: string };
          if (typeof uiJson.email === 'string') accountEmail = uiJson.email;
        }
      } catch {
        // E-posta bilgisi opsiyonel
      }

      const discovered = await this.discoverGoogleHomeDevices(tokenJson.access_token);
      const stored: StoredGoogleHomeConfig = {
        clientId,
        clientSecret,
        accessToken: tokenJson.access_token,
        ...(tokenJson.refresh_token ? { refreshToken: tokenJson.refresh_token } : {}),
        expiresAtMs:
          this.now() + (typeof tokenJson.expires_in === 'number' ? tokenJson.expires_in : 3_600) * 1_000,
        ...(accountEmail ? { accountEmail } : {}),
        ...(discovered.structureId ? { structureId: discovered.structureId } : {}),
        ...(discovered.structureName ? { structureName: discovered.structureName } : {}),
        devices: discovered.devices,
        updatedAt: this.now(),
      };
      const current = await this.loadConfig();
      await this.saveConfig({ ...current, googleHome: stored });

      session.devices = discovered.devices.map((d) => ({
        id: d.resourceId,
        provider: 'google_home',
        kind: d.kind,
        name: d.name,
        model: d.deviceType || 'Google Home',
      }));
      session.status = 'completed';
    } catch (err) {
      session.status = 'error';
      session.error =
        err instanceof Error
          ? err.message
          : 'Google Home cihazları alınamadı. Hesabında Google Home Premium Advanced aktif olmalı.';
    }
  }

  async pollGoogleHomeOAuth(sessionId: string): Promise<SmartHomeQrPollResult> {
    const session = this.googleOAuthSessions.get(sessionId);
    if (!session) {
      return { status: 'expired', error: 'Google giriş oturumu bulunamadı.' };
    }
    const state = session.status === 'completed' ? await this.getState() : undefined;
    return {
      status: session.status,
      ...(session.error ? { error: session.error } : {}),
      ...(session.devices.length > 0 ? { devices: session.devices } : {}),
      ...(state ? { state } : {}),
    };
  }

  private async ensureGoogleHomeToken(cfg: StoredGoogleHomeConfig): Promise<StoredGoogleHomeConfig> {
    if (
      !cfg.refreshToken ||
      !cfg.clientId ||
      !cfg.clientSecret ||
      (cfg.expiresAtMs && cfg.expiresAtMs - 120_000 > this.now())
    ) {
      return cfg;
    }
    const res = await fetchWithTimeout(this.fetchFn, GOOGLE_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        refresh_token: cfg.refreshToken,
        grant_type: 'refresh_token',
      }).toString(),
    });
    if (!res.ok) return cfg;
    const json = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!json.access_token) return cfg;
    const next: StoredGoogleHomeConfig = {
      ...cfg,
      accessToken: json.access_token,
      expiresAtMs:
        this.now() + (typeof json.expires_in === 'number' ? json.expires_in : 3_600) * 1_000,
      updatedAt: this.now(),
    };
    const current = await this.loadConfig();
    await this.saveConfig({ ...current, googleHome: next });
    return next;
  }

  private async callGoogleHomeMcp(
    accessToken: string,
    toolName: string,
    args: Record<string, unknown> = {}
  ): Promise<unknown> {
    const res = await fetchWithTimeout(this.fetchFn, GOOGLE_HOME_MCP_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-06-18',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      }),
    });
    if (res.status === 401) {
      throw new Error('Google Home oturumunun süresi dolmuş; yeniden bağlaman gerekiyor.');
    }
    if (res.status === 403) {
      throw new Error(
        'Google Home API erişimi reddedildi; Google Home Premium Advanced aboneliği ve Google Cloud Home API izni gerekiyor.'
      );
    }
    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`Google Home isteği başarısız oldu (HTTP ${res.status}).`);
    }

    // Streamable HTTP JSON veya SSE (`data: {...}`) yanıtlarını destekle
    let rpcObj: Record<string, unknown> | null = null;
    const trimmed = rawText.trim();
    if (trimmed.startsWith('{')) {
      rpcObj = JSON.parse(trimmed) as Record<string, unknown>;
    } else {
      for (const line of trimmed.split('\n')) {
        if (line.startsWith('data:')) {
          const payload = line.slice(5).trim();
          if (payload.startsWith('{')) {
            rpcObj = JSON.parse(payload) as Record<string, unknown>;
          }
        }
      }
    }
    if (!rpcObj) return null;
    if (rpcObj.error && typeof rpcObj.error === 'object') {
      const msg = (rpcObj.error as { message?: string }).message;
      throw new Error(msg || 'Google Home komutu hata döndürdü.');
    }
    const result = rpcObj.result as
      | { structuredContent?: unknown; content?: Array<{ type?: string; text?: string }>; isError?: boolean }
      | undefined;
    if (result?.isError) {
      const errText = result.content?.find((c) => typeof c.text === 'string')?.text;
      throw new Error(errText || 'Google Home işlemi tamamlanamadı.');
    }
    if (result?.structuredContent !== undefined) return result.structuredContent;
    const textPart = result?.content?.find((c) => typeof c.text === 'string')?.text;
    if (textPart) {
      try {
        return JSON.parse(textPart);
      } catch {
        return textPart;
      }
    }
    return result;
  }

  private async discoverGoogleHomeDevices(accessToken: string): Promise<{
    structureId?: string;
    structureName?: string;
    devices: readonly StoredGoogleHomeDevice[];
  }> {
    const homesRaw = (await this.callGoogleHomeMcp(accessToken, 'list_homes', {})) as
      | Record<string, unknown>
      | Array<Record<string, unknown>>
      | null;
    const homesList = Array.isArray(homesRaw)
      ? homesRaw
      : Array.isArray((homesRaw as { homes?: unknown } | null)?.homes)
        ? ((homesRaw as { homes: Array<Record<string, unknown>> }).homes)
        : Array.isArray((homesRaw as { structures?: unknown } | null)?.structures)
          ? ((homesRaw as { structures: Array<Record<string, unknown>> }).structures)
          : [];

    const firstHome = homesList[0];
    const structureId =
      typeof firstHome?.structure_id === 'string'
        ? firstHome.structure_id
        : typeof firstHome?.id === 'string'
          ? firstHome.id
          : undefined;
    const structureName =
      typeof firstHome?.name === 'string' ? firstHome.name : undefined;

    const resourcesRaw = (await this.callGoogleHomeMcp(
      accessToken,
      'list_home_resources',
      structureId ? { structure_id: structureId } : {}
    )) as Record<string, unknown> | Array<Record<string, unknown>> | null;

    const resList = Array.isArray(resourcesRaw)
      ? resourcesRaw
      : Array.isArray((resourcesRaw as { resources?: unknown } | null)?.resources)
        ? ((resourcesRaw as { resources: Array<Record<string, unknown>> }).resources)
        : Array.isArray((resourcesRaw as { devices?: unknown } | null)?.devices)
          ? ((resourcesRaw as { devices: Array<Record<string, unknown>> }).devices)
          : [];

    const devices: StoredGoogleHomeDevice[] = [];
    for (const item of resList) {
      const resourceId =
        typeof item.resource_id === 'string'
          ? item.resource_id
          : typeof item.id === 'string'
            ? item.id
            : '';
      if (!resourceId) continue;
      const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : 'Akıllı Cihaz';
      const deviceType =
        typeof item.device_type === 'string'
          ? item.device_type
          : typeof item.type === 'string'
            ? item.type
            : undefined;
      const room = typeof item.room === 'string' ? item.room : undefined;
      const traits = Array.isArray(item.traits)
        ? item.traits.map((t) => (typeof t === 'string' ? t : String((t as { name?: unknown })?.name ?? ''))).filter(Boolean)
        : undefined;
      const kind = classifySmartHomeKind({
        name,
        model: deviceType,
        capabilities: traits,
      });
      devices.push({
        resourceId,
        name,
        ...(deviceType ? { deviceType } : {}),
        ...(room ? { room } : {}),
        kind,
        ...(traits && traits.length > 0 ? { traits } : {}),
      });
    }

    return { structureId, structureName, devices };
  }

  private async executeViaGoogleHome(
    kind: SmartHomeDeviceKind,
    req: SmartHomeControlRequest
  ): Promise<SmartHomeControlResult | null> {
    const config = await this.loadConfig();
    const ghRaw = config.googleHome;
    const dev = ghRaw?.devices.find((d) => d.kind === kind);
    if (!ghRaw || !dev) return null;

    try {
      const gh = await this.ensureGoogleHomeToken(ghRaw);
      if (req.action === 'status') {
        const states = await this.callGoogleHomeMcp(gh.accessToken, 'list_home_states', {
          ...(gh.structureId ? { structure_id: gh.structureId } : {}),
          resource_ids: [dev.resourceId],
        });
        const text =
          typeof states === 'string'
            ? states
            : JSON.stringify(states ?? {}).slice(0, 220);
        return {
          ok: true,
          summary: `${dev.name} (Google Home): ${text}`,
        };
      }

      const commandMap: Partial<Record<SmartHomeActionKind, { trait: string; command: string; params?: Record<string, unknown>; tr: string }>> = {
        turn_on: { trait: 'OnOff', command: 'On', tr: 'açıldı' },
        turn_off: { trait: 'OnOff', command: 'Off', tr: 'kapatıldı' },
        start: { trait: 'OperationalState', command: 'Start', tr: 'başlatıldı' },
        pause: { trait: 'OperationalState', command: 'Pause', tr: 'duraklatıldı' },
        resume: { trait: 'OperationalState', command: 'Resume', tr: 'devam ettirildi' },
        stop: { trait: 'OperationalState', command: 'Stop', tr: 'durduruldu' },
        clean: { trait: 'OperationalState', command: 'Start', tr: 'temizleme başlatıldı' },
      };
      const mapped = commandMap[req.action];
      if (!mapped) {
        return { ok: false, summary: `${dev.name} için bu komut Google Home üzerinden desteklenmiyor.` };
      }
      await this.callGoogleHomeMcp(gh.accessToken, 'run_home_actions', {
        ...(gh.structureId ? { structure_id: gh.structureId } : {}),
        actions: [
          {
            resource_id: dev.resourceId,
            trait: mapped.trait,
            command: mapped.command,
            ...(mapped.params ? { parameters: mapped.params } : {}),
          },
        ],
      });
      return { ok: true, summary: `${dev.name} ${mapped.tr}.` };
    } catch (err) {
      return {
        ok: false,
        summary: `${dev.name} (Google Home) komutu çalıştırılamadı: ${err instanceof Error ? err.message : 'bağlantı hatası'}.`,
      };
    }
  }

  /* ------------------------------------------------------------------------ */
  /*  Ana Sesli / Arayüz Komut Yürütücüsü                                     */
  /* ------------------------------------------------------------------------ */

  async execute(request: SmartHomeControlRequest): Promise<SmartHomeControlResult> {
    if (request.action === 'list_scenes' || request.action === 'trigger_scene') {
      return this.executeSmartLifeScenes(request);
    }
    if (request.action === 'home_status' || request.target === 'all') {
      if (
        request.action === 'inspect' ||
        request.action === 'maintenance' ||
        request.action === 'history'
      ) {
        return this.executeHomeDetailed(request.action);
      }
      return this.executeHomeStatus();
    }

    switch (request.target) {
      case 'air_purifier':
        return this.executeAirPurifier(request);
      case 'cat_litter_box':
        return this.executeCatLitterBox(request);
      case 'pet_feeder':
        return this.executePetFeeder(request);
      case 'refrigerator':
        return this.executeRefrigerator(request);
      case 'washer':
        return this.executeHaierOrBekoAppliance('washer', request);
      case 'dryer':
        return this.executeHaierOrBekoAppliance('dryer', request);
      case 'dishwasher':
        return this.executeHaierOrBekoAppliance('dishwasher', request);
      default:
        return {
          ok: false,
          summary: 'Bu akıllı cihaz için desteklenen bir komut bulunamadı.',
        };
    }
  }

  private async executeHomeDetailed(
    action: 'inspect' | 'maintenance' | 'history'
  ): Promise<SmartHomeControlResult> {
    const config = await this.loadConfig();
    const tasks: Array<Promise<string | null>> = [];

    if (this.getVacuumInspectSummary) {
      tasks.push(this.getVacuumInspectSummary().catch(() => null));
    } else if (this.getVacuumStatusSummary) {
      tasks.push(this.getVacuumStatusSummary().catch(() => null));
    }
    if (config.xiaomi?.devices.some((d) => d.kind === 'air_purifier')) {
      tasks.push(
        this.executeAirPurifier({ target: 'air_purifier', action })
          .then((r) => r.summary)
          .catch(() => null)
      );
    }
    if (config.smartLife?.devices.some((d) => d.kind === 'cat_litter_box')) {
      tasks.push(
        this.executeCatLitterBox({ target: 'cat_litter_box', action })
          .then((r) => r.summary)
          .catch(() => null)
      );
    }
    if (config.smartThings?.devices.some((d) => d.kind === 'refrigerator')) {
      tasks.push(
        this.executeRefrigerator({ target: 'refrigerator', action })
          .then((r) => r.summary)
          .catch(() => null)
      );
    }
    if (config.haierHon?.devices.some((d) => d.kind === 'washer')) {
      tasks.push(
        this.executeHaierOrBekoAppliance('washer', { target: 'washer', action })
          .then((r) => r.summary)
          .catch(() => null)
      );
    }
    if (config.haierHon?.devices.some((d) => d.kind === 'dryer')) {
      tasks.push(
        this.executeHaierOrBekoAppliance('dryer', { target: 'dryer', action })
          .then((r) => r.summary)
          .catch(() => null)
      );
    }
    if (config.bekoHomeWhiz?.devices.some((d) => d.kind === 'dishwasher')) {
      tasks.push(
        this.executeHaierOrBekoAppliance('dishwasher', { target: 'dishwasher', action })
          .then((r) => r.summary)
          .catch(() => null)
      );
    }
    if (config.icsee?.shortcutId || config.smartLife?.devices.some((d) => d.kind === 'pet_feeder')) {
      tasks.push(
        this.executePetFeeder({ target: 'pet_feeder', action })
          .then((r) => r.summary)
          .catch(() => null)
      );
    }

    if (tasks.length === 0) {
      return {
        ok: false,
        summary: 'Henüz bağlı bir akıllı ev cihazı yok. Ayarlardan cihazlarını kolayca bağlayabilirsin.',
      };
    }

    const blocks = (await Promise.all(tasks)).filter((s): s is string => Boolean(s && s.trim()));
    if (blocks.length === 0) {
      return { ok: false, summary: 'Bağlı cihazların detaylı bilgilerine şu an ulaşılamadı.' };
    }
    return { ok: true, summary: blocks.join('\n\n') };
  }

  private async executeHomeStatus(): Promise<SmartHomeControlResult> {
    const config = await this.loadConfig();
    const tasks: Array<Promise<string | null>> = [];
    const coveredKinds = new Set<SmartHomeDeviceKind>();

    if (this.getVacuumStatusSummary) {
      tasks.push(this.getVacuumStatusSummary().catch(() => null));
    }
    if (config.xiaomi?.devices.some((d) => d.kind === 'air_purifier')) {
      coveredKinds.add('air_purifier');
      tasks.push(this.executeAirPurifier({ target: 'air_purifier', action: 'status' }).then((r) => r.summary).catch(() => null));
    }
    if (config.smartLife?.devices.some((d) => d.kind === 'cat_litter_box')) {
      coveredKinds.add('cat_litter_box');
      tasks.push(this.executeCatLitterBox({ target: 'cat_litter_box', action: 'status' }).then((r) => r.summary).catch(() => null));
    }
    if (config.icsee?.shortcutId || config.smartLife?.devices.some((d) => d.kind === 'pet_feeder')) {
      coveredKinds.add('pet_feeder');
      tasks.push(this.executePetFeeder({ target: 'pet_feeder', action: 'status' }).then((r) => r.summary).catch(() => null));
    }
    if (config.smartThings?.devices.some((d) => d.kind === 'refrigerator')) {
      coveredKinds.add('refrigerator');
      tasks.push(this.executeRefrigerator({ target: 'refrigerator', action: 'status' }).then((r) => r.summary).catch(() => null));
    }
    if (config.haierHon?.devices.some((d) => d.kind === 'washer')) {
      coveredKinds.add('washer');
      tasks.push(this.executeHaierOrBekoAppliance('washer', { target: 'washer', action: 'status' }).then((r) => r.summary).catch(() => null));
    }
    if (config.haierHon?.devices.some((d) => d.kind === 'dryer')) {
      coveredKinds.add('dryer');
      tasks.push(this.executeHaierOrBekoAppliance('dryer', { target: 'dryer', action: 'status' }).then((r) => r.summary).catch(() => null));
    }
    if (config.bekoHomeWhiz?.devices.some((d) => d.kind === 'dishwasher')) {
      coveredKinds.add('dishwasher');
      tasks.push(this.executeHaierOrBekoAppliance('dishwasher', { target: 'dishwasher', action: 'status' }).then((r) => r.summary).catch(() => null));
    }
    if (config.googleHome?.devices.length) {
      const ghKinds = new Set<SmartHomeDeviceKind>();
      for (const dev of config.googleHome.devices) {
        if (!coveredKinds.has(dev.kind) && !ghKinds.has(dev.kind)) {
          ghKinds.add(dev.kind);
          coveredKinds.add(dev.kind);
          tasks.push(
            this.executeViaGoogleHome(dev.kind, { target: 'all', action: 'status' })
              .then((r) => r?.summary ?? null)
              .catch(() => null)
          );
        }
      }
    }

    if (tasks.length === 0) {
      return {
        ok: false,
        summary: 'Henüz bağlı bir akıllı ev cihazı yok. Ayarlardan cihazlarını kolayca bağlayabilirsin.',
      };
    }

    const lines = (await Promise.all(tasks)).filter((s): s is string => Boolean(s && s.trim()));
    if (lines.length === 0) {
      return { ok: false, summary: 'Bağlı cihazların durumuna şu an ulaşılamadı.' };
    }
    return { ok: true, summary: lines.join(' ') };
  }

  /* ------------------------------------------------------------------------ */
  /*  Xiaomi Hava Temizleyici Yürütme (Yerel UDP + Xiaomi Cloud Yedeği)       */
  /* ------------------------------------------------------------------------ */

  private async xiaomiMiotGet(
    dev: StoredXiaomiDevice,
    cloudAuth: StoredXiaomiCloudAuth | undefined,
    props: ReadonlyArray<{ did: string; siid: number; piid: number }>
  ): Promise<Array<{ siid: number; piid: number; code: number; value?: unknown }> | null> {
    const chunkedGet = async (
      runner: (
        chunk: ReadonlyArray<{ did: string; siid: number; piid: number }>
      ) => Promise<Array<{ siid: number; piid: number; code: number; value?: unknown }> | null>
    ) => {
      const merged: Array<{ siid: number; piid: number; code: number; value?: unknown }> = [];
      for (let i = 0; i < props.length; i += 10) {
        const res = await runner(props.slice(i, i + 10));
        if (Array.isArray(res)) merged.push(...res);
      }
      return merged.some((item) => item?.code === 0 && item.value !== undefined) ? merged : null;
    };

    if (dev.localIp && dev.token) {
      try {
        const local = await chunkedGet(async (chunk) => {
          const res = await this.transport.sendCommand(dev.localIp, dev.token, 'get_properties', chunk, {
            timeoutMs: 2_500,
            retries: 1,
          });
          return Array.isArray(res)
            ? (res as Array<{ siid: number; piid: number; code: number; value?: unknown }>)
            : null;
        });
        if (local) return local;
      } catch {
        // Yerel erişim başarısızsa bulut yedeğine düş.
      }
    }
    if (cloudAuth) {
      const cloud = await chunkedGet(async (chunk) => {
        const resp = await callXiaomiCloudEncrypted(
          this.fetchFn,
          cloudAuth,
          dev.server || 'in',
          '/miotspec/prop/get',
          { params: chunk }
        );
        return Array.isArray(resp?.result)
          ? (resp.result as Array<{ siid: number; piid: number; code: number; value?: unknown }>)
          : null;
      });
      if (cloud) return cloud;
    }
    return null;
  }

  private async xiaomiMiotAction(
    dev: StoredXiaomiDevice,
    cloudAuth: StoredXiaomiCloudAuth | undefined,
    actionRef: { readonly siid: number; readonly aiid: number },
    inParams: unknown[] = []
  ): Promise<boolean> {
    const payload = { did: dev.did, siid: actionRef.siid, aiid: actionRef.aiid, in: inParams };
    if (dev.localIp && dev.token) {
      try {
        const res = (await this.transport.sendCommand(dev.localIp, dev.token, 'action', payload, {
          timeoutMs: 2_500,
          retries: 1,
        })) as { code?: number } | null;
        if (res && (res.code === 0 || res.code === undefined)) return true;
      } catch {
        // Bulut yedeğine düş.
      }
    }
    if (cloudAuth) {
      const resp = await callXiaomiCloudEncrypted(
        this.fetchFn,
        cloudAuth,
        dev.server || 'in',
        '/miotspec/action',
        { params: payload }
      );
      const r = resp?.result as { code?: number } | undefined;
      if (r && (r.code === 0 || r.code === undefined)) return true;
    }
    return false;
  }

  private async xiaomiMiotSet(
    dev: StoredXiaomiDevice,
    cloudAuth: StoredXiaomiCloudAuth | undefined,
    props: ReadonlyArray<{ did: string; siid: number; piid: number; value: unknown }>
  ): Promise<boolean> {
    const accepted = (list: unknown) =>
      Array.isArray(list) && list.length === props.length && list.every((r) => r?.code === 0);
    // Cihazın gerçek durumunu geri oku. Gecikme olursa yazma komutunu tekrarlama.
    const verify = async () => {
      const query = props.map(({ did, siid, piid }) => ({ did, siid, piid }));
      for (const wait of [150, 700]) {
        await new Promise((resolve) => setTimeout(resolve, wait));
        const values = await this.xiaomiMiotGet(dev, cloudAuth, query).catch(() => null);
        if (props.every((p) => values?.some((v) => v?.siid === p.siid && v.piid === p.piid &&
          v.code === 0 && v.value === p.value))) return true;
      }
      return false;
    };
    if (dev.localIp && dev.token) {
      try {
        const res = await this.transport.sendCommand(dev.localIp, dev.token, 'set_properties', props, {
          timeoutMs: 2_500,
          retries: 1,
        });
        if (accepted(res)) return verify();
      } catch {
        // Bulut yedeğine düş.
      }
    }
    if (cloudAuth) {
      const resp = await callXiaomiCloudEncrypted(
        this.fetchFn,
        cloudAuth,
        dev.server || 'in',
        '/miotspec/prop/set',
        { params: props }
      );
      const list = resp?.result;
      if (accepted(list)) return verify();
    }
    return false;
  }

  private async executeAirPurifier(req: SmartHomeControlRequest): Promise<SmartHomeControlResult> {
    const config = await this.loadConfig();
    const name = req.deviceName?.trim().toLocaleLowerCase('tr-TR');
    const devices = (config.xiaomi?.devices ?? []).filter((d) => d.kind === 'air_purifier');
    const candidates = name ? devices.filter((d) => d.name.toLocaleLowerCase('tr-TR') === name) : devices;
    if (name && !candidates.length) return { ok: false, summary: 'Bu adda kayıtlı hava temizleyici bulunamadı.' };
    let dev: StoredXiaomiDevice | undefined = candidates[0];
    if (dev && this.transport.discoverLan) {
      const known = candidates.length === 1 && dev.localIp
        ? await this.transport.handshake(dev.localIp, 650).catch(() => null) : null;
      if (!known || String(known.deviceId) !== dev.did) {
        const lan = await this.transport.discoverLan(1100).catch(() => []);
        const matches = candidates.flatMap((d) => {
          const found = lan.find((l) => l.did === d.did);
          return found ? [{ ...d, localIp: found.ip }] : [];
        });
        // Eski kayıt aynı IP'yi taşıyabilir. Sadece cihaz kimliği ile eşleşen adresi kullan.
        if (matches.length === 1) dev = matches[0];
        else if (candidates.length > 1) dev = undefined;
        else dev = { ...dev, localIp: '' };
      }
    } else if (candidates.length > 1) dev = undefined;
    if (!dev && candidates.length > 1) {
      return { ok: false, summary: 'Birden fazla hava temizleyici var. Ayarlardan çalıştırmak istediğin cihazı seç.' };
    }
    if (!dev) {
      const ghFallback = await this.executeViaGoogleHome('air_purifier', req);
      if (ghFallback) return ghFallback;
      return {
        ok: false,
        summary: 'Xiaomi hava temizleyici henüz bağlı değil; ayarlardan Xiaomi QR veya Google Home ile bağlayabilirsin.',
      };
    }

    const spec = dev.model === 'xiaomi.airp.cpa4'
      ? buildDefaultAirPurifierSpec(dev.model, this.now())
      : dev.miotSpec ?? buildDefaultAirPurifierSpec(dev.model, this.now());
    const cloudAuth = config.xiaomi?.cloudAuth;

    if (req.action === 'turn_on' || req.action === 'start') {
      const onRef = spec.on ?? { siid: 2, piid: 2 };
      const ok = await this.xiaomiMiotSet(dev, cloudAuth, [
        { did: dev.did, siid: onRef.siid, piid: onRef.piid, value: true },
      ]);
      return ok
        ? { ok: true, summary: `${dev.name} açıldı.` }
        : { ok: false, summary: `${dev.name} açılamadı; elektrik ve Wi-Fi bağlantısını kontrol et.` };
    }

    if (req.action === 'turn_off' || req.action === 'stop') {
      const onRef = spec.on ?? { siid: 2, piid: 2 };
      const ok = await this.xiaomiMiotSet(dev, cloudAuth, [
        { did: dev.did, siid: onRef.siid, piid: onRef.piid, value: false },
      ]);
      return ok
        ? { ok: true, summary: `${dev.name} kapatıldı.` }
        : { ok: false, summary: `${dev.name} kapatılamadı.` };
    }

    if (req.action === 'set_mode') {
      const modeRef = spec.mode ?? { siid: 2, piid: 5 };
      const desired = (req.mode ?? 'auto').toLowerCase();
      let value = 0;
      let labelTr = 'otomatik';
      if (/sleep|gece|uyku|sessiz/.test(desired)) {
        value = modeRef.valueList?.find((v) => /sleep|silent|night/i.test(v.description))?.value ?? 1;
        labelTr = 'uyku';
      } else if (/fav|turbo|yuksek|guclu|max/.test(desired)) {
        value = modeRef.valueList?.find((v) => /fav|turbo|high|manual/i.test(v.description))?.value ?? 2;
        labelTr = 'yüksek';
      } else {
        value = modeRef.valueList?.find((v) => /auto/i.test(v.description))?.value ?? 0;
        labelTr = 'otomatik';
      }
      const ok = await this.xiaomiMiotSet(dev, cloudAuth, [
        { did: dev.did, siid: modeRef.siid, piid: modeRef.piid, value },
      ]);
      return ok
        ? { ok: true, summary: `${dev.name} ${labelTr} moda alındı.` }
        : { ok: false, summary: `${dev.name} modu değiştirilemedi.` };
    }

    if (req.action === 'set_fan') {
      if (dev.model === 'xiaomi.airp.cpa4') {
        const speed = { low: 2, medium: 7, high: 14 }[req.fanLevel ?? 'medium'];
        const confirmed = await this.xiaomiMiotSet(dev, cloudAuth, [
          { did: dev.did, siid: 2, piid: 4, value: 2 },
          { did: dev.did, siid: 9, piid: 11, value: speed },
        ]);
        return confirmed
          ? { ok: true, summary: `${dev.name} manuel modda, fan seviyesi ${speed}.` }
          : { ok: false, summary: 'Fan hızı değişikliği doğrulanamadı.' };
      }
      const fanRef = spec.fanLevel;
      if (!fanRef) return { ok: false, summary: 'Bu cihaz ayrı bir fan hızı bildirmiyor.' };
      const levelMap = { low: 1, medium: 2, high: 3 } as const;
      const labelMap = { low: 'düşük', medium: 'orta', high: 'yüksek' } as const;
      const lvl = req.fanLevel ?? 'medium';
      const ok = await this.xiaomiMiotSet(dev, cloudAuth, [
        { did: dev.did, siid: fanRef.siid, piid: fanRef.piid, value: levelMap[lvl] },
      ]);
      return ok
        ? { ok: true, summary: `${dev.name} fan hızı ${labelMap[lvl]} seviyeye alındı.` }
        : { ok: false, summary: `${dev.name} fan hızı ayarlanamadı.` };
    }

    if (req.action === 'set_fan_level') {
      const targetSpeed = req.fanSpeed;
      if (typeof targetSpeed !== 'number' || !Number.isFinite(targetSpeed)) {
        return { ok: false, summary: 'Fan seviyesi için 0 ile 14 arasında bir sayı söyle.' };
      }
      if (dev.model === 'xiaomi.airp.cpa4' || spec.favoriteLevel) {
        const clamped = Math.max(0, Math.min(14, Math.round(targetSpeed)));
        const favRef = spec.favoriteLevel ?? { siid: 9, piid: 11 };
        const modeRef = spec.mode ?? { siid: 2, piid: 4 };
        const manualVal = modeRef.valueList?.find((v) => /manual|fav/i.test(v.description))?.value ?? 2;
        const confirmed = await this.xiaomiMiotSet(dev, cloudAuth, [
          { did: dev.did, siid: modeRef.siid, piid: modeRef.piid, value: manualVal },
          { did: dev.did, siid: favRef.siid, piid: favRef.piid, value: clamped },
        ]);
        return confirmed
          ? { ok: true, summary: `${dev.name} manuel modda, fan seviyesi ${clamped}/14 olarak ayarlandı.` }
          : { ok: false, summary: 'Fan hızı değişikliği doğrulanamadı.' };
      }
      return { ok: false, summary: 'Bu cihazda kademeli manuel fan seviyesi desteklenmiyor.' };
    }

    if (req.action === 'set_child_lock') {
      const lockRef = spec.childLock;
      if (!lockRef) return { ok: false, summary: `${dev.name} çocuk kilidi özelliğini bildirmiyor.` };
      const enable = req.enabled !== false;
      const ok = await this.xiaomiMiotSet(dev, cloudAuth, [
        { did: dev.did, siid: lockRef.siid, piid: lockRef.piid, value: enable },
      ]);
      return ok
        ? { ok: true, summary: `${dev.name} çocuk kilidi ${enable ? 'açıldı' : 'kapatıldı'}.` }
        : { ok: false, summary: `${dev.name} çocuk kilidi değiştirilemedi.` };
    }

    if (req.action === 'set_sound') {
      const alarmRef = spec.alarm;
      if (!alarmRef) return { ok: false, summary: `${dev.name} ses/bip kontrolünü bildirmiyor.` };
      const enable = req.enabled !== false;
      const ok = await this.xiaomiMiotSet(dev, cloudAuth, [
        { did: dev.did, siid: alarmRef.siid, piid: alarmRef.piid, value: enable },
      ]);
      return ok
        ? { ok: true, summary: `${dev.name} uyarı sesi ${enable ? 'açıldı' : 'kapatıldı'}.` }
        : { ok: false, summary: `${dev.name} uyarı sesi değiştirilemedi.` };
    }

    if (req.action === 'set_display' || req.action === 'set_light') {
      const scrRef = spec.screenBrightness;
      if (!scrRef) return { ok: false, summary: `${dev.name} ekran parlaklığı kontrolünü bildirmiyor.` };
      const level =
        req.displayLevel ??
        (req.lightLevel === 'low'
          ? 'dim'
          : req.lightLevel === 'high' || req.lightLevel === 'medium'
            ? 'bright'
            : req.enabled === false
              ? 'off'
              : 'bright');
      const val = level === 'off' ? 0 : level === 'dim' ? 1 : 2;
      const labelTr = level === 'off' ? 'kapatıldı' : level === 'dim' ? 'kısık seviyeye alındı' : 'parlak seviyeye alındı';
      const ok = await this.xiaomiMiotSet(dev, cloudAuth, [
        { did: dev.did, siid: scrRef.siid, piid: scrRef.piid, value: val },
      ]);
      return ok
        ? { ok: true, summary: `${dev.name} ekran ışığı ${labelTr}.` }
        : { ok: false, summary: `${dev.name} ekran ışığı değiştirilemedi.` };
    }

    if (req.action === 'reset_filter') {
      const resetRef = spec.resetFilterAction;
      if (!resetRef) return { ok: false, summary: `${dev.name} filtre sıfırlama komutunu desteklemiyor.` };
      const ok = await this.xiaomiMiotAction(dev, cloudAuth, resetRef);
      return ok
        ? { ok: true, summary: `${dev.name} filtre ömrü sayacı sıfırlandı.` }
        : { ok: false, summary: `${dev.name} filtre sayacı sıfırlanamadı.` };
    }

    // status / inspect / maintenance / history
    const isDetailed =
      req.action === 'inspect' || req.action === 'maintenance' || req.action === 'history';
    const refs = (
      isDetailed
        ? [
            spec.on,
            spec.fault,
            spec.mode,
            spec.fanLevel,
            spec.pm25,
            spec.temperature,
            spec.humidity,
            spec.filterLife,
            spec.filterUsedHours,
            spec.filterLeftDays,
            spec.alarm,
            spec.childLock,
            spec.screenBrightness,
            spec.motorRpm,
            spec.favoriteLevel,
          ]
        : [spec.on, spec.mode, spec.pm25, spec.temperature, spec.humidity, spec.filterLife]
    ).filter((r): r is MiotPropSpec => Boolean(r));
    const props = refs.map((r) => ({ did: dev.did, siid: r.siid, piid: r.piid }));
    const values = await this.xiaomiMiotGet(dev, cloudAuth, props);
    if (!values || !values.some((v) => v?.code === 0 && v.value !== undefined)) {
      return {
        ok: false,
        summary: `${dev.name} cihazına şu an ulaşılamıyor; prizde ve Wi-Fi'a bağlı olduğundan emin ol.`,
      };
    }

    const findVal = (ref?: MiotPropSpec) =>
      ref
        ? values.find((v) => v.siid === ref.siid && v.piid === ref.piid && v.code === 0)?.value
        : undefined;

    const isOn = findVal(spec.on);
    const faultCode = findVal(spec.fault);
    const mode = findVal(spec.mode);
    const pm25 = findVal(spec.pm25);
    const temp = findVal(spec.temperature);
    const hum = findVal(spec.humidity);
    const filter = findVal(spec.filterLife);
    const filterUsedH = findVal(spec.filterUsedHours);
    const filterLeftD = findVal(spec.filterLeftDays);
    const alarmOn = findVal(spec.alarm);
    const childLocked = findVal(spec.childLock);
    const screenBr = findVal(spec.screenBrightness);
    const rpm = findVal(spec.motorRpm);
    const favLvl = findVal(spec.favoriteLevel);

    const power = isOn === false || isOn === 0 ? 'kapalı' : isOn === true || isOn === 1 ? 'açık' : null;
    const modeLabel =
      typeof mode === 'number'
        ? (['otomatik', 'uyku', 'manuel'][mode] ??
          spec.mode?.valueList?.find((v) => v.value === mode)?.description)
        : undefined;

    if (isDetailed) {
      const lines: string[] = [`${dev.name} (${dev.model}) — Detaylı Durum:`];
      lines.push(`- Güç ve Mod: ${power ?? 'bilinmiyor'}${modeLabel ? `, ${modeLabel} mod` : ''}`);
      if (typeof pm25 === 'number') {
        lines.push(`- Hava kalitesi: ${describeAirQualityTr(pm25)} (PM2.5: ${Math.round(pm25)} µg/m³)`);
      }
      if (typeof temp === 'number' || typeof hum === 'number') {
        const envParts: string[] = [];
        if (typeof temp === 'number') envParts.push(`sıcaklık ${Math.round(temp)}°C`);
        if (typeof hum === 'number') envParts.push(`nem %${Math.round(hum)}`);
        lines.push(`- Ortam: ${envParts.join(', ')}`);
      }
      const filterParts: string[] = [];
      if (typeof filter === 'number') filterParts.push(`kalan ömür %${Math.round(filter)}`);
      if (typeof filterLeftD === 'number') filterParts.push(`yaklaşık ${Math.round(filterLeftD)} gün kaldı`);
      if (typeof filterUsedH === 'number') filterParts.push(`${Math.round(filterUsedH)} saat kullanıldı`);
      if (filterParts.length) lines.push(`- Filtre: ${filterParts.join(', ')}`);

      const mechParts: string[] = [];
      if (typeof rpm === 'number') mechParts.push(`motor hızı ${Math.round(rpm)} RPM`);
      if (typeof favLvl === 'number') mechParts.push(`manuel fan kademesi ${Math.round(favLvl)}/14`);
      if (typeof faultCode === 'number') {
        const faultTr =
          faultCode === 0
            ? 'arıza yok'
            : faultCode === 2
              ? 'motor sıkışması'
              : faultCode === 3
                ? 'sensör bağlantısı kopuk'
                : `arıza kodu ${faultCode}`;
        mechParts.push(`sağlık: ${faultTr}`);
      }
      if (mechParts.length) lines.push(`- Motor & Sağlık: ${mechParts.join(', ')}`);

      const ctrlParts: string[] = [];
      if (typeof childLocked === 'boolean') ctrlParts.push(`çocuk kilidi ${childLocked ? 'açık' : 'kapalı'}`);
      if (typeof alarmOn === 'boolean') ctrlParts.push(`bip sesi ${alarmOn ? 'açık' : 'kapalı'}`);
      if (typeof screenBr === 'number') {
        const brTr = screenBr === 0 ? 'kapalı' : screenBr === 1 ? 'kısık' : 'parlak';
        ctrlParts.push(`ekran ışığı ${brTr}`);
      }
      if (ctrlParts.length) lines.push(`- Kontroller: ${ctrlParts.join(', ')}`);

      lines.push(
        '- Kullanılabilir kontroller: aç/kapat, mod (otomatik/uyku/manuel), kesin fan seviyesi (0-14), çocuk kilidi aç/kapat, ekran ışığı (kapalı/kısık/parlak), bip sesi aç/kapat, filtre sayacı sıfırlama.'
      );
      return {
        ok: true,
        summary: lines.join('\n'),
        data: {
          power,
          mode: modeLabel,
          pm25,
          filterLife: filter,
          filterUsedHours: filterUsedH,
          filterLeftDays: filterLeftD,
          motorRpm: rpm,
          favoriteLevel: favLvl,
          childLock: childLocked,
          alarm: alarmOn,
          screenBrightness: screenBr,
        },
      };
    }

    const parts = [power ? `${dev.name} şu an ${power}` : `${dev.name} güç durumunu bildirmedi`];
    if (power === 'açık' && dev.model === 'xiaomi.airp.cpa4' && modeLabel) {
      parts.push(modeLabel + ' modda');
    }
    if (typeof pm25 === 'number') {
      parts.push(`hava kalitesi ${describeAirQualityTr(pm25)} (PM2.5: ${Math.round(pm25)})`);
    }
    if (typeof temp === 'number') parts.push(`sıcaklık ${Math.round(temp)} derece`);
    if (typeof hum === 'number') parts.push(`nem yüzde ${Math.round(hum)}`);
    if (typeof filter === 'number') parts.push(`filtre ömrü yüzde ${Math.round(filter)}`);

    return { ok: true, summary: `${parts.join(', ')}.` };
  }

  /* ------------------------------------------------------------------------ */
  /*  Smart Life / Tuya — Akıllı Kedi Tuvaleti & Mama Kabı                    */
  /* ------------------------------------------------------------------------ */

  private resolveTuyaCommandDp(
    dev: StoredSmartLifeDevice,
    names: RegExp,
    values: RegExp,
    value: boolean | number
  ): { code: string; value: boolean | number | string } {
    for (const fn of dev.functions ?? []) {
      if (!names.test(fn.code)) continue;
      const type = fn.type.toLowerCase();
      if (type === 'boolean' && typeof value === 'boolean') return { code: fn.code, value };
      if (!fn.values) continue;
      const spec = JSON.parse(fn.values) as { min?: number; max?: number; step?: number; range?: unknown[] };
      if (type === 'enum' && typeof value === 'boolean') {
        const option = spec.range?.find((entry) => typeof entry === 'string' && values.test(entry));
        if (typeof option === 'string') return { code: fn.code, value: option };
      }
      if (type === 'integer' && typeof value === 'number' &&
          value >= (spec.min ?? 1) && value <= (spec.max ?? 10) &&
          (value - (spec.min ?? 1)) % (spec.step ?? 1) === 0) return { code: fn.code, value };
    }
    throw new Error('Bu işlem için cihazın bildirdiği uyumlu bir komut yok.');
  }

  private async executeSmartLifeScenes(req: SmartHomeControlRequest): Promise<SmartHomeControlResult> {
    const config = await this.loadConfig();
    const sl = config.smartLife;
    if (!sl?.accessToken) {
      return { ok: false, summary: 'Smart Life hesabı henüz bağlı değil.' };
    }
    try {
      const homesRes = await this.tuyaRequest(sl, 'GET', '/v1.0/m/life/users/homes');
      const homes = Array.isArray(homesRes.result)
        ? (homesRes.result as Array<Record<string, unknown>>)
        : [];
      const allScenes: Array<{ homeId: string; sceneId: string; name: string; enabled?: boolean }> = [];
      let latestCfg = homesRes.updatedCfg;
      for (const h of homes) {
        const homeId = h.ownerId !== undefined ? String(h.ownerId) : '';
        if (!homeId) continue;
        const scRes = await this.tuyaRequest(latestCfg, 'GET', '/v1.0/m/scene/ha/home/scenes', {
          homeId,
        }).catch(() => null);
        if (!scRes) continue;
        latestCfg = scRes.updatedCfg;
        const list = Array.isArray(scRes.result)
          ? (scRes.result as Array<Record<string, unknown>>)
          : [];
        for (const item of list) {
          const sceneId = typeof item.scene_id === 'string' ? item.scene_id : '';
          const name = typeof item.name === 'string' ? item.name.trim() : '';
          if (sceneId && name) {
            allScenes.push({
              homeId,
              sceneId,
              name,
              ...(typeof item.enabled === 'boolean' ? { enabled: item.enabled } : {}),
            });
          }
        }
      }

      if (req.action === 'list_scenes') {
        if (allScenes.length === 0) {
          return { ok: true, summary: 'Smart Life hesabında kayıtlı dokun-çalıştır sahnesi bulunamadı.' };
        }
        return {
          ok: true,
          summary: `Smart Life sahneleri (${allScenes.length}): ${allScenes.map((s) => s.name).join(', ')}.`,
          data: { scenes: allScenes },
        };
      }

      const wanted = foldForMatch(req.sceneName ?? '');
      const matched =
        allScenes.find((s) => foldForMatch(s.name) === wanted) ??
        allScenes.find((s) => wanted && foldForMatch(s.name).includes(wanted));
      if (!matched) {
        return {
          ok: false,
          summary: allScenes.length
            ? `Bu adda Smart Life sahnesi bulunamadı. Mevcut sahneler: ${allScenes.map((s) => s.name).join(', ')}.`
            : 'Smart Life hesabında çalıştırılabilecek sahne yok.',
        };
      }
      await this.tuyaRequest(latestCfg, 'POST', '/v1.0/m/scene/ha/trigger', undefined, {
        homeId: matched.homeId,
        sceneId: matched.sceneId,
      });
      return { ok: true, summary: `Smart Life "${matched.name}" sahnesi çalıştırıldı.` };
    } catch (err) {
      return {
        ok: false,
        summary: `Smart Life sahne işlemi tamamlanamadı: ${err instanceof Error ? err.message : 'bağlantı hatası'}.`,
      };
    }
  }

  private async executeCatLitterBox(req: SmartHomeControlRequest): Promise<SmartHomeControlResult> {
    const config = await this.loadConfig();
    const sl = config.smartLife;
    const dev = sl?.devices.find((d) => d.kind === 'cat_litter_box');
    if (!sl || !dev) {
      const ghFallback = await this.executeViaGoogleHome('cat_litter_box', req);
      if (ghFallback) return ghFallback;
      return {
        ok: false,
        summary: 'Akıllı kedi tuvaleti henüz bağlı değil; ayarlardan Smart Life QR veya Google Home ile bağlayabilirsin.',
      };
    }

    const sendTuyaCmd = async (cmd: { code: string; value: boolean | number | string }) => {
      // Fabrika sıfırlaması asla sesli/otomasyon komutuyla gönderilmez.
      if (cmd.code.toLowerCase() === 'factory_reset') {
        throw new Error('Fabrika sıfırlama komutu güvenlik nedeniyle engellendi.');
      }
      await this.tuyaRequest(sl, 'POST', `/v1.1/m/thing/${encodeURIComponent(dev.id)}/commands`, undefined, {
        commands: [cmd],
      });
    };

    try {
      if (req.action === 'clean' || req.action === 'start') {
        const cmd = this.resolveTuyaCommandDp(
          dev,
          /^(manual_clean|start|clean|cleanup|clean_now|work_mode)$/i,
          /^(manual_clean|clean|start|clean_now)$/i,
          true
        );
        await sendTuyaCmd(cmd);
        return { ok: true, summary: `${dev.name} temizleme komutunu aldı.` };
      }

      if (req.action === 'empty') {
        const cmd = this.resolveTuyaCommandDp(
          dev,
          /^(empty|empty_litter|dump|clear_sand|work_mode)$/i,
          /^(empty|empty_litter|dump|clear_sand)$/i,
          true
        );
        await sendTuyaCmd(cmd);
        return { ok: true, summary: `${dev.name} için kum boşaltma komutunu gönderdim.` };
      }

      if (req.action === 'deodorize') {
        // Haustier CB001 gibi modellerde koku giderme/sterilizasyon `status: "uv"` üzerinden çalışır.
        let cmd: { code: string; value: boolean | number | string };
        try {
          cmd = this.resolveTuyaCommandDp(
            dev,
            /^(deodorize|odor_removal|deodor|uv|sterilize|work_mode|status)$/i,
            /^(deodorize|odor_removal|deodor|uv|sterilize)$/i,
            true
          );
        } catch {
          const statusFn = dev.functions?.find((f) => f.code.toLowerCase() === 'status');
          if (statusFn?.values && /"uv"/i.test(statusFn.values)) {
            cmd = { code: statusFn.code, value: 'uv' };
          } else {
            throw new Error('Bu kedi tuvaletinde koku giderme veya UV komutu tanımlı değil.');
          }
        }
        await sendTuyaCmd(cmd);
        return {
          ok: true,
          summary:
            cmd.value === 'uv'
              ? `${dev.name} için UV sterilizasyon ve koku giderme modunu başlattım.`
              : `${dev.name} için koku giderme komutunu gönderdim.`,
        };
      }

      if (req.action === 'turn_on' || req.action === 'turn_off') {
        const enable = req.action === 'turn_on';
        const cmd = this.resolveTuyaCommandDp(dev, /^(switch|power|switch_1)$/i, /^$/, enable);
        await sendTuyaCmd(cmd);
        return { ok: true, summary: `${dev.name} ${enable ? 'açıldı' : 'kapatıldı'}.` };
      }

      if (req.action === 'set_auto_clean') {
        const enable = req.enabled !== false;
        const cmd = this.resolveTuyaCommandDp(dev, /^(auto_clean|auto_cleanup)$/i, /^$/, enable);
        await sendTuyaCmd(cmd);
        return {
          ok: true,
          summary: `${dev.name} otomatik temizleme ${enable ? 'açıldı' : 'kapatıldı'}.`,
        };
      }

      if (req.action === 'set_light') {
        const enable = req.enabled !== false;
        const cmd = this.resolveTuyaCommandDp(dev, /^(light|led|night_light|switch_led)$/i, /^$/, enable);
        await sendTuyaCmd(cmd);
        return { ok: true, summary: `${dev.name} ışığı ${enable ? 'açıldı' : 'kapatıldı'}.` };
      }

      if (req.action === 'set_delay') {
        const totalSec =
          typeof req.delaySeconds === 'number'
            ? Math.round(req.delaySeconds)
            : typeof req.delayMinutes === 'number'
              ? Math.round(req.delayMinutes * 60)
              : NaN;
        if (!Number.isFinite(totalSec) || totalSec < 0 || totalSec > 600) {
          return {
            ok: false,
            summary: 'Temizleme gecikmesi 0 ile 600 saniye (10 dakika) arasında olmalıdır.',
          };
        }
        const cmd = this.resolveTuyaCommandDp(
          dev,
          /^(delay_clean_time|clean_delay|delay_time)$/i,
          /^$/,
          totalSec
        );
        await sendTuyaCmd(cmd);
        return {
          ok: true,
          summary: `${dev.name} otomatik temizleme gecikmesi ${formatDurationSecTr(totalSec)} olarak ayarlandı.`,
        };
      }

      if (req.action === 'set_mode') {
        const desired = foldForMatch(req.mode ?? 'standby');
        let valueRe = /^(standby|normal|idle)$/i;
        let labelTr = 'bekleme';
        if (/uyku|gece|sleep/.test(desired)) {
          valueRe = /^sleep$/i;
          labelTr = 'uyku';
        } else if (/uv|steril|koku|deodor/.test(desired)) {
          valueRe = /^(uv|sterilize|deodorize)$/i;
          labelTr = 'UV sterilizasyon';
        }
        const cmd = this.resolveTuyaCommandDp(dev, /^(status|work_mode|mode)$/i, valueRe, true);
        await sendTuyaCmd(cmd);
        return { ok: true, summary: `${dev.name} ${labelTr} moduna alındı.` };
      }

      // status / inspect / history / maintenance
      const detailRes = await this.tuyaRequest(sl, 'GET', '/v1.0/m/life/ha/devices/detail', {
        devIds: dev.id,
      });
      const list = Array.isArray(detailRes.result)
        ? (detailRes.result as Array<Record<string, unknown>>)
        : [];
      const item = list.find((entry) => String(entry.id) === dev.id);
      if (typeof item?.online !== 'boolean') return { ok: false, summary: 'Kedi tuvaletinin durumu alınamadı.' };
      const online = item.online;
      const statusArr = Array.isArray(item?.status)
        ? (item.status as Array<{ code?: string; value?: unknown }>)
        : [];
      const map = new Map<string, unknown>();
      for (const s of statusArr) {
        if (s.code) map.set(s.code.toLowerCase(), s.value);
      }

      const times = map.get('excretion_times_day') ?? map.get('toilet_times') ?? map.get('clean_times');
      const durationSec = map.get('excretion_time_day');
      const weight = map.get('cat_weight');
      const faultRaw = map.get('fault');
      const faultDecoded = decodeTuyaFaultBitmap(faultRaw, dev.statusSpecs);
      const binFull =
        map.get('trash_full') ??
        map.get('bin_full') ??
        map.get('full_status') ??
        (faultDecoded.labels.some((l) => l.includes('atık haznesi dolu')) ? true : undefined);
      const modeVal = map.get('status');
      const switchOn = map.get('switch');
      const autoClean = map.get('auto_clean');
      const delaySec = map.get('delay_clean_time');
      const lightOn = map.get('light');

      const historyState = await this.historyStore
        .recordCatLitterUpdate({
          deviceId: dev.id,
          deviceName: dev.name,
          source: 'query',
          online,
          ...(typeof modeVal === 'string' ? { status: modeVal } : {}),
          ...(typeof switchOn === 'boolean' ? { switchOn } : {}),
          ...(typeof autoClean === 'boolean' ? { autoClean } : {}),
          ...(typeof delaySec === 'number' ? { delayCleanTimeSec: delaySec } : {}),
          ...(typeof lightOn === 'boolean' ? { light: lightOn } : {}),
          ...(typeof weight === 'number' ? { weightGrams: weight } : {}),
          ...(typeof times === 'number' ? { dailyCount: times } : {}),
          ...(typeof durationSec === 'number' ? { dailyDurationSec: durationSec } : {}),
          faultMask: faultDecoded.mask,
          faultLabels: faultDecoded.labels,
        })
        .catch(() => null);

      const isDetailed =
        req.action === 'inspect' || req.action === 'history' || req.action === 'maintenance';
      if (isDetailed) {
        const lines: string[] = [`${dev.name} (Akıllı Kedi Tuvaleti) — Detaylı Durum & Geçmiş:`];
        lines.push(
          `- Bağlantı ve Mod: ${online ? 'Çevrimiçi' : 'Çevrimdışı'}${modeVal ? `, ${translateLitterStatusTr(modeVal)}` : ''}`
        );
        const todayParts: string[] = [];
        if (typeof times === 'number') todayParts.push(`bugün ${times} kez kullanıldı`);
        if (typeof durationSec === 'number' && durationSec > 0) {
          todayParts.push(`bugün tuvalette geçirilen süre ${formatDurationSecTr(durationSec)}`);
        }
        if (todayParts.length) lines.push(`- Günlük kullanım: ${todayParts.join(', ')}`);

        if (typeof weight === 'number' && weight > 0) {
          lines.push(`- Anlık kedi ağırlığı: ${formatCatWeightKg(weight)} kg (${Math.round(weight)} g)`);
        } else if (historyState?.lastKnownWeightGrams && historyState.lastKnownWeightAt) {
          lines.push(
            `- Son ölçülen kedi ağırlığı: ${formatCatWeightKg(historyState.lastKnownWeightGrams)} kg (${Math.round(historyState.lastKnownWeightGrams)} g, kayıt: ${formatTurkishDateTime(historyState.lastKnownWeightAt, this.now())}). Anlık sensör şu an 0 g (kedi içeride değil).`
          );
        } else {
          const mqNote = this.tuyaMq?.isConnected()
            ? 'Canlı takip açık; kedi bir sonraki girişinde kilosu otomatik kaydedilecek.'
            : 'Cihaz kedi çıktıktan sonra ağırlığı 0’a sıfırlıyor ve henüz yeni bir tartım yakalanmadı; canlı akış kedi bir sonraki girişinde kiloyu otomatik kaydedecek.';
          lines.push(`- Kedi ağırlığı: şu an 0 g (kedi içeride değil). ${mqNote}`);
        }

        lines.push(
          faultDecoded.labels.length > 0
            ? `- Uyarılar / Arızalar: ${faultDecoded.labels.join(', ')}`
            : binFull === true
              ? '- Uyarılar / Arızalar: atık haznesi dolu'
              : '- Uyarılar / Arızalar: sorun yok (hazne, motor, ağırlık sensörü ve çekmece normal)'
        );

        const settingsParts: string[] = [];
        if (typeof autoClean === 'boolean') settingsParts.push(`otomatik temizleme ${autoClean ? 'açık' : 'kapalı'}`);
        if (typeof delaySec === 'number') settingsParts.push(`temizleme gecikmesi ${formatDurationSecTr(delaySec)}`);
        if (typeof lightOn === 'boolean') settingsParts.push(`ışık ${lightOn ? 'açık' : 'kapalı'}`);
        if (typeof switchOn === 'boolean') settingsParts.push(`güç anahtarı ${switchOn ? 'açık' : 'kapalı'}`);
        if (settingsParts.length) lines.push(`- Ayarlar: ${settingsParts.join(', ')}`);

        const recentVisits = (historyState?.visits ?? []).slice(-10).reverse();
        if (recentVisits.length > 0) {
          const visitLines = recentVisits.map((v) => {
            const vp: string[] = [formatTurkishDateTime(v.timestamp, this.now())];
            if (v.weightGrams) vp.push(`${formatCatWeightKg(v.weightGrams)} kg`);
            if (v.durationSec) vp.push(`${formatDurationSecTr(v.durationSec)} kaldı`);
            if (v.dailyCount) vp.push(`gün içi #${v.dailyCount}`);
            return vp.join(' · ');
          });
          lines.push(`- Kayıtlı son ziyaretler:\n  ${visitLines.join('\n  ')}`);
        }

        lines.push(
          '- Kullanılabilir kontroller: temizle, UV sterilizasyon/koku giderme, uyku/bekleme modu, otomatik temizleme aç/kapat, temizleme gecikmesi (0-600 sn), ışık aç/kapat, aç/kapat.'
        );
        return {
          ok: true,
          summary: lines.join('\n'),
          data: {
            online,
            status: modeVal,
            dailyCount: times,
            dailyDurationSec: durationSec,
            liveWeightGrams: weight,
            lastKnownWeightGrams: historyState?.lastKnownWeightGrams ?? null,
            lastKnownWeightAt: historyState?.lastKnownWeightAt ?? null,
            faults: faultDecoded.labels,
            liveTrackingConnected: this.tuyaMq?.isConnected() ?? false,
          },
        };
      }

      const parts: string[] = [`${dev.name} ${online ? 'çevrimiçi' : 'şu an çevrimdışı'}`];
      if (modeVal && String(modeVal).toLowerCase() !== 'standby') {
        parts.push(translateLitterStatusTr(modeVal));
      }
      if (typeof times === 'number') {
        parts.push(
          typeof durationSec === 'number' && durationSec > 0
            ? `bugün ${times} kez kullanıldı (${formatDurationSecTr(durationSec)})`
            : `bugün ${times} kez kullanıldı`
        );
      }
      if (faultDecoded.labels.length > 0) {
        parts.push(`uyarı: ${faultDecoded.labels.join(', ')}`);
      } else if (binFull === true) {
        parts.push('atık haznesi dolu görünüyor');
      } else if (binFull === false) {
        parts.push('atık haznesi uygun');
      }
      if (typeof weight === 'number' && weight > 0) {
        parts.push(`son ölçülen kedi ağırlığı ${formatCatWeightKg(weight)} kilo`);
      } else if (historyState?.lastKnownWeightGrams && historyState.lastKnownWeightAt) {
        parts.push(
          `son ölçülen kedi ağırlığı ${formatCatWeightKg(historyState.lastKnownWeightGrams)} kilo (${formatTurkishDateTime(historyState.lastKnownWeightAt, this.now())})`
        );
      }

      return { ok: true, summary: `${parts.join(', ')}.` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'bağlantı hatası';
      const isAuthErr = /token is expired|sign invalid|1010|2406/i.test(msg);
      const baseErr = isAuthErr
        ? `${dev.name} için Smart Life oturumu yenilenmeli (Ayarlar → Akıllı Ev → Smart Life bölümünden QR kodu yeniden okutup bağla).`
        : `${dev.name} ile iletişim kurulamadı: ${msg}.`;
      if (
        req.action === 'inspect' ||
        req.action === 'history' ||
        req.action === 'maintenance' ||
        req.action === 'status'
      ) {
        const saved = await this.historyStore.load().catch(() => undefined);
        const catHist =
          saved?.catLitter && (!saved.catLitter.deviceId || saved.catLitter.deviceId === dev.id)
            ? saved.catLitter
            : undefined;
        if (catHist && (catHist.lastKnownWeightGrams || catHist.visits.length > 0)) {
          const lines: string[] = [baseErr, 'Yerel Sovra kaydındaki son veriler:'];
          if (catHist.lastKnownWeightGrams && catHist.lastKnownWeightAt) {
            lines.push(
              `- Son ölçülen kedi ağırlığı: ${formatCatWeightKg(catHist.lastKnownWeightGrams)} kg (${formatTurkishDateTime(catHist.lastKnownWeightAt, this.now())})`
            );
          }
          if (catHist.visits.length > 0) {
            const recent = [...catHist.visits].slice(-6).reverse();
            lines.push(
              `- Kayıtlı ziyaretler (son ${recent.length}):\n` +
                recent
                  .map((v) => {
                    const wt =
                      typeof v.weightGrams === 'number' && v.weightGrams > 0
                        ? `, ağırlık ${formatCatWeightKg(v.weightGrams)} kg`
                        : '';
                    const dur =
                      typeof v.durationSec === 'number' && v.durationSec > 0
                        ? `, süre ${formatDurationSecTr(v.durationSec)}`
                        : '';
                    return `  ${formatTurkishDateTime(v.timestamp, this.now())}${wt}${dur}`;
                  })
                  .join('\n')
            );
          }
          return {
            ok: true,
            summary: lines.join('\n'),
            data: { offlineFallback: true, history: catHist },
          };
        }
      }
      return {
        ok: false,
        summary: baseErr,
      };
    }
  }

  // Onay, tam olarak seçilen cihaza ve porsiyona aittir. Cihaz değişirse yeni onay gerekir.
  async prepareFeeding(portions: number, deviceName?: string): Promise<
    { ok: true; deviceId: string; summary: string } | { ok: false; summary: string }
  > {
    if (!Number.isInteger(portions) || portions < 1 || portions > 10) {
      return { ok: false, summary: 'Porsiyon sayısı geçersiz. Mama verilmedi.' };
    }
    if (this.feeding || (this.lastFeedAttempt !== undefined && this.now() - this.lastFeedAttempt < 60000)) {
      return { ok: false, summary: 'Son bir dakika içinde besleme istendi. Yeni komut göndermedim.' };
    }
    const config = await this.loadConfig();
    const feeder = config.icsee;
    const name = deviceName?.trim().toLocaleLowerCase('tr-TR');
    const matches = (n: string) => !name || name === n.toLocaleLowerCase('tr-TR');
    const devices = (config.smartLife?.devices ?? []).filter(d => d.kind === 'pet_feeder' && matches(d.name));
    const icsee = feeder?.enabled && feeder.shortcutId && matches(feeder.name) ? feeder : undefined;
    if (devices.length + Number(Boolean(icsee)) > 1) {
      return { ok: false, summary: 'Birden fazla mama kabı var. Cihazın adını söyle.' };
    }
    if (icsee?.shortcutId) {
      if (portions !== 1) return { ok: false, summary: 'iCSee Home’da yalnızca tek porsiyon bağlı. Mama verilmedi.' };
      if (!(await this.icseeAvailable(icsee))) return { ok: false, summary: 'iCSee kestirmesi değişmiş. Yeniden bağla.' };
      return { ok: true, deviceId: icsee.shortcutId, summary: icsee.name + ' için bir porsiyon mama vereyim mi?' };
    }
    const dev = devices[0];
    if (!dev) return { ok: false, summary: 'Eşleşen mama kabı bulunamadı.' };
    return { ok: true, deviceId: dev.id, summary: dev.name + ' için ' + portions + ' porsiyon mama vereyim mi?' };
  }

  async confirmFeeding(deviceId: string, portions: number): Promise<SmartHomeControlResult> {
    if (this.feeding || (this.lastFeedAttempt !== undefined && this.now() - this.lastFeedAttempt < 60000)) {
      return { ok: false, summary: 'Az önce besleme istendi. İkinci kez mama göndermedim.' };
    }
    this.feeding = true;
    try {
      return await this.executePetFeeder({ target: 'pet_feeder', action: 'feed', portions }, deviceId);
    } finally {
      this.feeding = false;
    }
  }

  private async executePetFeeder(req: SmartHomeControlRequest, approvedId?: string): Promise<SmartHomeControlResult> {
    if (req.action === 'feed' && !approvedId) {
      return { ok: false, summary: 'Mama vermek için önce Hey Sovra üzerinden sesli onay ver.' };
    }
    const config = await this.loadConfig();
    const portions = req.portions ?? 1;
    if (!Number.isInteger(portions) || portions < 1 || portions > 10) {
      return { ok: false, summary: 'Porsiyon sayısı geçersiz. Mama komutu gönderilmedi.' };
    }

    const icsee = config.icsee;
    if (icsee?.enabled && icsee.shortcutId && (!approvedId || approvedId === icsee.shortcutId)) {
      if (portions !== 1 || !(await this.icseeAvailable(icsee))) {
        return { ok: false, summary: 'iCSee tek porsiyon kestirmesi doğrulanamadı. İşlem yapılmadı.' };
      }
      if (req.action === 'status') {
        return { ok: true, summary: icsee.name + ' için tek porsiyon komutu Mac’te hazır. Mama seviyesi ve cihazın çevrimiçi durumu okunamıyor.' };
      }
      if (req.action === 'inspect' || req.action === 'history' || req.action === 'maintenance') {
        const saved = await this.historyStore.load().catch(() => undefined);
        const feedEvents = (saved?.events ?? [])
          .filter((ev) => ev.deviceKind === 'pet_feeder' && ev.eventType === 'feed')
          .slice(-6)
          .reverse();
        const lines: string[] = [
          `${icsee.name} (iCSee Mama Kabı) — Detaylı Durum:`,
          '- Bağlantı: Tek porsiyon komutu Mac kestirmesi üzerinden hazır (cihazın mama seviyesi ve canlı çevrimiçi durumu iCSee üzerinden okunamıyor).',
          feedEvents.length > 0
            ? `- Son Sovra besleme kayıtları (${feedEvents.length}):\n` +
              feedEvents
                .map((ev) => `  ${formatTurkishDateTime(ev.timestamp, this.now())}: ${ev.summary}`)
                .join('\n')
            : '- Son Sovra besleme kaydı: henüz kayıt yok.',
          '- Kullanılabilir kontroller: sesli onayla 1 porsiyon mama verme.',
        ];
        return { ok: true, summary: lines.join('\n'), data: { feedHistoryCount: feedEvents.length } };
      }
      if (req.action !== 'feed') return { ok: false, summary: 'Bu mama kabı komutu desteklenmiyor.' };
      this.lastFeedAttempt = this.now();
      try {
        await this.icseePort.run(icsee.shortcutId);
        await this.historyStore
          .recordDeviceEvent({
            deviceKind: 'pet_feeder',
            deviceName: icsee.name,
            eventType: 'feed',
            summary: '1 porsiyon mama verildi',
            data: { portions: 1 },
          })
          .catch(() => undefined);
        return { ok: true, summary: icsee.name + ' için tek porsiyon kestirmesini çalıştırdım. Mama çıkışını doğrulayamıyorum.' };
      } catch {
        return { ok: false, summary: 'iCSee komutunun sonucunu doğrulayamadım. Tekrar göndermeden önce kabı kontrol et.' };
      }
    }
    const sl = config.smartLife;
    const tuyaFeeder = sl?.devices.find((d) => d.kind === 'pet_feeder' && (!approvedId || approvedId === d.id));
    if (sl && tuyaFeeder) {
      if (
        req.action === 'status' ||
        req.action === 'inspect' ||
        req.action === 'history' ||
        req.action === 'maintenance'
      ) {
        const detailRes = await this.tuyaRequest(sl, 'GET', '/v1.0/m/life/ha/devices/detail', {
          devIds: tuyaFeeder.id,
        });
        const list = Array.isArray(detailRes.result)
          ? (detailRes.result as Array<Record<string, unknown>>)
          : [];
        const online = list.find((entry) => String(entry.id) === tuyaFeeder.id)?.online;
        if (typeof online !== 'boolean') return { ok: false, summary: 'Mama kabının durumu alınamadı.' };
        if (req.action === 'status') {
          return {
            ok: true,
            summary: `${tuyaFeeder.name} şu an ${online ? 'çevrimiçi ve hazır' : 'çevrimdışı'}.`,
          };
        }
        const saved = await this.historyStore.load().catch(() => undefined);
        const feedEvents = (saved?.events ?? [])
          .filter((ev) => ev.deviceKind === 'pet_feeder' && ev.eventType === 'feed')
          .slice(-6)
          .reverse();
        const lines: string[] = [
          `${tuyaFeeder.name} — Detaylı Durum:`,
          `- Bağlantı: ${online ? 'Çevrimiçi ve hazır' : 'Çevrimdışı'}`,
          feedEvents.length > 0
            ? `- Son Sovra besleme kayıtları (${feedEvents.length}):\n` +
              feedEvents
                .map((ev) => `  ${formatTurkishDateTime(ev.timestamp, this.now())}: ${ev.summary}`)
                .join('\n')
            : '- Son Sovra besleme kaydı: henüz kayıt yok.',
          '- Kullanılabilir kontroller: sesli onayla 1-10 porsiyon mama verme.',
        ];
        return { ok: true, summary: lines.join('\n'), data: { online, feedHistoryCount: feedEvents.length } };
      }
      if (req.action !== 'feed') return { ok: false, summary: 'Bu mama kabı komutu desteklenmiyor.' };
      try {
        const cmd = this.resolveTuyaCommandDp(tuyaFeeder, /^(manual_feed|feed_num|feed)$/i, /^$/, portions);
        this.lastFeedAttempt = this.now();
        const result = await this.tuyaRequest(sl, 'POST',
          `/v1.1/m/thing/${encodeURIComponent(tuyaFeeder.id)}/commands`, undefined, { commands: [cmd] });
        if (result.result === false) return { ok: false, summary: 'Mama kabı komutu kabul etmedi.' };
        await this.historyStore
          .recordDeviceEvent({
            deviceKind: 'pet_feeder',
            deviceName: tuyaFeeder.name,
            eventType: 'feed',
            summary: `${portions} porsiyon mama verildi`,
            data: { portions },
          })
          .catch(() => undefined);
        return { ok: true, summary: `${tuyaFeeder.name} için ${portions} porsiyon komutunu gönderdim.` };
      } catch {
        return { ok: false, summary: 'Besleme komutunu doğrulayamadım. Tekrar göndermeden önce cihazı kontrol et.' };
      }
    }

    if (req.action === 'status') {
      const google = await this.executeViaGoogleHome('pet_feeder', req);
      if (google) return google;
    }
    return { ok: false, summary: 'Mama kabında doğrudan bağlantı yok. Hiçbir işlem yapılmadı.' };
  }

  /* ------------------------------------------------------------------------ */
  /*  Samsung SmartThings — Buzdolabı                                         */
  /* ------------------------------------------------------------------------ */

  private async executeRefrigerator(req: SmartHomeControlRequest): Promise<SmartHomeControlResult> {
    const config = await this.loadConfig();
    const stRaw = config.smartThings;
    const devices = (stRaw?.devices ?? []).filter((d) => d.kind === 'refrigerator');
    const name = req.deviceName?.trim().toLocaleLowerCase('tr-TR');
    const candidates = name ? devices.filter((d) =>
      (d.label || d.name).toLocaleLowerCase('tr-TR') === name) : devices;
    if (devices.length && candidates.length !== 1) {
      return { ok: false, summary: 'Hangi buzdolabı olduğunu belirleyemedim. SmartThings’teki cihaz adını söyle.' };
    }
    const dev = candidates[0];
    if (!stRaw || !dev) {
      const ghFallback = await this.executeViaGoogleHome('refrigerator', req);
      if (ghFallback) return ghFallback;
      return { ok: false, summary: 'Buzdolabı henüz bağlı değil. Ayarlardan SmartThings hesabını bağlayabilirsin.' };
    }

    try {
      if (stRaw.authMode === 'cli') {
        return await controlRefrigerator(
          req,
          () => this.smartThingsPort.read(dev.deviceId),
          (cmd) => this.smartThingsPort.send(dev.deviceId, cmd),
          {
            ...(this.smartThingsPort.history
              ? { readHistory: (limit?: number) => this.smartThingsPort.history!(dev.deviceId, limit) }
              : {}),
            nowMs: this.now(),
          }
        );
      }
      const st = await this.ensureSmartThingsToken(stRaw);
      if (!st.accessToken) return {ok:false,summary:'SmartThings hesabına yeniden giriş yap.'};
      const url = `${SMARTTHINGS_API_BASE}/devices/${encodeURIComponent(dev.deviceId)}`;
      const headers = {
        Authorization: `Bearer ${st.accessToken}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      };
      return await controlRefrigerator(req, async () => {
        const [health, status] = await Promise.all([
          fetchWithTimeout(this.fetchFn, url + '/health', { headers }),
          fetchWithTimeout(this.fetchFn, url + '/status', { headers }),
        ]);
        if ([health.status,status.status].some((code)=>code===401||code===403)) {
          throw new Error('SmartThings hesabına yeniden giriş yap.');
        }
        if (!health.ok || !status.ok) throw new Error('SmartThings cihaz durumunu bildirmedi.');
        const body = await status.json() as Pick<RefrigeratorSnapshot,'components'>;
        return { health:await health.json() as RefrigeratorSnapshot['health'], components:body.components??{} };
      }, async (cmd) => {
        const res = await fetchWithTimeout(this.fetchFn,url+'/commands',{
          method:'POST',headers,body:JSON.stringify({commands:[cmd]}),
        });
        if(!res.ok) throw new Error('SmartThings isteği reddetti.');
        const result=await res.json() as {results?:{status?:string}[]};
        if (!result.results?.length || !result.results.every((r) => r.status === 'ACCEPTED' || r.status === 'COMPLETED')) {
          throw new Error('SmartThings komutu kabul etmedi.');
        }
      }, {
        readHistory: async (limit = 25) => {
          const histRes = await fetchWithTimeout(
            this.fetchFn,
            `${SMARTTHINGS_API_BASE}/history/devices?deviceId=${encodeURIComponent(dev.deviceId)}&limit=${Math.max(1, Math.min(100, limit))}`,
            { headers }
          );
          if (!histRes.ok) return [];
          const json = (await histRes.json()) as { items?: SmartThingsHistoryEvent[] };
          return Array.isArray(json.items) ? json.items : [];
        },
        nowMs: this.now(),
      });
    } catch {
      return { ok:false,summary:'Samsung buzdolabına ulaşılamadı. SmartThings bağlantısını kontrol et.' };
    }
  }

  /* ------------------------------------------------------------------------ */
  /*  Haier hOn (Çamaşır / Kurutma) & Beko HomeWhiz (Bulaşık)                 */
  /* ------------------------------------------------------------------------ */

  private async executeHaierOrBekoAppliance(
    kind: 'washer' | 'dryer' | 'dishwasher',
    req: SmartHomeControlRequest
  ): Promise<SmartHomeControlResult> {
    const config = await this.loadConfig();

    const haierDev = config.haierHon?.devices.find((d) => d.kind === kind);
    if (config.haierHon && haierDev) {
      return this.executeHaierAppliance(config.haierHon, haierDev, req);
    }

    const bekoDev = config.bekoHomeWhiz?.devices.find((d) => d.kind === kind);
    if (config.bekoHomeWhiz && bekoDev) {
      return this.executeBekoAppliance(config.bekoHomeWhiz, bekoDev, req);
    }

    const ghFallback = await this.executeViaGoogleHome(kind, req);
    if (ghFallback) return ghFallback;

    const labelMap = {
      washer: 'Haier çamaşır makinesi',
      dryer: 'Haier kurutma makinesi',
      dishwasher: 'Beko bulaşık makinesi',
    } as const;
    const providerHint = kind === 'dishwasher' ? 'Beko HomeWhiz' : 'Haier hOn';
    return {
      ok: false,
      summary: `${labelMap[kind]} henüz bağlı değil; ayarlardan Google Home veya ${providerHint} hesabını bağlayabilirsin.`,
    };
  }

  private async fetchHaierPrograms(
    headers: Record<string, string>,
    dev: StoredHaierDevice
  ): Promise<Readonly<Record<string, HaierProgramDefinition>>> {
    const cached = this.haierProgramsCache.get(dev.macAddress);
    if (cached && this.now() - cached.fetchedAt < 6 * 3_600_000) {
      return cached.programs;
    }

    let eepromId = dev.eepromId;
    let fwVersion = dev.fwVersion;
    let code = dev.code;
    let series = dev.series;
    let modelId = dev.applianceModelId;

    if (!eepromId || !fwVersion) {
      const appRes = await fetchWithTimeout(this.fetchFn, `${HAIER_HON_API_URL}/commands/v1/appliance`, {
        method: 'GET',
        headers,
      }).catch(() => null);
      if (appRes?.ok) {
        const appJson = (await appRes.json()) as {
          payload?: { appliances?: Array<Record<string, unknown>> };
        };
        const found = appJson.payload?.appliances?.find(
          (a) => String(a.macAddress ?? '').toLowerCase() === dev.macAddress.toLowerCase()
        );
        if (found) {
          if (found.eepromId !== undefined) eepromId = String(found.eepromId);
          if (typeof found.fwVersion === 'string') fwVersion = found.fwVersion;
          if (typeof found.code === 'string' && !code) code = found.code;
          if (typeof found.series === 'string' && !series) series = found.series;
          if (found.applianceModelId !== undefined && !modelId) modelId = String(found.applianceModelId);
        }
      }
    }

    const qs = new URLSearchParams({
      applianceType: dev.applianceType,
      macAddress: dev.macAddress,
      os: 'android',
      appVersion: HAIER_HON_APP_VERSION,
      ...(code ? { code } : {}),
      ...(modelId ? { applianceModelId: modelId } : {}),
      ...(eepromId ? { firmwareId: eepromId } : {}),
      ...(fwVersion ? { fwVersion } : {}),
      ...(series ? { series } : {}),
    });
    const retRes = await fetchWithTimeout(
      this.fetchFn,
      `${HAIER_HON_API_URL}/commands/v1/retrieve?${qs.toString()}`,
      { method: 'GET', headers }
    ).catch(() => null);
    if (!retRes?.ok) return {};

    const retJson = (await retRes.json()) as {
      payload?: { startProgram?: Record<string, unknown> };
    };
    const sp = retJson.payload?.startProgram;
    if (!sp || typeof sp !== 'object') return {};

    const rawPrograms =
      sp.programs && typeof sp.programs === 'object'
        ? (sp.programs as Record<string, unknown>)
        : sp;

    const parsed: Record<string, HaierProgramDefinition> = {};
    for (const [key, val] of Object.entries(rawPrograms)) {
      if (!val || typeof val !== 'object') continue;
      const obj = val as {
        description?: unknown;
        parameters?: Record<string, unknown>;
        ancillaryParameters?: Record<string, unknown>;
      };
      if (!obj.parameters || typeof obj.parameters !== 'object') continue;
      if (!key.startsWith('PROGRAMS.') && !key.startsWith('HQD_') && !('prCode' in obj.parameters)) {
        continue;
      }
      const params: Record<string, HaierProgramParamSpec> = {};
      for (const [pk, pv] of Object.entries(obj.parameters)) {
        if (!pv || typeof pv !== 'object') continue;
        const pObj = pv as Record<string, unknown>;
        params[pk] = {
          ...(typeof pObj.typology === 'string' ? { typology: pObj.typology } : {}),
          ...(pObj.fixedValue !== undefined ? { fixedValue: pObj.fixedValue as string | number } : {}),
          ...(pObj.defaultValue !== undefined ? { defaultValue: pObj.defaultValue as string | number } : {}),
          ...(Array.isArray(pObj.enumValues)
            ? { enumValues: pObj.enumValues.map((e) => String(e)) }
            : {}),
          ...(pObj.minimumValue !== undefined ? { minimumValue: pObj.minimumValue as string | number } : {}),
          ...(pObj.maximumValue !== undefined ? { maximumValue: pObj.maximumValue as string | number } : {}),
        };
      }
      parsed[key] = {
        key,
        labelTr: translateHaierProgramTr(key),
        ...(typeof obj.description === 'string' ? { description: obj.description } : {}),
        parameters: params,
        ...(obj.ancillaryParameters ? { ancillaryParameters: obj.ancillaryParameters } : {}),
      };
    }

    if (Object.keys(parsed).length > 0) {
      this.haierProgramsCache.set(dev.macAddress, { fetchedAt: this.now(), programs: parsed });
    }
    return parsed;
  }

  private async executeHaierAppliance(
    cfgRaw: StoredHaierHonConfig,
    dev: StoredHaierDevice,
    req: SmartHomeControlRequest
  ): Promise<SmartHomeControlResult> {
    const label =
      dev.kind === 'washer' ? 'Çamaşır makinesi' :
      dev.kind === 'dryer' ? 'Kurutma makinesi' :
      dev.kind === 'dishwasher' ? 'Bulaşık makinesi' : dev.name;
    try {
      const cfg = await this.ensureHaierTokens(cfgRaw);
      const headers = {
        'x-api-key': HAIER_HON_API_KEY,
        'id-token': cfg.idToken ?? '',
        'cognito-token': cfg.cognitoToken ?? '',
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };

      if (req.action === 'list_programs') {
        const programs = await this.fetchHaierPrograms(headers, dev);
        const list = Object.values(programs);
        if (list.length === 0) {
          return { ok: false, summary: `${label} için program listesi alınamadı.` };
        }
        const uniqueLabels = [...new Set(list.map((p) => p.labelTr))];
        return {
          ok: true,
          summary: `${label} (${dev.name}) desteklenen programlar (${uniqueLabels.length}): ${uniqueLabels.join(', ')}.`,
          data: { programCount: list.length, programs: uniqueLabels },
        };
      }

      const isDetailed =
        req.action === 'inspect' || req.action === 'history' || req.action === 'maintenance';

      const ctxQs = new URLSearchParams({
        macAddress: dev.macAddress,
        applianceType: dev.applianceType,
        category: 'CYCLE',
      });
      const statQs = new URLSearchParams({
        macAddress: dev.macAddress,
        applianceType: dev.applianceType,
      });

      const [ctxRes, lastActRes, statsRes, maintRes, programsMap] = await Promise.all([
        fetchWithTimeout(
          this.fetchFn,
          `${HAIER_HON_API_URL}/commands/v1/context?${ctxQs.toString()}`,
          { method: 'GET', headers }
        ),
        isDetailed
          ? fetchWithTimeout(
              this.fetchFn,
              `${HAIER_HON_API_URL}/commands/v1/retrieve-last-activity?${new URLSearchParams({ macAddress: dev.macAddress }).toString()}`,
              { method: 'GET', headers }
            ).catch(() => null)
          : Promise.resolve(null),
        isDetailed
          ? fetchWithTimeout(
              this.fetchFn,
              `${HAIER_HON_API_URL}/commands/v1/statistics?${statQs.toString()}`,
              { method: 'GET', headers }
            ).catch(() => null)
          : Promise.resolve(null),
        isDetailed
          ? fetchWithTimeout(
              this.fetchFn,
              `${HAIER_HON_API_URL}/commands/v1/maintenance-cycle?${statQs.toString()}`,
              { method: 'GET', headers }
            ).catch(() => null)
          : Promise.resolve(null),
        req.action === 'inspect'
          ? this.fetchHaierPrograms(headers, dev).catch(() => ({}))
          : Promise.resolve({} as Readonly<Record<string, HaierProgramDefinition>>),
      ]);

      const ctxJson = ctxRes.ok
        ? ((await ctxRes.json()) as {
            payload?: {
              resultCode?: string | number;
              lastConnEvent?: { category?: string; instantTime?: string };
              shadow?: { parameters?: Record<string, { parNewVal?: string | number; lastUpdate?: string }> };
              commandHistory?: { command?: { programName?: string; attributes?: { prStr?: string } }; timestampExecuted?: string };
            };
          })
        : null;
      const params = ctxJson?.payload?.shadow?.parameters ?? {};
      const readParam = (key: string): string => {
        const val = params[key]?.parNewVal;
        return val !== undefined && val !== null ? String(val) : '';
      };

      const payload = ctxJson?.payload;
      if (!payload || (payload.resultCode != null && String(payload.resultCode) !== '0')) {
        return { ok: false, summary: `${label} için hOn durum bilgisi alınamadı.` };
      }
      // hOn, bağlantı kesildikten sonra da son program verilerini döndürüyor.
      const connection = payload.lastConnEvent?.category?.trim().toUpperCase();
      const isOnline = connection === 'CONNECTED';
      const machMode = readParam('machMode') ? Number(readParam('machMode')) : null;

      if (isDetailed) {
        const lastActJson = lastActRes?.ok
          ? ((await lastActRes.json()) as {
              attributes?: Record<string, string>;
              activityStarted?: string;
              activityEnded?: string;
            })
          : null;
        const statsJson = statsRes?.ok
          ? ((await statsRes.json()) as {
              payload?: {
                programsCounter?: number;
                mostUsedPrograms?: Array<{ programName?: string; count?: number }>;
                temperatureUsage?: Record<string, number>;
                loadingPercentage?: Array<{ date?: string; current?: string }>;
              };
            })
          : null;
        const maintJson = maintRes?.ok
          ? ((await maintRes.json()) as {
              payload?: {
                filterCleaning?: { tot?: number; count?: number; remaining?: number; percentage?: number };
                drumCleaning?: { tot?: number; count?: number; remaining?: number; percentage?: number };
                drawerCleaning?: { tot?: number; count?: number; remaining?: number; percentage?: number };
              };
            })
          : null;

        const modeMap: Record<number, string> = {
          0: 'kapalı',
          1: 'hazır',
          2: 'çalışıyor',
          3: 'duraklatıldı',
          4: 'gecikmeli başlatmada',
          5: 'gecikmeli duraklatıldı',
          6: 'hata durumunda',
          7: 'program tamamlandı',
        };
        const lines: string[] = [`Haier ${label} (${dev.name}) — Detaylı Durum & İstatistik:`];
        const connTime = payload.lastConnEvent?.instantTime
          ? formatTurkishDateTime(Date.parse(payload.lastConnEvent.instantTime), this.now())
          : undefined;
        lines.push(
          isOnline
            ? `- Canlı bağlantı: Çevrimiçi, durum: ${machMode !== null ? (modeMap[machMode] ?? 'bilinmiyor') : 'bilinmiyor'}, uzaktan kontrol ${readParam('remoteCtrValid') === '1' ? 'açık' : 'kapalı'}`
            : `- Canlı bağlantı: Çevrimdışı (makine kapalı veya uykuda${connTime ? `, son bağlantı: ${connTime}` : ''}). Aşağıdakiler son kayıtlı çalışma, istatistik ve bakım verileridir.`
        );

        const remMinutes = Number(readParam('remainingTimeMM') || '0');
        if (isOnline && (machMode === 2 || machMode === 3) && remMinutes > 0) {
          lines.push(`- Kalan süre: yaklaşık ${formatRemainingTr(remMinutes)}`);
        }

        // Son çalışma / sensör parametreleri
        const sensorParts: string[] = [];
        const temp = readParam('temp');
        const spin = readParam('spinSpeed');
        const weight = readParam('actualWeight') || readParam('weight');
        const dryLvl = readParam('dryLevel');
        const doorSt = readParam('doorStatus');
        const lockSt = readParam('lockStatus');
        const errors = readParam('errors');
        if (temp && Number(temp) > 0) sensorParts.push(`sıcaklık ${temp}°C`);
        if (spin && Number(spin) > 0) sensorParts.push(`sıkma ${spin} devir`);
        if (weight && Number(weight) > 0) sensorParts.push(`son ölçülen çamaşır ağırlığı ${weight} kg`);
        if (dev.kind === 'dryer' && dryLvl && Number(dryLvl) > 0) sensorParts.push(`kuruluk seviyesi ${dryLvl}`);
        if (doorSt) sensorParts.push(`kapak ${doorSt === '1' ? 'açık' : 'kapalı'}`);
        if (lockSt) sensorParts.push(`çocuk kilidi ${lockSt === '1' ? 'açık' : 'kapalı'}`);
        if (errors) sensorParts.push(errors === '00' || errors === '0' ? 'arıza yok' : `hata kodu ${errors}`);
        if (sensorParts.length) {
          lines.push(`- ${isOnline ? 'Canlı sensörler' : 'Son sensör kaydı'}: ${sensorParts.join(', ')}`);
        }

        // Toplam su ve elektrik tüketimi (WM shadow)
        const totalWater = Number(readParam('totalWaterUsed') || '0');
        const totalElec = Number(readParam('totalElectricityUsed') || '0');
        const totalCyclesShadow = Number(readParam('totalWashCycle') || '0');
        const detPct = readParam('detergentPercent');
        const consumptionParts: string[] = [];
        if (totalWater > 0) consumptionParts.push(`toplam su ${Math.round(totalWater)} litre`);
        if (totalElec > 0) consumptionParts.push(`toplam elektrik ${totalElec.toFixed(2).replace('.', ',')} kWh`);
        if (totalCyclesShadow > 0) consumptionParts.push(`toplam yıkama ${totalCyclesShadow}`);
        if (detPct && Number(detPct) > 0 && dev.kind === 'washer') consumptionParts.push(`deterjan seviyesi %${detPct}`);
        if (consumptionParts.length) lines.push(`- Toplam tüketim: ${consumptionParts.join(', ')}`);

        // Son aktivite
        if (lastActJson?.attributes) {
          const a = lastActJson.attributes;
          const actParts: string[] = [];
          if (a.programName) actParts.push(`program: ${translateHaierProgramTr(a.programName)}`);
          if (lastActJson.activityStarted) {
            actParts.push(`başlangıç: ${formatTurkishDateTime(Date.parse(lastActJson.activityStarted), this.now())}`);
          }
          if (lastActJson.activityEnded) {
            actParts.push(`bitiş: ${formatTurkishDateTime(Date.parse(lastActJson.activityEnded), this.now())}`);
          }
          if (a.estimatedConsumption) actParts.push(`tahmini tüketim ${a.estimatedConsumption} kWh`);
          if (a.actualWeight && Number(a.actualWeight) > 0) actParts.push(`yük ${a.actualWeight} kg`);
          if (actParts.length) lines.push(`- Son tamamlanan çalışma: ${actParts.join(', ')}`);
        }

        // İstatistikler
        const st = statsJson?.payload;
        if (st) {
          const statParts: string[] = [];
          if (typeof st.programsCounter === 'number') statParts.push(`toplam ${st.programsCounter} program çalıştırılmış`);
          if (Array.isArray(st.mostUsedPrograms) && st.mostUsedPrograms.length > 0) {
            const merged = new Map<string, number>();
            for (const p of st.mostUsedPrograms) {
              const labelTr = translateHaierProgramTr(p.programName ?? '');
              merged.set(labelTr, (merged.get(labelTr) ?? 0) + (p.count ?? 0));
            }
            const top = [...merged.entries()]
              .sort((a, b) => b[1] - a[1])
              .slice(0, 4)
              .map(([name, count]) => `${name} (${count}x)`);
            statParts.push(`en çok kullanılanlar: ${top.join(', ')}`);
          }
          const tu = st.temperatureUsage;
          if (tu && Object.keys(tu).length > 0) {
            statParts.push(
              `sıcaklık dağılımı: 0-30°C %${tu.temp0to30 ?? 0}, 40°C %${tu.temp40 ?? 0}, 60-90°C %${tu.temp60to90 ?? 0}`
            );
          }
          if (statParts.length) lines.push(`- Kullanım istatistikleri: ${statParts.join('; ')}`);
          if (Array.isArray(st.loadingPercentage) && st.loadingPercentage.length > 0) {
            const recentDates = st.loadingPercentage
              .slice(0, 5)
              .map((l) => {
                const d = l.date ? new Date(l.date).toLocaleDateString('tr-TR', { day: 'numeric', month: 'short' }) : '?';
                const kg = l.current && Number(l.current) > 0 ? ` (${l.current} kg)` : '';
                return `${d}${kg}`;
              });
            lines.push(`- Son kullanım tarihleri: ${recentDates.join(', ')}`);
          }
        }

        // Bakım durumu
        const m = maintJson?.payload;
        if (m) {
          const mParts: string[] = [];
          if (m.filterCleaning) {
            mParts.push(`filtre temizliğine ${m.filterCleaning.remaining ?? 0}/${m.filterCleaning.tot ?? 0} kullanım kaldı (%${m.filterCleaning.percentage ?? 0} doluluk)`);
          }
          if (m.drumCleaning) {
            mParts.push(`kazan temizliğine ${m.drumCleaning.remaining ?? 0}/${m.drumCleaning.tot ?? 0} kullanım kaldı`);
          }
          if (m.drawerCleaning) {
            mParts.push(`deterjan çekmecesi temizliğine ${m.drawerCleaning.remaining ?? 0}/${m.drawerCleaning.tot ?? 0} kullanım kaldı`);
          }
          if (mParts.length) lines.push(`- Bakım durumu: ${mParts.join('; ')}`);
        }

        const progList = Object.values(programsMap);
        if (progList.length > 0) {
          const unique = [...new Set(progList.map((p) => p.labelTr))];
          lines.push(`- Desteklenen programlar (${unique.length}): ${unique.slice(0, 18).join(', ')}${unique.length > 18 ? '…' : ''}`);
        }
        const controlExample =
          dev.kind === 'dryer'
            ? 'pamuklu, karışık, sentetik, narin, yünlü, hızlı 30 dk + kuruluk seviyesi/gecikme/kırışıklık önleme'
            : dev.kind === 'dishwasher'
              ? 'eko, yoğun, hızlı + gecikme'
              : 'pamuklu, eko, hızlı, karışık, narin, yünlü + sıcaklık/devir/gecikme/buhar/kırışıklık önleme';
        lines.push(
          `- Kullanılabilir kontroller (makine açık ve uzaktan kontrol etkinleştirilmişken): program adıyla başlatma (ör. ${controlExample}), duraklatma, devam ettirme, durdurma.`
        );

        return {
          ok: true,
          summary: lines.join('\n'),
          data: {
            online: isOnline,
            machMode,
            totalWaterLitres: totalWater || undefined,
            totalElectricityKwh: totalElec || undefined,
            programsCounter: st?.programsCounter,
          },
        };
      }

      if (!isOnline) {
        const offline = connection === 'DISCONNECTED';
        const info = offline ? `${label} çevrimdışı.` : `${label} için canlı bağlantı doğrulanamadı.`;
        if (req.action !== 'status') return { ok: false, summary: info + ' Komut gönderilmedi.' };
        return {
          ok: offline,
          summary: info + (machMode === 7 ? ' Son kayıtlı program tamamlandı.' : ''),
        };
      }
      if (machMode === null || !Number.isInteger(machMode)) {
        return { ok: false, summary: `${label} için program durumu alınamadı.` };
      }
      const remMinutes = Number(readParam('remainingTimeMM') || '0');
      const remoteValid = readParam('remoteCtrValid');

      if (req.action === 'status') {
        const modeMap: Record<number, string> = {
          0: 'kapalı',
          1: 'hazır',
          2: 'çalışıyor',
          3: 'duraklatıldı',
          4: 'gecikmeli başlatmada',
          5: 'gecikmeli duraklatıldı',
          6: 'hata durumunda',
          7: 'bitti',
        };
        const stateTr = modeMap[machMode] ?? 'bağlı, program durumu bilinmiyor';
        const parts = [machMode === 7 ? `${label} programı tamamlandı` : `${label} şu an ${stateTr}`];
        if ((machMode === 2 || machMode === 3) && remMinutes > 0) {
          parts.push(`kalan süre yaklaşık ${formatRemainingTr(remMinutes)}`);
        }
        parts.push(remoteValid === '1' ? 'uzaktan kontrol açık' :
          remoteValid === '0' ? 'uzaktan kontrol kapalı' : 'uzaktan kontrol izni doğrulanamadı');
        return { ok: true, summary: `${parts.join(', ')}.` };
      }

      if (remoteValid !== '1') {
        return {
          ok: false,
          summary: `${label} için uzaktan kontrol izni yok. Makinenin panelinden uzaktan kontrolü aç.`,
        };
      }

      const cmdMap: Partial<Record<SmartHomeActionKind, { cmd: string; tr: string }>> = {
        start: { cmd: 'startProgram', tr: 'başlatma' },
        pause: { cmd: 'pauseProgram', tr: 'duraklatma' },
        resume: { cmd: 'resumeProgram', tr: 'devam' },
        stop: { cmd: 'stopProgram', tr: 'durdurma' },
      };
      const chosen = cmdMap[req.action];
      if (!chosen) {
        return { ok: false, summary: `${dev.name} için bu işlem desteklenmiyor.` };
      }

      let programNameField: string | undefined;
      let startParams: Record<string, unknown> = {};
      let startAncillary: Record<string, unknown> = {};
      let chosenProgLabelTr = '';

      if (
        chosen.cmd === 'startProgram' &&
        (req.program ||
          req.temperature !== undefined ||
          req.spinSpeed !== undefined ||
          req.delayMinutes !== undefined ||
          req.steam !== undefined ||
          req.antiCrease !== undefined ||
          req.dryLevel)
      ) {
        const programs = await this.fetchHaierPrograms(headers, dev).catch(() => ({}));
        const matched = req.program
          ? resolveHaierProgramKey(req.program, programs)
          : Object.values(programs).find((p) => /HQD_SMART|HQD_COTTON/i.test(p.key)) ?? Object.values(programs)[0] ?? null;

        if (req.program && !matched && Object.keys(programs).length > 0) {
          const sampleNames = [...new Set(Object.values(programs).map((p) => p.labelTr))].slice(0, 10);
          return {
            ok: false,
            summary: `${label} için "${req.program}" adında program bulamadım. Bazı programlar: ${sampleNames.join(', ')}.`,
          };
        }

        if (matched) {
          programNameField = matched.key;
          chosenProgLabelTr = matched.labelTr;
          const built: Record<string, string | number> = {};
          for (const [pk, ps] of Object.entries(matched.parameters)) {
            if (ps.fixedValue !== undefined) built[pk] = ps.fixedValue;
            else if (ps.defaultValue !== undefined) built[pk] = ps.defaultValue;
          }
          if (req.temperature !== undefined && 'temp' in matched.parameters) {
            built.temp = String(Math.round(req.temperature));
          }
          if (req.spinSpeed !== undefined && 'spinSpeed' in matched.parameters) {
            built.spinSpeed = String(Math.round(req.spinSpeed));
          }
          if (req.delayMinutes !== undefined && req.delayMinutes > 0 && 'delayTime' in matched.parameters) {
            built.delayTime = String(Math.round(req.delayMinutes));
            if ('delayStatus' in matched.parameters) built.delayStatus = '1';
          }
          if (req.steam !== undefined && 'steamStatus' in matched.parameters) {
            built.steamStatus = req.steam ? '1' : '0';
          }
          if (req.antiCrease !== undefined) {
            if ('antiCreaseStatus' in matched.parameters) built.antiCreaseStatus = req.antiCrease ? '1' : '0';
            if ('antiCreaseTime' in matched.parameters) built.antiCreaseTime = req.antiCrease ? '360' : '0';
          }
          if (req.dryLevel && 'dryLevel' in matched.parameters) {
            built.dryLevel = req.dryLevel;
          }
          startParams = built;
          if (matched.ancillaryParameters) {
            startAncillary = matched.ancillaryParameters;
          }
        }
      }

      const nowIso = new Date(this.now()).toISOString();
      const sendRes = await fetchWithTimeout(this.fetchFn, `${HAIER_HON_API_URL}/commands/v1/send`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          macAddress: dev.macAddress,
          timestamp: nowIso,
          commandName: chosen.cmd,
          ...(programNameField ? { programName: programNameField } : {}),
          transactionId: `${dev.macAddress}_${nowIso}`,
          applianceOptions: {},
          device: {
            appVersion: HAIER_HON_APP_VERSION,
            deviceModel: 'Sovra',
            osVersion: 999,
            mobileOs: 'android',
            mobileId: cfg.mobileId,
          },
          attributes: {
            channel: 'mobileApp',
            origin: 'standardProgram',
            energyLabel: '0',
            ...(chosenProgLabelTr ? { prStr: chosenProgLabelTr } : {}),
          },
          ancillaryParameters: startAncillary,
          parameters: startParams,
          applianceType: dev.applianceType,
        }),
      });
      const sendJson = sendRes.ok
        ? ((await sendRes.json()) as { payload?: { resultCode?: string } })
        : null;
      if (sendJson?.payload?.resultCode === '0') {
        const progSuffix = chosenProgLabelTr ? ` (${chosenProgLabelTr} programı)` : '';
        return {
          ok: true,
          summary: `hOn, ${label.toLocaleLowerCase('tr-TR')} için ${chosen.tr} komutunu kabul etti${progSuffix}.`,
        };
      }
      return {
        ok: false,
        summary: `${dev.name} komutu kabul etmedi; makinenin açık ve uzaktan kontrolde olduğundan emin ol.`,
      };
    } catch (err) {
      return {
        ok: false,
        summary: `${dev.name} ile iletişim kurulamadı: ${err instanceof Error ? err.message : 'bağlantı hatası'}.`,
      };
    }
  }

  private async executeBekoAppliance(
    cfgRaw: StoredBekoHomeWhizConfig,
    dev: StoredBekoDevice,
    req: SmartHomeControlRequest
  ): Promise<SmartHomeControlResult> {
    try {
      const cfg = await this.ensureHomeWhizCreds(cfgRaw);
      const creds = {
        accessKey: cfg.accessKey ?? '',
        secretKey: cfg.secretKey ?? '',
        sessionToken: cfg.sessionToken ?? '',
      };

      const shadowRes = await this.homeWhizSignedRequest(creds, {
        method: 'GET',
        host: HOMEWHIZ_IOT_HOST,
        canonicalUri: `/things/${encodeURIComponent(dev.applianceId)}/shadow`,
        service: 'iotdata',
      });
      const shadowJson = shadowRes.ok
        ? ((await shadowRes.json()) as {
            state?: {
              reported?: {
                connected?: boolean | string;
                wfa?: number[];
                wfaStartOffset?: number | string;
              };
            };
          })
        : null;

      const reported = shadowJson?.state?.reported;
      const offset = Number(reported?.wfaStartOffset ?? 26);
      const wfa = Array.isArray(reported?.wfa) ? reported.wfa : null;
      if (!wfa?.length || !Number.isInteger(offset) || offset < 0 || offset > 4096 ||
          /^(false|0|offline)$/i.test(String(reported?.connected))) {
        return { ok: false, summary: `${dev.name} doğrudan bağlantıdan yanıt vermedi.` };
      }
      const bytes = [...new Array<number>(offset).fill(0), ...wfa];
      const bm = dev.byteMap;

      if (
        req.action === 'status' ||
        req.action === 'inspect' ||
        req.action === 'history' ||
        req.action === 'maintenance'
      ) {
        const rawState =
          bm?.stateReadIndex !== undefined && bm.stateReadIndex < bytes.length
            ? homeWhizClamp(bytes[bm.stateReadIndex]!)
            : undefined;
        const stateKey = rawState !== undefined ? bm?.stateLabels?.[rawState] : undefined;
        const stateTr = translateHomeWhizStateTr(stateKey);
        const remH =
          bm?.remainingHourIndex !== undefined && bm.remainingHourIndex < bytes.length
            ? homeWhizClamp(bytes[bm.remainingHourIndex]!)
            : 0;
        const remM =
          bm?.remainingMinuteIndex !== undefined && bm.remainingMinuteIndex < bytes.length
            ? homeWhizClamp(bytes[bm.remainingMinuteIndex]!)
            : 0;
        const totalMin = remH * 60 + remM;
        const rawProg =
          bm?.programReadIndex !== undefined && bm.programReadIndex < bytes.length
            ? homeWhizClamp(bytes[bm.programReadIndex]!)
            : undefined;
        const progLabel = rawProg !== undefined ? bm?.programLabels?.[rawProg] : undefined;
        const remoteOk =
          bm?.remoteControlReadIndex !== undefined && bm.remoteControlReadIndex < bytes.length
            ? homeWhizClamp(bytes[bm.remoteControlReadIndex]!) !== 0
            : undefined;

        const parts = [`${dev.name} şu an ${stateTr}`];
        if (progLabel && req.action !== 'status') {
          parts.push(`program ${progLabel.toLowerCase().replace(/_/g, ' ')}`);
        }
        if (totalMin > 0 && stateTr !== 'kapalı' && stateTr !== 'bitti') {
          parts.push(`kalan süre yaklaşık ${formatRemainingTr(totalMin)}`);
        }
        if (remoteOk !== undefined && req.action !== 'status') {
          parts.push(`uzaktan kontrol ${remoteOk ? 'açık' : 'kapalı'}`);
        }
        return { ok: true, summary: `${parts.join(', ')}.` };
      }

      // Komut gönderme (başlat / duraklat / durdur)
      if (bm?.remoteControlReadIndex !== undefined && bytes && bm.remoteControlReadIndex < bytes.length) {
        if (homeWhizClamp(bytes[bm.remoteControlReadIndex]!) === 0) {
          return {
            ok: false,
            summary: `${dev.name} üzerinde uzaktan kontrol açık değil; makineden uzaktan kontrol tuşunu aktif edersen çalıştırabilirim.`,
          };
        }
      }

      if (bm?.remoteControlReadIndex === undefined || bm.remoteControlReadIndex < offset ||
          bm.remoteControlReadIndex >= bytes.length) {
        return {ok:false, summary:'Uzaktan kontrol durumu doğrulanamadı. Komut gönderilmedi.'};
      }
      const writeIdx = bm?.stateWriteIndex;
      const findStateVal = (pattern: RegExp): number | undefined => {
        if (!bm?.stateValues) return undefined;
        for (const [k, v] of Object.entries(bm.stateValues)) {
          if (pattern.test(k)) return v;
        }
        return undefined;
      };

      let targetVal: number | undefined;
      let trLabel = '';
      if (req.action === 'start' || req.action === 'resume') {
        targetVal = findStateVal(/RUNNING|START/i) ?? 30;
        trLabel = 'başlatıldı';
      } else if (req.action === 'pause') {
        targetVal = findStateVal(/PAUS/i) ?? 20;
        trLabel = 'duraklatıldı';
      } else if (req.action === 'stop') {
        targetVal = findStateVal(/CANCEL|OFF|STOP/i) ?? 10;
        trLabel = 'durduruldu';
      }

      if (writeIdx === undefined || targetVal === undefined) {
        return { ok: false, summary: `${dev.name} için bu komut eşleşmedi.` };
      }

      const isTuyaBridge = dev.applianceId.startsWith('T');
      const topicSuffix = isTuyaBridge ? '/tuyacommand' : '/command';
      const topicPayload = JSON.stringify({
        type: 'write',
        prm: `[${writeIdx},${targetVal}]`,
        ...(isTuyaBridge ? { applianceId: dev.applianceId } : {}),
      });
      const pubRes = await this.homeWhizSignedRequest(creds, {
        method: 'POST',
        host: HOMEWHIZ_IOT_HOST,
        canonicalUri: `/topics/${encodeURIComponent(dev.applianceId)}${topicSuffix}`,
        canonicalQueryString: 'qos=1',
        body: topicPayload,
        service: 'iotdata',
      });
      if (pubRes.ok) {
        return { ok: true, summary: `${dev.name} ${trLabel}.` };
      }
      return {
        ok: false,
        summary: `${dev.name} komutu alamadı; makinenin açık ve Wi-Fi bağlantısında olduğundan emin ol.`,
      };
    } catch (err) {
      return {
        ok: false,
        summary: `${dev.name} ile iletişim kurulamadı: ${err instanceof Error ? err.message : 'bağlantı hatası'}.`,
      };
    }
  }
}
