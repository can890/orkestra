import { randomUUID } from 'node:crypto';
import type { MacProjectResult } from '@orkestra/plugins/agents';

type Job = {
  jobId: string;
  name: string;
  session: 'mac';
  startedAt: number;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  finishedAt?: number;
  exitCode?: number;
  logTail?: string;
  downloads?: MacProjectResult['downloads'];
};
type Entry = { owner: string; job: Job; controller: AbortController };

// Yerel işlerin kayıtları yalnızca onları başlatan SSH sohbetinden görülebilir.
export class ColabMacJobs {
  private readonly jobs = new Map<string, Entry>();
  private readonly active = new Set<AbortController>();

  get running() {
    return this.active.size;
  }

  run(
    task: (signal: AbortSignal) => Promise<MacProjectResult>,
    controller = new AbortController()
  ) {
    this.active.add(controller);
    return Promise.resolve()
      .then(() => task(controller.signal))
      .finally(() => this.active.delete(controller));
  }

  start(
    owner: string,
    label: string | undefined,
    task: (signal: AbortSignal) => Promise<MacProjectResult>
  ) {
    const job: Job = {
      jobId: 'mac-' + randomUUID(),
      name: label || 'Mac',
      session: 'mac',
      startedAt: Date.now(),
      status: 'running',
    };
    const controller = new AbortController();
    this.jobs.set(job.jobId, { owner, job, controller });
    void this.run(task, controller)
      .then(({ result, downloads }) => {
        job.status = controller.signal.aborted ? 'cancelled' : result.ok ? 'completed' : 'failed';
        job.exitCode = result.exitCode;
        job.logTail = (result.stdout + '\n' + result.stderr).trim().slice(-32768);
        job.downloads = downloads;
      })
      .catch((error: unknown) => {
        job.status = controller.signal.aborted ? 'cancelled' : 'failed';
        job.logTail = error instanceof Error ? error.message : 'Mac işlemi tamamlanamadı.';
      })
      .finally(() => {
        job.finishedAt = Date.now();
        for (const [id, entry] of this.jobs) {
          if (this.jobs.size <= 64) break;
          if (entry.job.status !== 'running') this.jobs.delete(id);
        }
      });
    return { ...job };
  }

  status(owner: string, jobId?: string, tailLines = 80) {
    const owned = [...this.jobs.values()].filter((j) => j.owner === owner);
    const jobs = owned
      .filter((j) => !jobId || j.job.jobId === jobId)
      .map(({ job }) => ({
        ...job,
        logTail: job.logTail?.split('\n').slice(-tailLines).join('\n'),
      }));
    return {
      job: jobId ? (jobs[0] ?? null) : null,
      jobs,
      activeCount: owned.filter((j) => j.job.status === 'running').length,
    };
  }

  stop(owner: string, jobId: string) {
    const entry = this.jobs.get(jobId);
    if (!entry || entry.owner !== owner || entry.job.status !== 'running')
      return { jobId, stopped: false };
    entry.controller.abort();
    return { jobId, stopped: true };
  }

  dispose() {
    for (const controller of this.active) controller.abort();
    this.jobs.clear();
  }
}

// Cihazı, kaynak alandaki kalıcı dosyaları veya canlı hizmetleri değiştiren işlemler
// geçici bir kopyada anlamsızdır. Bu sınıflandırma erişim izni yerine geçmez.
export function needsSourceComputer(command: string): boolean {
  return (
    /(?:^|[;&|\n]\s*)\s*(?:git|hg|svn|rg|grep|find|ls|stat|cat|head|tail|cd\s+\/|pwd|hostname|uname|systemctl|service|journalctl|sudo|ssh|rsync|scp|apt|apt-get|dnf|docker|kubectl|mount|umount|chmod|chown|mv|cp|rm|mkdir|touch|tee|curl|wget|nano|vim|source)\b/i.test(
      command
    ) ||
    /\b(?:pnpm|npm|yarn|bun|pip3?|uv)\s+(?:install|i|ci|add|remove|update|sync|dev|start|serve|publish)\b/i.test(
      command
    ) ||
    /(?:^|\s)(?:--fix|--write|--watch|--serve)(?=\s|$)|(?:^|[\s=])\/(?:home|proc|sys|dev|run|etc)\//.test(
      command
    )
  );
}
