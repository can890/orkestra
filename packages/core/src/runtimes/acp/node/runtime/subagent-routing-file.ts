import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveDefaultSubagentsDir } from '#runtimes/acp/node/session/subagent-state-watcher';

/** Masaüstünün yönlendirme anlık görüntüsünü yazdığı, `orkestra-subagents` köprüsünün okuduğu dosya. */
export function resolveSubagentRoutingFile(env: NodeJS.ProcessEnv = process.env): string {
  if (env.ORKESTRA_SUBAGENTS_ROUTING_FILE?.trim())
    return env.ORKESTRA_SUBAGENTS_ROUTING_FILE.trim();
  const stateDir = env.ORKESTRA_SUBAGENTS_DIR?.trim() || resolveDefaultSubagentsDir();
  return join(dirname(stateDir), 'subagent-routing.json');
}

/** Çalışma anında 429/kota hatası alan sağlayıcıların soğuma (circuit breaker) dosyası. */
export function resolveSubagentCooldownsFile(env: NodeJS.ProcessEnv = process.env): string {
  if (env.ORKESTRA_SUBAGENTS_COOLDOWNS_FILE?.trim())
    return env.ORKESTRA_SUBAGENTS_COOLDOWNS_FILE.trim();
  return join(dirname(resolveSubagentRoutingFile(env)), 'subagent-cooldowns.json');
}

export type SubagentRoutingSnapshotMeta = {
  enabled: boolean;
  thresholdPercent: number;
  allowAutonomousSelfDelegation: boolean;
};

let cachedSnapshotMeta: { path: string; mtimeMs: number; meta: SubagentRoutingSnapshotMeta } | null =
  null;

/**
 * Akıllı alt ajan yönlendirme anlık görüntüsünün diskte mevcut ve etkin olup olmadığını
 * (ve eşik yüzdesini / otonom öz-alt ajan iznini) mtime önbelleğiyle hızlıca okur.
 */
export function readSubagentRoutingSnapshotMeta(
  env: NodeJS.ProcessEnv = process.env
): SubagentRoutingSnapshotMeta {
  // Birim testlerinde gerçek ev dizinindeki anlık görüntü dosyasını yanlışlıkla okumamak için
  // yalnızca açıkça ORKESTRA_SUBAGENTS_ROUTING_FILE / ORKESTRA_SUBAGENTS_DIR verilmişse oku.
  if (
    env.VITEST &&
    !env.ORKESTRA_SUBAGENTS_ROUTING_FILE?.trim() &&
    !env.ORKESTRA_SUBAGENTS_DIR?.trim()
  ) {
    return { enabled: false, thresholdPercent: 3, allowAutonomousSelfDelegation: true };
  }
  try {
    const filePath = resolveSubagentRoutingFile(env);
    if (!existsSync(filePath)) {
      cachedSnapshotMeta = null;
      return { enabled: false, thresholdPercent: 3, allowAutonomousSelfDelegation: true };
    }
    const stat = statSync(filePath);
    if (
      cachedSnapshotMeta &&
      cachedSnapshotMeta.path === filePath &&
      cachedSnapshotMeta.mtimeMs === stat.mtimeMs
    ) {
      return cachedSnapshotMeta.meta;
    }
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
      version?: unknown;
      enabled?: unknown;
      policy?: {
        tiers?: unknown;
        thresholdPercent?: unknown;
        allowAutonomousSelfDelegation?: unknown;
      };
    };
    const enabled =
      parsed?.version === 1 && parsed?.enabled === true && Array.isArray(parsed?.policy?.tiers);
    const thresholdPercent =
      typeof parsed?.policy?.thresholdPercent === 'number' &&
      Number.isFinite(parsed.policy.thresholdPercent)
        ? parsed.policy.thresholdPercent
        : 3;
    const allowAutonomousSelfDelegation = parsed?.policy?.allowAutonomousSelfDelegation !== false;
    const meta = { enabled, thresholdPercent, allowAutonomousSelfDelegation };
    cachedSnapshotMeta = { path: filePath, mtimeMs: stat.mtimeMs, meta };
    return meta;
  } catch {
    return { enabled: false, thresholdPercent: 3, allowAutonomousSelfDelegation: true };
  }
}

export function isSubagentRoutingSnapshotEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readSubagentRoutingSnapshotMeta(env).enabled;
}
