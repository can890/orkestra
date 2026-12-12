import { randomUUID } from 'node:crypto';
import type {
  HeySovraChannel,
  HeySovraPendingConfirmation,
} from '@core/features/hey-sovra/api/contract';

/** Bekleyen güvenlik onaylarının geçerlilik süresi (90 saniye). */
export const SAFETY_CONFIRMATION_TTL_MS = 90_000;

/**
 * Varsayılan olarak kullanıcı onayı gerektiren riskli eylem türleri.
 * Yeni riskli eylem eklenirse buraya eklenir veya çağrı `requiresConfirmation: true` ile işaretlenir.
 */
export const RISKY_ACTION_TYPES: ReadonlySet<string> = new Set([
  'cancel_chat',
  'dial_contact',
  'create_project',
  'mac_shell_action',
  'delete_action',
  'send_external_message',
  'atlas_close_open_item',
  'atlas_handoff_write',
  'media_generate_video',
  'media_generate_credit',
  'hermes_forward_note',
]);

export type SafetyConfirmationVoiceDecision = 'approve' | 'reject' | null;

export type PendingConfirmationRecord<TPayload = Record<string, unknown>> = {
  readonly id: string;
  readonly channel: HeySovraChannel;
  readonly actionType: string;
  readonly summary: string;
  readonly question: string;
  readonly payload: TPayload;
  readonly createdAt: number;
  readonly expiresAt: number;
};

export type SafetyConfirmationGateOptions = {
  readonly ttlMs?: number;
  readonly now?: () => number;
  readonly randomId?: () => string;
};

const MAX_CONFIRMATION_REPLY_WORDS = 8;

const NEGATIVE_PHRASES: readonly string[] = [
  'hayir',
  'iptal',
  'iptal et',
  'vazgec',
  'vazgectim',
  'yapma',
  'reddet',
  'reddediyorum',
  'olmaz',
  'istemiyorum',
  'izin verme',
  'izin vermiyorum',
  'onaylamiyorum',
  'onaylama',
  'dur',
  'kalsin',
  'gerek yok',
  'hayir yapma',
  'hayir iptal',
  'hayir iptal et',
  'hayir vazgec',
  'hayir reddet',
];

const AFFIRMATIVE_PHRASES: readonly string[] = [
  'evet',
  'evet yap',
  'evet onayla',
  'evet onayliyorum',
  'evet devam',
  'evet devam et',
  'evet olur',
  'evet izin ver',
  'onayla',
  'onayliyorum',
  'onay',
  'tamam',
  'tamam yap',
  'tamam onayla',
  'tamam devam et',
  'devam et',
  'devam',
  'olur',
  'olur yap',
  'yap',
  'hemen yap',
  'izin ver',
  'izin veriyorum',
  'kabul',
  'kabul et',
  'aynen',
  'tabii',
  'tabi',
];

const PERMISSION_NEGATIVE_PHRASES: readonly string[] = [
  'reddet',
  'reddediyorum',
  'izin verme',
  'izin vermiyorum',
  'hayir',
  'hayir reddet',
  'hayir izin verme',
  'iptal',
  'iptal et',
  'yapma',
  'olmaz',
  'onaylama',
  'onaylamiyorum',
];

const PERMISSION_AFFIRMATIVE_PHRASES: readonly string[] = [
  'izin ver',
  'izin veriyorum',
  'onayla',
  'onayliyorum',
  'evet izin ver',
  'evet onayla',
  'evet onayliyorum',
  'kabul et',
  'kabul',
  'tamam izin ver',
  'tamam onayla',
  'evet',
];

function foldTurkishText(raw: string): string {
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
    .replace(/^\s*(?:hey|ey|he|merhaba|selam)\s+sovra\b[\s,.:;!?-]*/u, '')
    .replace(/^\s*sovra\b[\s,.:;!?-]*/u, '')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function containsWholePhrase(normalized: string, phrase: string): boolean {
  if (normalized === phrase) return true;
  return (
    normalized.startsWith(`${phrase} `) ||
    normalized.endsWith(` ${phrase}`) ||
    normalized.includes(` ${phrase} `)
  );
}

/**
 * Kullanıcının sesli veya yazılı yanıtının bekleyen güvenlik onayı için
 * olumlu mu (`approve`), olumsuz mu (`reject`), yoksa ilgisiz mi (`null`) olduğunu belirler.
 */
export function detectConfirmationVoiceReply(text: string, actionType?: string): SafetyConfirmationVoiceDecision {
  const normalized = foldTurkishText(text);
  // “Evet ama mama verme” ve konu değişikliği gibi ifadeler besleme onayı değildir.
  if (actionType === 'pet_feed') {
    if (/^(?:evet(?: (?:mama ver|ver|onayliyorum))?|onayla|onayliyorum)$/.test(normalized)) {
      return 'approve';
    }
    if (/\b(?:hayir|iptal|vazgec|verme|besleme|dur|yapma)\b/.test(normalized)) return 'reject';
    return null;
  }
  if (!normalized) return null;
  const words = normalized.split(' ').filter(Boolean);
  if (words.length === 0 || words.length > MAX_CONFIRMATION_REPLY_WORDS) {
    return null;
  }

  // Olumsuz ifade varsa öncelik her zaman güvenli taraftadır (reddet / iptal).
  for (const phrase of NEGATIVE_PHRASES) {
    if (containsWholePhrase(normalized, phrase)) {
      return 'reject';
    }
  }

  for (const phrase of AFFIRMATIVE_PHRASES) {
    if (normalized === phrase || normalized.startsWith(`${phrase} `)) {
      return 'approve';
    }
  }

  return null;
}

/**
 * Bekleyen bir ajan izni (`permission_prompt`) için kısa sesli onay/red yanıtını algılar.
 * Normal sohbetteki uzun cümleleri yanlışlıkla tetiklememek için kısa ve net ifadelerle sınırlıdır.
 */
export function detectPermissionVoiceReply(text: string): SafetyConfirmationVoiceDecision {
  const normalized = foldTurkishText(text);
  if (!normalized) return null;
  const words = normalized.split(' ').filter(Boolean);
  if (words.length === 0 || words.length > 5) {
    return null;
  }

  for (const phrase of PERMISSION_NEGATIVE_PHRASES) {
    if (containsWholePhrase(normalized, phrase)) {
      return 'reject';
    }
  }

  for (const phrase of PERMISSION_AFFIRMATIVE_PHRASES) {
    if (normalized === phrase) {
      return 'approve';
    }
  }

  return null;
}

/** Verilen eylemin yürütülmeden önce kullanıcı onayı gerektirip gerektirmediğini sınıflandırır. */
export function requiresSafetyConfirmation(
  actionType: string,
  options?: { requiresConfirmation?: boolean }
): boolean {
  if (options?.requiresConfirmation === true) return true;
  return RISKY_ACTION_TYPES.has(actionType.trim());
}

/** Eylem özeti için tek cümlelik net Türkçe onay sorusu oluşturur. */
export function buildConfirmationQuestion(summary: string): string {
  const trimmed = summary.replace(/\s+/g, ' ').trim();
  if (!trimmed) {
    return 'Bu işlemi onaylıyor musun?';
  }
  if (trimmed.endsWith('?')) {
    return trimmed;
  }
  const withoutTrailingPeriod = trimmed.replace(/[.!]+$/, '').trim();
  return `${withoutTrailingPeriod}. Onaylıyor musun?`;
}

/**
 * Kanal başına (masaüstü / mobil) 90 saniye ömürlü güvenlik onay kapısı.
 * Süresi dolmuş onayları otomatik temizler; yalnızca sesli veya düğme onayıyla tüketilir.
 */
export class SafetyConfirmationGate<TPayload = Record<string, unknown>> {
  private readonly pendingByChannel = new Map<
    HeySovraChannel,
    PendingConfirmationRecord<TPayload>
  >();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly randomId: () => string;

  constructor(options: SafetyConfirmationGateOptions = {}) {
    this.ttlMs = Math.max(1_000, options.ttlMs ?? SAFETY_CONFIRMATION_TTL_MS);
    this.now = options.now ?? Date.now;
    this.randomId = options.randomId ?? randomUUID;
  }

  /** Süresi dolan onayları temizler; herhangi bir kayıt silindiyse `true` döner. */
  pruneExpired(): boolean {
    const currentNow = this.now();
    let changed = false;
    for (const [channel, record] of this.pendingByChannel.entries()) {
      if (record.expiresAt <= currentNow) {
        this.pendingByChannel.delete(channel);
        changed = true;
      }
    }
    return changed;
  }

  /** Riskli eylemi yürütmek yerine kanal için bekleyen onay olarak kuyruğa alır. */
  queue(input: {
    channel: HeySovraChannel;
    actionType: string;
    summary: string;
    question?: string;
    payload: TPayload;
  }): PendingConfirmationRecord<TPayload> {
    this.pruneExpired();
    const createdAt = this.now();
    const summary = input.summary.replace(/\s+/g, ' ').trim();
    const record: PendingConfirmationRecord<TPayload> = {
      id: this.randomId(),
      channel: input.channel,
      actionType: input.actionType,
      summary,
      question: input.question?.trim() || buildConfirmationQuestion(summary),
      payload: input.payload,
      createdAt,
      expiresAt: createdAt + this.ttlMs,
    };
    this.pendingByChannel.set(input.channel, record);
    return record;
  }

  /** Kanalda geçerli (süresi dolmamış) bekleyen onay varsa döner, yoksa `null`. */
  getPending(channel: HeySovraChannel): PendingConfirmationRecord<TPayload> | null {
    this.pruneExpired();
    return this.pendingByChannel.get(channel) ?? null;
  }

  /** Wire durum nesnesi için güvenli onay özetini döndürür. */
  toContractState(channel: HeySovraChannel): HeySovraPendingConfirmation | null {
    const record = this.getPending(channel);
    if (!record) return null;
    return {
      id: record.id,
      actionType: record.actionType,
      summary: record.summary,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
    };
  }

  /**
   * Bekleyen onayı tüketip siler. `expectedId` verilmişse kimlik eşleşmesi zorunludur;
   * eşleşmezse ya da süre dolmuşsa `null` döner.
   */
  consume(
    channel: HeySovraChannel,
    expectedId?: string
  ): PendingConfirmationRecord<TPayload> | null {
    this.pruneExpired();
    const existing = this.pendingByChannel.get(channel);
    if (!existing) return null;
    if (expectedId !== undefined && existing.id !== expectedId) {
      return null;
    }
    this.pendingByChannel.delete(channel);
    return existing;
  }

  /** Kanalın bekleyen onayını iptal eder. */
  clear(channel: HeySovraChannel): boolean {
    this.pruneExpired();
    return this.pendingByChannel.delete(channel);
  }
}
