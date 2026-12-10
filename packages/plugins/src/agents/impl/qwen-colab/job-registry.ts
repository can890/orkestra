import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Colab arka plan işlerinin bu bilgisayardaki kaydı: hangi iş hangi makinede (oturumda)
 * çalışıyor ve nasıl yeniden başlatılır. Bir çalışma alanı kapatılırken işleri başka alana
 * taşımak için işin tarifi (komut, proje klasörü, ortam) gerekir; Colab'daki kopya makineyle
 * birlikte gider. Ortam değişkenleri içerebileceği için dosya yalnız kullanıcıya açıktır.
 */

export interface ColabJobSpec {
  command?: string;
  python?: string;
  script?: string;
  mode?: 'shell' | 'bash' | 'python';
  cwd: string;
  env?: Record<string, string>;
  /** İş colab_project_run ile başladıysa eşitlenen yerel proje klasörü. */
  localDir?: string;
}

export interface ColabJobRecord {
  jobId: string;
  name: string;
  session: string;
  startedAt: number;
  spec: ColabJobSpec;
  /** Başka alandan taşındıysa önceki oturum. */
  movedFrom?: string;
  movedAt?: number;
}

const MAX_RECORDS = 200;
const KEEP_MS = 3 * 24 * 60 * 60 * 1000;

export function resolveColabJobRegistryPath(
  env: Record<string, string | undefined> = process.env
): string {
  const override = env.SOVRA_COLAB_JOBS_FILE?.trim();
  if (override) return override;
  const work = env.SOVRA_COLAB_WORK_STATE_FILE?.trim();
  if (work) return join(dirname(work), 'colab-jobs.json');
  const home = env.HOME || homedir();
  return join(home, '.local', 'share', 'sovra-colab-qwen4', 'colab-jobs.json');
}

export function readColabJobRecords(): ColabJobRecord[] {
  try {
    const file = resolveColabJobRegistryPath();
    if (!existsSync(file)) return [];
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (r): r is ColabJobRecord =>
        typeof r === 'object' &&
        r !== null &&
        typeof (r as ColabJobRecord).jobId === 'string' &&
        typeof (r as ColabJobRecord).session === 'string' &&
        typeof (r as ColabJobRecord).spec === 'object'
    );
  } catch {
    return [];
  }
}

function writeRecords(records: ColabJobRecord[]): void {
  const now = Date.now();
  const kept = records
    .filter((r) => now - (r.movedAt ?? r.startedAt) < KEEP_MS)
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, MAX_RECORDS);
  try {
    const file = resolveColabJobRegistryPath();
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(kept, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
    chmodSync(file, 0o600);
  } catch {
    // Kayıt tutulamazsa iş yine çalışır; yalnız taşınamaz.
  }
}

export function recordColabJob(record: ColabJobRecord): void {
  const records = readColabJobRecords().filter((r) => r.jobId !== record.jobId);
  writeRecords([record, ...records]);
}

export function findColabJobRecord(jobId: string): ColabJobRecord | null {
  return readColabJobRecords().find((r) => r.jobId === jobId) ?? null;
}

/** İşin yeni makinesini kaydeder. */
export function markColabJobMoved(jobId: string, toSession: string): void {
  const records = readColabJobRecords();
  writeRecords(
    records.map((r) =>
      r.jobId === jobId ? { ...r, movedFrom: r.session, session: toSession, movedAt: Date.now() } : r
    )
  );
}
