import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import {
  downloadFromColab,
  execOnColab,
  startColabJob,
  type ColabExecResult,
  type ColabJobInfo,
  type ColabTransferResult,
} from './compute';
import {
  assertValidColabSessionName,
  buildColabProcessEnv,
  execFileAsync,
  resolveColabSshTransport,
  runColabSshCommand,
  shellQuote,
} from './ssh';
import { resolveColabComputeTarget } from './work-slot';

/**
 * Colab açıkken yapay zekâların komutlarını (test, derleme, kurulum, betik, arama) Mac/Huawei
 * yerine Colab'da çalıştırabilmesi için projeyi Colab'a eşitler. Yalnızca değişen dosyalar
 * gönderilir; git'in yok saydığı klasörler (node_modules, build çıktıları) hiç gönderilmez,
 * Colab'da kurulan bağımlılıklar da eşitlemeler arasında korunur.
 */

export const COLAB_PROJECTS_DIR = '/content/projects';
const SYNC_TOKEN_FILE = '.sovra-sync-token';
const MAX_SYNC_BYTES = 2 * 1024 * 1024 * 1024;
const DELETE_BATCH = 400;

interface ProjectSyncState {
  token: string;
  /** göreli yol -> "boyut:değişiklikZamanı" */
  files: Map<string, string>;
}

const syncStates = new Map<string, ProjectSyncState>();
const syncQueues = new Map<string, Promise<unknown>>();

export interface ColabProjectSyncResult {
  localDir: string;
  remoteDir: string;
  fullSync: boolean;
  uploadedFiles: number;
  deletedFiles: number;
  uploadedBytes: number;
  durationMs: number;
}

export function resolveColabProjectDir(localDir: string): string {
  const abs = resolve(localDir);
  const hash = createHash('sha1').update(abs).digest('hex').slice(0, 8);
  const name =
    basename(abs)
      .replace(/[^A-Za-z0-9._-]/g, '_')
      .slice(0, 40) || 'project';
  return `${COLAB_PROJECTS_DIR}/${name}-${hash}`;
}

/** İndirilecek göreli yolun proje klasörünün dışına çıkmadığını doğrular. */
export function normalizeProjectRelativePath(rel: string): string {
  const trimmed = rel.trim();
  if (!trimmed || isAbsolute(trimmed)) {
    throw new Error(`Geçersiz göreli yol: ${JSON.stringify(rel)}`);
  }
  const cleaned = normalize(trimmed).split(sep).join('/');
  if (cleaned === '..' || cleaned.startsWith('../') || cleaned.includes('/../')) {
    throw new Error(`Proje klasörünün dışına çıkan yol kullanılamaz: ${JSON.stringify(rel)}`);
  }
  return cleaned.replace(/^\.\//, '');
}

async function listProjectFiles(localDir: string): Promise<string[]> {
  const git = await execFileAsync(
    'git',
    ['-C', localDir, 'ls-files', '-co', '--exclude-standard', '-z'],
    { timeoutMs: 60_000 }
  ).catch(() => ({ code: 1, stdout: '', stderr: '' }));
  if (git.code === 0) {
    return Array.from(new Set(git.stdout.split('\0').filter(Boolean)));
  }
  // Git deposu değilse bağımlılık ve sürüm klasörlerini dışarıda bırakarak tüm dosyalar.
  const found = await execFileAsync(
    'find',
    [
      localDir,
      '(',
      '-name',
      'node_modules',
      '-o',
      '-name',
      '.git',
      '-o',
      '-name',
      '.venv',
      '-o',
      '-name',
      '__pycache__',
      ')',
      '-prune',
      '-o',
      '-type',
      'f',
      '-print0',
    ],
    { timeoutMs: 60_000 }
  );
  if (found.code !== 0) {
    throw new Error(`Proje dosyaları listelenemedi: ${found.stderr.trim()}`);
  }
  const prefix = localDir.endsWith('/') ? localDir : `${localDir}/`;
  return found.stdout
    .split('\0')
    .filter((entry) => entry.startsWith(prefix))
    .map((entry) => entry.slice(prefix.length));
}

function fileSignature(localDir: string, rel: string): { sig: string; size: number } | null {
  try {
    const st = lstatSync(join(localDir, rel));
    if (!st.isFile() && !st.isSymbolicLink()) return null;
    return { sig: `${st.size}:${Math.round(st.mtimeMs)}`, size: st.size };
  } catch {
    // git'te kayıtlı ama diskte silinmiş dosya.
    return null;
  }
}

function streamFilesToColab(
  colabBin: string,
  session: string,
  localDir: string,
  files: string[],
  remoteDir: string
): Promise<{ code: number; stderr: string }> {
  return (async () => {
    // macOS tar'ının ek başlıkları GNU tar'da uyarı üretir; bunları sustur.
    const remoteCmd = `mkdir -p ${shellQuote(remoteDir)} && tar --warning=no-unknown-keyword -xzf - -C ${shellQuote(remoteDir)}`;
    const transport = await resolveColabSshTransport(colabBin, session, remoteCmd);
    return await new Promise<{ code: number; stderr: string }>((resolvePromise, reject) => {
      let stderr = '';
      let settled = false;
      const finish = (code: number) => {
        if (settled) return;
        settled = true;
        resolvePromise({ code, stderr });
      };
      const tarProc = spawn('tar', ['-czf', '-', '--null', '-T', '-'], {
        cwd: localDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        // macOS'un "._" meta dosyalarını arşive koyma.
        env: { ...buildColabProcessEnv(), COPYFILE_DISABLE: '1' },
      });
      const sshProc = spawn('ssh', transport.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: buildColabProcessEnv(),
      });
      tarProc.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      sshProc.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      sshProc.stdin.on('error', () => undefined);
      tarProc.stdout.pipe(sshProc.stdin);
      tarProc.on('error', (err) => {
        if (settled) return;
        settled = true;
        sshProc.kill('SIGTERM');
        reject(err);
      });
      sshProc.on('error', (err) => {
        if (settled) return;
        settled = true;
        tarProc.kill('SIGTERM');
        reject(err);
      });
      let tarCode: number | null = null;
      tarProc.on('close', (code) => {
        tarCode = code ?? 1;
      });
      sshProc.on('close', (code) => {
        const sshCode = code ?? 1;
        finish(sshCode !== 0 ? sshCode : tarCode && tarCode !== 0 ? tarCode : 0);
      });
      tarProc.stdin.on('error', () => undefined);
      tarProc.stdin.end(`${files.join('\0')}\0`);
    });
  })();
}

async function syncProjectOnce(
  localDir: string,
  session: string,
  colabBin: string
): Promise<ColabProjectSyncResult> {
  const startedAt = Date.now();
  const remoteDir = resolveColabProjectDir(localDir);

  const tokenRes = await runColabSshCommand(colabBin, session, [
    `cat ${shellQuote(`${remoteDir}/${SYNC_TOKEN_FILE}`)} 2>/dev/null || true`,
  ]);
  if (tokenRes.code !== 0) {
    throw new Error(
      `Colab'a ulaşılamadı: ${(tokenRes.stderr || tokenRes.stdout).trim() || 'bağlantı hatası'}`
    );
  }
  const remoteToken = tokenRes.stdout.trim();
  const previous = syncStates.get(localDir);
  // Makine değiştiyse ya da ilk kez eşitleniyorsa her şeyi gönder.
  const fullSync = !previous || !remoteToken || previous.token !== remoteToken;
  const prevFiles = fullSync ? new Map<string, string>() : previous.files;

  const current = new Map<string, string>();
  const changed: string[] = [];
  let uploadBytes = 0;
  for (const rel of await listProjectFiles(localDir)) {
    const info = fileSignature(localDir, rel);
    if (!info) continue;
    current.set(rel, info.sig);
    if (prevFiles.get(rel) !== info.sig) {
      changed.push(rel);
      uploadBytes += info.size;
    }
  }
  if (uploadBytes > MAX_SYNC_BYTES) {
    throw new Error(
      `Gönderilecek proje dosyaları çok büyük (${Math.round(uploadBytes / 1024 / 1024)} MB). Büyük veri dosyalarını colab_upload ile ayrıca gönderin.`
    );
  }
  const deleted = fullSync ? [] : [...prevFiles.keys()].filter((rel) => !current.has(rel));

  if (changed.length > 0) {
    const up = await streamFilesToColab(colabBin, session, localDir, changed, remoteDir);
    if (up.code !== 0) {
      throw new Error(`Proje Colab'a gönderilemedi: ${up.stderr.trim().slice(-600)}`);
    }
  }

  const token = fullSync ? randomBytes(12).toString('hex') : previous.token;
  const tailScript: string[] = [`mkdir -p ${shellQuote(remoteDir)}`, `cd ${shellQuote(remoteDir)}`];
  for (let i = 0; i < deleted.length; i += DELETE_BATCH) {
    tailScript.push(
      `rm -f -- ${deleted
        .slice(i, i + DELETE_BATCH)
        .map(shellQuote)
        .join(' ')}`
    );
  }
  if (fullSync) tailScript.push(`printf '%s' ${shellQuote(token)} > ${SYNC_TOKEN_FILE}`);
  if (deleted.length > 0 || fullSync) {
    const tailRes = await runColabSshCommand(colabBin, session, ['bash'], {
      input: `${tailScript.join('\n')}\n`,
      timeoutMs: 60_000,
    });
    if (tailRes.code !== 0) {
      throw new Error(`Colab'daki proje güncellenemedi: ${tailRes.stderr.trim().slice(-400)}`);
    }
  }

  syncStates.set(localDir, { token, files: current });
  return {
    localDir,
    remoteDir,
    fullSync,
    uploadedFiles: changed.length,
    deletedFiles: deleted.length,
    uploadedBytes: uploadBytes,
    durationMs: Date.now() - startedAt,
  };
}

/** Projeyi Colab'a eşitler; aynı klasör için eşitlemeler sırayla yapılır. */
export async function syncProjectToColab(options: {
  localDir: string;
  session?: string;
}): Promise<ColabProjectSyncResult> {
  if (!options.localDir || !isAbsolute(options.localDir)) {
    throw new Error('"local_dir" mutlak bir klasör yolu olmalı (çalıştığın proje klasörü).');
  }
  const localDir = resolve(options.localDir);
  if (!existsSync(localDir) || !statSync(localDir).isDirectory()) {
    throw new Error(
      `Klasör bu bilgisayarda bulunamadı: ${localDir}. Proje başka bir makinedeyse colab_upload kullanın.`
    );
  }
  const target = resolveColabComputeTarget(options.session);
  const session = assertValidColabSessionName(target.session);
  const prev = syncQueues.get(localDir) ?? Promise.resolve();
  const run = prev
    .catch(() => undefined)
    .then(() => syncProjectOnce(localDir, session, target.colabBin));
  syncQueues.set(localDir, run);
  try {
    return await run;
  } finally {
    if (syncQueues.get(localDir) === run) syncQueues.delete(localDir);
  }
}

export interface ColabProjectRunOptions {
  localDir: string;
  command: string;
  timeoutSec?: number;
  env?: Record<string, string>;
  background?: boolean;
  label?: string;
  /** Çalıştırma sonrası Mac'e geri getirilecek proje içi göreli yollar. */
  download?: string[];
  session?: string;
}

export interface ColabProjectRunResult {
  sync: ColabProjectSyncResult;
  result?: ColabExecResult;
  job?: ColabJobInfo;
  downloads?: Array<{ path: string; ok: boolean; error?: string } & Partial<ColabTransferResult>>;
}

/** Projeyi eşitleyip komutu Colab'daki kopyasında çalıştırır. */
export async function runProjectOnColab(
  options: ColabProjectRunOptions
): Promise<ColabProjectRunResult> {
  const downloads = (options.download ?? []).map(normalizeProjectRelativePath);
  const sync = await syncProjectToColab({
    localDir: options.localDir,
    ...(options.session ? { session: options.session } : {}),
  });

  if (options.background) {
    const job = await startColabJob({
      command: options.command,
      cwd: sync.remoteDir,
      localDir: sync.localDir,
      ...(options.env ? { env: options.env } : {}),
      ...(options.label ? { label: options.label } : {}),
      ...(options.session ? { session: options.session } : {}),
    });
    return { sync, job };
  }

  const result = await execOnColab({
    command: options.command,
    cwd: sync.remoteDir,
    ...(options.env ? { env: options.env } : {}),
    ...(options.timeoutSec !== undefined ? { timeoutSec: options.timeoutSec } : {}),
    ...(options.session ? { session: options.session } : {}),
  });

  if (downloads.length === 0) return { sync, result };
  const fetched: NonNullable<ColabProjectRunResult['downloads']> = [];
  for (const rel of downloads) {
    try {
      const res = await downloadFromColab({
        remotePath: `${sync.remoteDir}/${rel}`,
        localPath: join(sync.localDir, rel),
        ...(options.session ? { session: options.session } : {}),
      });
      fetched.push({ path: rel, ...res, ok: res.ok });
    } catch (error) {
      fetched.push({
        path: rel,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { sync, result, downloads: fetched };
}
