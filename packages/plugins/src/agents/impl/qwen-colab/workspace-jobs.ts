import { getColabJobStatus, startColabJob, type ColabJobDetail } from './compute';
import { findColabJobRecord, markColabJobMoved } from './job-registry';
import { colabMachineDisplayName } from './machines';
import { syncProjectToColab } from './project-sync';
import { getColabQwenStatus, getMainColabSession } from './runtime';
import {
  colabWorkSlotLabel,
  getPrimaryColabWorkspaceId,
  listColabWorkSlots,
  resolveColabWorkspaceRef,
  stopColabWorkSlot,
  type ColabWorkSlotStatus,
} from './work-slot';

/**
 * Çalışma alanları ile işler arasındaki bağ: hangi iş hangi alanda çalışıyor, bir alan
 * kapatılırken işleri başka alana taşıma.
 */

export interface ColabWorkspaceJob {
  jobId: string;
  name: string;
  status: 'running' | 'completed' | 'failed';
  startedAt: number | null;
  finishedAt: number | null;
  exitCode: number | null;
  /** Başka alandan taşındıysa önceki alanın adı. */
  movedFrom: string | null;
  /** İşin tarifi kayıtlıysa başka alana taşınabilir. */
  movable: boolean;
}

export interface ColabWorkspaceJobs {
  /** Alan kimliği (oturum adı); yapay zekâ makinesi için "main". */
  workspaceId: string;
  label: string;
  isDefault: boolean;
  isMain: boolean;
  jobs: ColabWorkspaceJob[];
  error: string | null;
}

const RECENT_FINISHED_MS = 6 * 60 * 60 * 1000;
const MAX_JOBS_PER_WORKSPACE = 10;

function toWorkspaceJob(job: ColabJobDetail): ColabWorkspaceJob {
  const record = findColabJobRecord(job.jobId);
  return {
    jobId: job.jobId,
    name: job.name,
    status: job.status,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    exitCode: job.exitCode,
    movedFrom: record?.movedFrom ? workspaceNameOf(record.movedFrom) : null,
    movable: record !== null,
  };
}

function workspaceNameOf(session: string): string {
  if (session === getMainColabSession()) return 'Yapay zekâ makinesi';
  const slot = listColabWorkSlots().find((s) => s.session === session || s.id === session);
  return slot ? colabWorkSlotLabel(slot) : session;
}

function filterRecent(jobs: ColabJobDetail[], now: number): ColabJobDetail[] {
  return jobs
    .filter(
      (job) =>
        job.status === 'running' ||
        (job.finishedAt ?? job.startedAt ?? 0) > now - RECENT_FINISHED_MS
    )
    .slice(0, MAX_JOBS_PER_WORKSPACE);
}

async function jobsOf(session: string): Promise<{ jobs: ColabJobDetail[]; error: string | null }> {
  try {
    const res = await getColabJobStatus({ session, tailLines: 1 });
    return { jobs: res.jobs, error: null };
  } catch (error) {
    return { jobs: [], error: error instanceof Error ? error.message : String(error) };
  }
}

/** Açık her alandaki son işler (çalışanlar ve son 6 saatte bitenler). */
export async function listColabWorkspaceJobs(): Promise<ColabWorkspaceJobs[]> {
  const now = Date.now();
  const primaryId = getPrimaryColabWorkspaceId();
  const slots = listColabWorkSlots().filter((s) => s.active);
  const main = getColabQwenStatus();
  const targets: Array<{ id: string; session: string; label: string; isMain: boolean }> = slots.map(
    (s) => ({ id: s.id, session: s.session, label: colabWorkSlotLabel(s), isMain: false })
  );
  if (main.activeSession) {
    targets.push({
      id: 'main',
      session: getMainColabSession(),
      label: `Yapay zekâ makinesi${main.machine ? ` · ${colabMachineDisplayName(main.machine)}` : ''}`,
      isMain: true,
    });
  }
  return Promise.all(
    targets.map(async (t) => {
      const { jobs, error } = await jobsOf(t.session);
      return {
        workspaceId: t.id,
        label: t.label,
        isDefault: t.id === primaryId,
        isMain: t.isMain,
        jobs: filterRecent(jobs, now).map(toWorkspaceJob),
        error,
      };
    })
  );
}

export interface MoveColabJobsResult {
  moved: Array<{ jobId: string; name: string }>;
  failed: Array<{ jobId: string; name: string; reason: string }>;
}

/**
 * Bir alandaki çalışan işleri başka alanda baştan başlatır. Proje işlerinde proje önce hedef
 * makineye eşitlenir. Tarifi kayıtlı olmayan (eski sürümde başlamış) işler taşınamaz.
 */
export async function moveColabJobs(
  fromSession: string,
  toSession: string
): Promise<MoveColabJobsResult> {
  const result: MoveColabJobsResult = { moved: [], failed: [] };
  if (fromSession === toSession) return result;
  const { jobs, error } = await jobsOf(fromSession);
  if (error) {
    result.failed.push({ jobId: '*', name: 'İş listesi', reason: error });
    return result;
  }
  const runningJobs = jobs.filter((j) => j.status === 'running');
  const movable: Array<{
    job: ColabJobDetail;
    record: NonNullable<ReturnType<typeof findColabJobRecord>>;
  }> = [];
  for (const job of runningJobs) {
    const record = findColabJobRecord(job.jobId);
    if (!record) {
      result.failed.push({
        jobId: job.jobId,
        name: job.name,
        reason: 'Tarifi kayıtlı değil (önceki sürümde başlamış)',
      });
      continue;
    }
    movable.push({ job, record });
  }

  // Farklı proje klasörlerini hedef makineye paralel eşitle, ardından tüm işleri aynı anda başlat.
  const uniqueDirs = Array.from(
    new Set(
      movable
        .map(({ record }) => record.spec.localDir)
        .filter((dir): dir is string => Boolean(dir))
    )
  );
  const syncErrors = new Map<string, string>();
  await Promise.all(
    uniqueDirs.map(async (localDir) => {
      try {
        await syncProjectToColab({ localDir, session: toSession });
      } catch (err) {
        syncErrors.set(localDir, err instanceof Error ? err.message : String(err));
      }
    })
  );

  await Promise.all(
    movable.map(async ({ job, record }) => {
      const { spec } = record;
      if (spec.localDir && syncErrors.has(spec.localDir)) {
        result.failed.push({
          jobId: job.jobId,
          name: job.name,
          reason: syncErrors.get(spec.localDir)!,
        });
        return;
      }
      try {
        await startColabJob({
          jobId: job.jobId,
          label: record.name,
          session: toSession,
          cwd: spec.cwd,
          ...(spec.command !== undefined ? { command: spec.command } : {}),
          ...(spec.python !== undefined ? { python: spec.python } : {}),
          ...(spec.script !== undefined ? { script: spec.script } : {}),
          ...(spec.mode ? { mode: spec.mode } : {}),
          ...(spec.env ? { env: spec.env } : {}),
          ...(spec.localDir ? { localDir: spec.localDir } : {}),
        });
        markColabJobMoved(job.jobId, toSession);
        result.moved.push({ jobId: job.jobId, name: job.name });
      } catch (err) {
        result.failed.push({
          jobId: job.jobId,
          name: job.name,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    })
  );
  return result;
}

export interface CloseColabWorkspaceResult extends MoveColabJobsResult {
  slot: ColabWorkSlotStatus;
  movedTo: string | null;
}

/**
 * Bir çalışma alanını kapatır. `moveJobsTo` verilirse (alan kimliği, makine adı ya da "main")
 * çalışan işler önce oraya taşınır, sonra makine kapanır.
 */
export async function closeColabWorkspace(
  slotId: string,
  options: { moveJobsTo?: string | null } = {}
): Promise<CloseColabWorkspaceResult> {
  const slot = listColabWorkSlots().find((s) => s.id === slotId);
  let moved: MoveColabJobsResult = { moved: [], failed: [] };
  let movedTo: string | null = null;
  if (slot?.active && options.moveJobsTo) {
    const target = resolveColabWorkspaceRef(options.moveJobsTo);
    const toSession =
      target?.kind === 'work'
        ? target.slot.session
        : target?.kind === 'main'
          ? target.session
          : null;
    if (!toSession || toSession === slot.session) {
      throw new Error('İşlerin taşınacağı açık bir çalışma alanı bulunamadı.');
    }
    moved = await moveColabJobs(slot.session, toSession);
    movedTo = workspaceNameOf(toSession);
  }
  const stopped = await stopColabWorkSlot(slotId);
  return { ...moved, slot: stopped, movedTo };
}
