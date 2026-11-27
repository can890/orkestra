import { defineContract, eventStream, procedure } from '@orkestra/wire/rpc';
import { z } from 'zod';

/**
 * Telefon kontrolü (`orkestra-phone`): masaüstündeki ajanların eşleşmiş Android telefonu
 * kablosuz kullanması. Bu alan YALNIZCA uzak erişimin `notifications` yardımcı kanalında ve oturum
 * başına kurulur (hangi cihazın çağırdığı oturumdan bilinir; girdi/olaylarda cihaz kimliği yoktur).
 * Masaüstü renderer'ı kullanmaz. Sözleşme: `agents/architecture/phone-control.md` §3.
 */

export const phoneControlDomain = 'phoneControl' as const;

/** Masaüstünün bir komutun yanıtını beklediği en uzun süre. */
export const PHONE_COMMAND_TIMEOUT_MS = 25_000;
/** `respond.text` üst sınırı (64 KiB). */
export const PHONE_RESPONSE_TEXT_MAX = 64 * 1024;
/** `respond.error` üst sınırı (2 KiB). */
export const PHONE_RESPONSE_ERROR_MAX = 2 * 1024;
/** `respond.image.data` üst sınırı (4 MiB base64). */
export const PHONE_RESPONSE_IMAGE_MAX = 4 * 1024 * 1024;
/** `type_text` üst sınırı (karakter). */
export const PHONE_TYPE_TEXT_MAX = 2000;

/** Telefona giden araçlar (`wait` yalnızca masaüstünde çalışır, telefona gitmez). */
export const PHONE_COMMAND_TOOLS = [
  'screenshot',
  'ui_tree',
  'tap',
  'long_press',
  'swipe',
  'type_text',
  'press',
  'open_app',
  'list_apps',
] as const;
export type PhoneCommandTool = (typeof PHONE_COMMAND_TOOLS)[number];

export const PHONE_PRESS_KEYS = [
  'back',
  'home',
  'recents',
  'notifications',
  'quick_settings',
  'enter',
  'lock_screen',
] as const;
export type PhonePressKey = (typeof PHONE_PRESS_KEYS)[number];

const commandId = z.string().min(1).max(64);

/** Araç girdileri masaüstünde doğrulanıp normalize edilir; telefon yine de kendi denetimini yapar. */
export const phoneCommandArgsSchema = z.record(
  z.string().max(32),
  z.union([z.string().max(PHONE_TYPE_TEXT_MAX), z.number().finite(), z.boolean()])
);
export type PhoneCommandArgs = z.infer<typeof phoneCommandArgsSchema>;

export const phoneCommandEventSchema = z.object({
  type: z.literal('command'),
  id: commandId,
  tool: z.enum(PHONE_COMMAND_TOOLS),
  args: phoneCommandArgsSchema,
  /** Masaüstü saati (epoch ms). */
  issuedAt: z.number().int(),
});
export type PhoneCommandEvent = z.infer<typeof phoneCommandEventSchema>;

export const phoneDeviceInfoSchema = z.object({
  model: z.string().max(128),
  android: z.string().max(32),
  /** Ekran koordinatı uzayında (ölçeklenmiş) genişlik/yükseklik; bkz. phone-control.md §2. */
  width: z.number().int().min(0).max(100_000),
  height: z.number().int().min(0).max(100_000),
  scale: z.number().finite().positive().max(1),
});
export type PhoneDeviceInfo = z.infer<typeof phoneDeviceInfoSchema>;

export const phoneHelloInputSchema = z.object({
  /** Telefondaki "Telefon kontrolü" anahtarı. */
  enabled: z.boolean(),
  /** Android erişilebilirlik servisi açık mı? */
  accessibility: z.boolean(),
  device: phoneDeviceInfoSchema.optional(),
});
export type PhoneHelloInput = z.infer<typeof phoneHelloInputSchema>;

export const phoneResponseImageSchema = z.object({
  data: z
    .string()
    .min(4)
    .max(PHONE_RESPONSE_IMAGE_MAX)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  mimeType: z.enum(['image/jpeg', 'image/png']),
  width: z.number().int().min(0).max(100_000).optional(),
  height: z.number().int().min(0).max(100_000).optional(),
});
export type PhoneResponseImage = z.infer<typeof phoneResponseImageSchema>;

export const phoneRespondInputSchema = z.discriminatedUnion('ok', [
  z.object({
    id: commandId,
    ok: z.literal(true),
    text: z.string().max(PHONE_RESPONSE_TEXT_MAX).optional(),
    image: phoneResponseImageSchema.optional(),
  }),
  z.object({
    id: commandId,
    ok: z.literal(false),
    error: z.string().max(PHONE_RESPONSE_ERROR_MAX),
  }),
]);
export type PhoneRespondInput = z.infer<typeof phoneRespondInputSchema>;

const acceptedSchema = z.object({ accepted: z.boolean() });

export const phoneControlContract = defineContract({
  /** Masaüstü → telefon komutları (anahtar yok; oturum zaten tek cihaza aittir). */
  commands: eventStream({
    key: z.void().optional(),
    event: phoneCommandEventSchema,
  }),
  /** Telefonun durum bildirimi: abone olduktan hemen sonra ve durum değişince. */
  hello: procedure({ input: phoneHelloInputSchema, output: acceptedSchema }),
  /** Komut sonucu. Bilinmeyen `id` sessizce yok sayılır (`accepted:false`). */
  respond: procedure({ input: phoneRespondInputSchema, output: acceptedSchema }),
});

export type PhoneControlContract = typeof phoneControlContract;
