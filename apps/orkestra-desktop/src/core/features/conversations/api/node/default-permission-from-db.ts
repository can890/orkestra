import { eq } from 'drizzle-orm';
import {
  resolveDefaultPermissionForProvider,
  resolveEffectiveDefaultPermissionMode,
} from '@core/features/conversations/api/default-permission-mode';
import type { AppDb } from '@core/services/app-db/node/db';
import { appSettings } from '@core/services/app-db/node/schema';
import { clampPermissionSelectionToPolicy } from '../../node/managed-permission-policy';

type SettingsReaderDb = Pick<AppDb, 'select'>;

/**
 * Mobil gibi `modeId` / `autoApprove` alanı göndermeyen istemcilerden yeni ACP sohbeti açılırken
 * ana makinenin `app_settings.tasks` varsayılan izin kipini uygular ve yönetilen politika tavanına
 * göre sınırlar.
 */
export async function resolveServerAcpPermissionDefaults(
  db: SettingsReaderDb,
  provider: string,
  explicit: { modeId?: string; autoApprove?: boolean }
): Promise<{ modeId?: string; autoApprove?: boolean }> {
  let modeId = explicit.modeId;
  let autoApprove = explicit.autoApprove;

  if (modeId === undefined && autoApprove === undefined) {
    let rawValue: string | null = null;
    try {
      const rows = await db
        .select({ value: appSettings.value })
        .from(appSettings)
        .where(eq(appSettings.key, 'tasks'))
        .limit(1);
      rawValue = rows?.[0]?.value ?? null;
    } catch {
      rawValue = null;
    }
    if (rawValue) {
      try {
        const parsed = JSON.parse(rawValue) as {
          autoApproveByDefault?: unknown;
          defaultPermissionMode?: unknown;
        };
        const effectiveMode = resolveEffectiveDefaultPermissionMode(parsed);
        if (effectiveMode !== 'default') {
          const resolved = resolveDefaultPermissionForProvider(provider, effectiveMode);
          autoApprove = resolved.autoApprove;
          modeId = resolved.modeId;
        }
      } catch {
        // Bozuk ayar JSON'u sohbet oluşturmayı engellememeli.
      }
    }
  } else if (autoApprove === true && !modeId) {
    modeId = resolveDefaultPermissionForProvider(provider, 'bypass').modeId;
  }

  if (modeId === undefined && autoApprove === undefined) {
    return {};
  }

  const clamped = clampPermissionSelectionToPolicy(provider, { modeId, autoApprove });
  return {
    ...(clamped.modeId ? { modeId: clamped.modeId } : {}),
    ...(clamped.autoApprove !== undefined ? { autoApprove: clamped.autoApprove } : {}),
  };
}
