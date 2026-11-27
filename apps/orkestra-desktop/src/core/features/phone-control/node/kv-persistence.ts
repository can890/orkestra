import { z } from 'zod';
import type { AppDb } from '@core/services/app-db/node/db';
import { AppDbKeyValueStore } from '@core/services/app-db/node/key-value-store';
import type { PhoneControlStore, StoredPhoneControlState } from './phone-control-hub';

// Mevcut `kv` tablosunda sürümlü JSON: yalnızca cihaz başına "telefon kontrolü açık" bayrağı.
// Masaüstü yeniden başlayınca MCP sunucusunun sohbet başında eklenebilmesi için kalıcıdır.

type PhoneControlKvSchema = { state: StoredPhoneControlState };

const storedStateSchema = z.object({
  version: z.literal(1),
  devices: z.record(
    z.string().min(1).max(256),
    z.object({ enabled: z.boolean(), updatedAt: z.number() })
  ),
});

/** Kayıtlı JSON'u doğrular; geçersizse `null` (kontrol kapalı başlar, telefon `hello` ile düzeltir). */
export function parseStoredPhoneControlState(raw: unknown): StoredPhoneControlState | null {
  const parsed = storedStateSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function createKvPhoneControlStore(db: AppDb): PhoneControlStore {
  const kv = new AppDbKeyValueStore<PhoneControlKvSchema>(db, 'phone-control');
  return {
    async load() {
      const raw = await kv.get('state');
      return raw === null ? null : parseStoredPhoneControlState(raw);
    },
    async save(state) {
      await kv.setOrThrow('state', state);
    },
  };
}
