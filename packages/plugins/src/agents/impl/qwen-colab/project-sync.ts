import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { basename, isAbsolute, join, normalize, posix, resolve, sep } from 'node:path';
import {
  bootstrapBurstProjectDepsIfNeeded,
  resolveAutoScaledColabTarget,
} from './autoscaler';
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
  subscribeColabSshMasterExit,
} from './ssh';
import { ensureColabToolbox } from './toolbox';
import { resolveColabComputeTarget } from './work-slot';

/**
 * Colab açıkken yapay zekâların komutlarını (test, derleme, kurulum, betik, arama) Mac/Huawei
 * yerine Colab'da çalıştırabilmesi için projeyi Colab'a eşitler. Yalnızca değişen dosyalar
 * gönderilir; git'in yok saydığı klasörler (node_modules, build çıktıları) hiç gönderilmez,
 * Colab'da kurulan bağımlılıklar da eşitlemeler arasında korunur.
 *
 * Proje bu Mac'te değil de SSH ile bağlı başka bir makinedeyse (ör. Huawei) `host` verilir:
 * dosyalar o makinede tar'lanıp bu uygulama üzerinden doğrudan Colab'a akıtılır.
 */

export const COLAB_PROJECTS_DIR = '/content/projects';
const SYNC_TOKEN_FILE = '.sovra-sync-token';
const MAX_SYNC_BYTES = 2 * 1024 * 1024 * 1024;
const DELETE_BATCH = 400;
const REMOTE_LIST_MAX_BYTES = 256 * 1024 * 1024;
const LSTAT_CONCURRENCY = 64;
/** Yakın zamanda doğrulanmış eşitlemede belirteç önbelleği süresi (SSH kapanınca anında temizlenir). */
export const SYNC_TOKEN_FRESH_MS = 45_000;
/** İyimser artımlı yüklemede uzak belirteç uyuşmazsa (VM sıfırlanmışsa) dönülen çıkış kodu. */
export const SYNC_TOKEN_MISMATCH_EXIT_CODE = 86;

interface ProjectSyncState {
  token: string;
  /** göreli yol -> "boyut:değişiklikZamanı" */
  files: Map<string, string>;
  verifiedAt: number;
}

const syncStates = new Map<string, ProjectSyncState>();
const activeSyncs = new Map<string, Promise<ColabProjectSyncResult>>();
const pendingFollowerSyncs = new Map<string, Promise<ColabProjectSyncResult>>();

/** Belirli bir Colab oturumunun (veya tümünün) proje eşitleme belirteç önbelleğini temizler. */
export function invalidateProjectSyncSession(session?: string): void {
  if (!session) {
    syncStates.clear();
    return;
  }
  for (const key of syncStates.keys()) {
    const parts = key.split('\u0000');
    if (parts[1] === session) {
      syncStates.delete(key);
    }
  }
}

// Ana SSH bağlantısı kopar veya kapatılırsa o oturumun belirteç önbelleğini anında sıfırla.
subscribeColabSshMasterExit((session) => {
  invalidateProjectSyncSession(session);
});

/** Testler için proje eşitleme önbelleğini ve kuyruklarını temizler. */
export function resetProjectSyncState(): void {
  syncStates.clear();
  activeSyncs.clear();
  pendingFollowerSyncs.clear();
}

export interface UploadFilesOptions {
  expectedToken?: string;
}

export interface ProjectSyncDeps {
  runSsh?: typeof runColabSshCommand;
  uploadFiles?: (
    colabBin: string,
    session: string,
    source: SyncSource,
    files: string[],
    options?: UploadFilesOptions
  ) => Promise<{ code: number; stderr: string }>;
  resolveTarget?: typeof resolveColabComputeTarget;
  resolveSource?: (localDir: string, host?: ColabRemoteProjectHost) => Promise<SyncSource>;
  now?: () => number;
}

export interface ColabProjectSyncResult {
  localDir: string;
  remoteDir: string;
  fullSync: boolean;
  uploadedFiles: number;
  deletedFiles: number;
  uploadedBytes: number;
  durationMs: number;
  /** Proje başka bir makinedeyse onun adı (ör. "huawei"). */
  host?: string;
}

/** Bir makinede başlatılmış, girdisi ve çıktısı akış olan süreç. */
export interface ColabHostProcess {
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  /** Süreç bitince çıkış kodu ve hata çıktısı; hiçbir zaman reddedilmez. */
  readonly done: Promise<{ code: number; stderr: string }>;
  kill(): void;
}

/** Projenin durduğu, SSH ile bağlı başka makine (ör. Huawei). */
export interface ColabRemoteProjectHost {
  /** Eşitleme durumunu makineye göre ayıran kimlik (ör. "ssh:<bağlantı>"). */
  readonly id: string;
  /** Kullanıcıya ve ajana gösterilen ad. */
  readonly label: string;
  /** Kısa komut çalıştırır; çıktıyı metin olarak verir. */
  exec(
    command: string,
    options?: { timeoutMs?: number; maxStdoutBytes?: number }
  ): Promise<{ code: number; stdout: string; stderr: string }>;
  /** Uzun süren, akışlı komut başlatır (tar gibi). */
  spawn(command: string): Promise<ColabHostProcess>;
}

export function resolveColabProjectDir(localDir: string, hostId?: string): string {
  const abs = hostId ? posix.resolve(localDir) : resolve(localDir);
  // Mac'teki projelerin Colab kopyası eskisi gibi kalır; diğer makinelerinkiler ayrı tutulur.
  const hash = createHash('sha1')
    .update(hostId ? `${hostId}\u0000${abs}` : abs)
    .digest('hex')
    .slice(0, 8);
  const name =
    (hostId ? posix.basename(abs) : basename(abs)).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40) ||
    'project';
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

async function fileSignatureAsync(
  localDir: string,
  rel: string
): Promise<{ rel: string; sig: string; size: number } | null> {
  try {
    const st = await lstat(join(localDir, rel));
    if (!st.isFile() && !st.isSymbolicLink()) return null;
    return { rel, sig: `${st.size}:${Math.round(st.mtimeMs)}`, size: st.size };
  } catch {
    // git'te kayıtlı ama diskte silinmiş dosya.
    return null;
  }
}

/**
 * Uzak makinede proje dosyalarını "boyut:mtime<TAB>yol" kayıtları olarak (NUL ayrılmış) listeleyen
 * komut. Git deposundaysa git'in gördüğü dosyalar, değilse bağımlılık klasörleri hariç tüm dosyalar.
 */
export function buildRemoteListCommand(dir: string): string {
  return [
    `cd ${shellQuote(dir)} || exit 3`,
    '{ if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then git ls-files -co --exclude-standard -z;',
    'else find . \\( -name node_modules -o -name .git -o -name .venv -o -name __pycache__ \\) -prune -o -type f -print0; fi; } |',
    `perl -0 -ne 'chomp; s{^\\./}{}; next unless length; my @s = lstat($_); next unless @s; next unless (-f _ || -l _); print "$s[7]:$s[9]\\t$_\\0";'`,
  ].join('\n');
}

/** `buildRemoteListCommand` çıktısını ayrıştırır. */
export function parseRemoteFileList(
  stdout: string
): Array<{ rel: string; sig: string; size: number }> {
  const seen = new Set<string>();
  const out: Array<{ rel: string; sig: string; size: number }> = [];
  for (const record of stdout.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab <= 0) continue;
    const sig = record.slice(0, tab);
    const rel = record.slice(tab + 1);
    if (!rel || seen.has(rel)) continue;
    const size = Number(sig.split(':')[0]);
    if (!Number.isFinite(size)) continue;
    seen.add(rel);
    out.push({ rel, sig, size });
  }
  return out;
}

function wrapChildProcess(child: ChildProcess): ColabHostProcess {
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  child.stdin?.on('error', () => undefined);
  const done = new Promise<{ code: number; stderr: string }>((resolvePromise) => {
    child.on('error', (err) => resolvePromise({ code: 1, stderr: `${stderr}${String(err)}` }));
    child.on('close', (code) => resolvePromise({ code: code ?? 1, stderr }));
  });
  return {
    stdin: child.stdin!,
    stdout: child.stdout!,
    done,
    kill: () => {
      child.kill('SIGTERM');
    },
  };
}

/** Colab'da komutu tek SSH ana bağlantısı üzerinden akışlı çalıştırır. */
async function spawnOnColab(
  colabBin: string,
  session: string,
  remoteCmd: string
): Promise<ColabHostProcess> {
  const transport = await resolveColabSshTransport(colabBin, session, remoteCmd);
  return wrapChildProcess(
    spawn('ssh', transport.args, { stdio: ['pipe', 'pipe', 'pipe'], env: buildColabProcessEnv() })
  );
}

/**
 * Üreticinin çıktısını tüketicinin girdisine aktarır; ikisi de bitince sonuç döner. Biri hata
 * verirse diğeri durdurulur. Aktarılan bayt sayısı da raporlanır.
 */
async function pipeHostProcesses(
  producer: ColabHostProcess,
  consumer: ColabHostProcess
): Promise<{ code: number; stderr: string; bytes: number }> {
  let bytes = 0;
  producer.stdout.on('data', (chunk: Buffer | string) => {
    bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
  });
  consumer.stdin.on('error', () => undefined);
  producer.stdout.pipe(consumer.stdin);
  const [prod, cons] = await Promise.all([
    producer.done.then((res) => {
      if (res.code !== 0) consumer.kill();
      return res;
    }),
    consumer.done.then((res) => {
      if (res.code !== 0) producer.kill();
      return res;
    }),
  ]);
  const stderr = [prod.stderr, cons.stderr]
    .map((s) => s.trim())
    .filter(Boolean)
    .join('\n');
  return { code: cons.code !== 0 ? cons.code : prod.code, stderr, bytes };
}

/** Eşitlenecek projenin kaynağı: bu Mac ya da uzak makine. */
interface SyncSource {
  key: string;
  dir: string;
  remoteDir: string;
  hostLabel?: string;
  list(): Promise<Array<{ rel: string; sig: string; size: number }>>;
  /** Verilen göreli yolları gzip'li tar olarak üreten süreç. */
  openTar(files: string[]): Promise<ColabHostProcess>;
}

function localSyncSource(localDir: string): SyncSource {
  return {
    key: localDir,
    dir: localDir,
    remoteDir: resolveColabProjectDir(localDir),
    list: async () => {
      const files = await listProjectFiles(localDir);
      const out: Array<{ rel: string; sig: string; size: number }> = [];
      for (let i = 0; i < files.length; i += LSTAT_CONCURRENCY) {
        const batch = files.slice(i, i + LSTAT_CONCURRENCY);
        const results = await Promise.all(batch.map((rel) => fileSignatureAsync(localDir, rel)));
        for (const info of results) {
          if (info) out.push(info);
        }
      }
      return out;
    },
    openTar: async (files) => {
      const proc = wrapChildProcess(
        spawn('tar', ['-czf', '-', '--null', '-T', '-'], {
          cwd: localDir,
          stdio: ['pipe', 'pipe', 'pipe'],
          // macOS'un "._" meta dosyalarını arşive koyma.
          env: { ...buildColabProcessEnv(), COPYFILE_DISABLE: '1' },
        })
      );
      proc.stdin.end(`${files.join('\0')}\0`);
      return proc;
    },
  };
}

function remoteSyncSource(host: ColabRemoteProjectHost, dir: string): SyncSource {
  return {
    key: `${host.id}\u0000${dir}`,
    dir,
    remoteDir: resolveColabProjectDir(dir, host.id),
    hostLabel: host.label,
    list: async () => {
      const res = await host.exec(buildRemoteListCommand(dir), {
        timeoutMs: 120_000,
        maxStdoutBytes: REMOTE_LIST_MAX_BYTES,
      });
      if (res.code === 3) {
        throw new Error(`Klasör ${host.label} makinesinde bulunamadı: ${dir}`);
      }
      if (res.code !== 0) {
        throw new Error(
          `Proje dosyaları ${host.label} makinesinde listelenemedi: ${(res.stderr || res.stdout).trim().slice(-400)}`
        );
      }
      return parseRemoteFileList(res.stdout);
    },
    openTar: async (files) => {
      const proc = await host.spawn(`cd ${shellQuote(dir)} && tar -czf - --null -T -`);
      proc.stdin.end(`${files.join('\0')}\0`);
      return proc;
    },
  };
}

/** Uzak tar açma komutunu üretir; `expectedToken` verilirse tek SSH turunda belirteci de doğrular. */
export function buildStreamExtractCommand(remoteDir: string, expectedToken?: string): string {
  const remoteDirQ = shellQuote(remoteDir);
  if (expectedToken) {
    const tokenFileQ = shellQuote(`${remoteDir}/${SYNC_TOKEN_FILE}`);
    return `if [ "$(cat ${tokenFileQ} 2>/dev/null)" = ${shellQuote(expectedToken)} ]; then tar --warning=no-unknown-keyword -xzf - -C ${remoteDirQ}; else exit ${SYNC_TOKEN_MISMATCH_EXIT_CODE}; fi`;
  }
  return `mkdir -p ${remoteDirQ} && tar --warning=no-unknown-keyword -xzf - -C ${remoteDirQ}`;
}

async function streamFilesToColab(
  colabBin: string,
  session: string,
  source: SyncSource,
  files: string[],
  options?: UploadFilesOptions
): Promise<{ code: number; stderr: string }> {
  // macOS tar'ının ek başlıkları GNU tar'da uyarı üretir; bunları sustur.
  const remoteCmd = buildStreamExtractCommand(source.remoteDir, options?.expectedToken);
  const consumer = await spawnOnColab(colabBin, session, remoteCmd);
  let producer: ColabHostProcess;
  try {
    producer = await source.openTar(files);
  } catch (error) {
    consumer.kill();
    throw error;
  }
  return pipeHostProcesses(producer, consumer);
}

// Aynı kural hem yerel hem SSH projelerinin tam ve artımlı eşitlemesinde uygulanır.
function maySyncProjectFile({ rel }: { rel: string }): boolean {
  return !/(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.kube)(?:\/|$)|(?:^|\/)(?:\.env(?:\..*)?|auth\.json|credentials(?:\.json)?|\.npmrc|\.netrc|\.pypirc|id_(?:rsa|ed25519|ecdsa)|[^/]+\.(?:key|p12|pfx))$/i.test(
    rel
  );
}

/** Mac ve Colab aynı dosya seçimini kullanır. Özel dosyaları aktarmadan önce dışarıda bırak. */
export async function macSyncSource(host: ColabRemoteProjectHost, dir: string) {
  const source = remoteSyncSource(host, dir);
  const files = (await source.list())
    .filter(maySyncProjectFile)
    .filter(
      ({ rel }) =>
        !/(?:^|\/)(?:node_modules|\.git|\.venv|\.config|\.envrc|\.docker|\.pki|\.cache|\.locals?)(?:\/|$)|\.(?:pem|kdbx|jks|keystore)$/i.test(
          rel
        )
    );
  return { files, open: () => source.openTar(files.map((file) => file.rel)) };
}

async function syncProjectOnce(
  source: SyncSource,
  session: string,
  colabBin: string,
  stateKey: string,
  deps: ProjectSyncDeps = {}
): Promise<ColabProjectSyncResult> {
  const now = deps.now ?? Date.now;
  const runSsh = deps.runSsh ?? runColabSshCommand;
  const uploadFiles = deps.uploadFiles ?? streamFilesToColab;
  const startedAt = now();
  const remoteDir = source.remoteDir;

  const readRemoteToken = async (): Promise<string> => {
    const tokenRes = await runSsh(colabBin, session, [
      `cat ${shellQuote(`${remoteDir}/${SYNC_TOKEN_FILE}`)} 2>/dev/null || true`,
    ]);
    if (tokenRes.code !== 0) {
      throw new Error(
        `Colab'a ulaşılamadı: ${(tokenRes.stderr || tokenRes.stdout).trim() || 'bağlantı hatası'}`
      );
    }
    return tokenRes.stdout.trim();
  };

  const previous = syncStates.get(stateKey);
  const tokenFresh = Boolean(previous && now() - previous.verifiedAt < SYNC_TOKEN_FRESH_MS);

  let listed: Array<{ rel: string; sig: string; size: number }>;
  let remoteToken: string;

  if (tokenFresh && previous) {
    // Taze belirteç penceresinde önce yerel farka bak: değişiklik yoksa 0 SSH, varsa tek turda
    // iyimser belirteç doğrulamalı yükleme yap (uyuşmazsa exit 86 ile tam eşitlemeye düş).
    listed = (await source.list()).filter(maySyncProjectFile);
    const current = new Map<string, string>();
    const changed: string[] = [];
    let uploadBytes = 0;
    for (const info of listed) {
      current.set(info.rel, info.sig);
      if (previous.files.get(info.rel) !== info.sig) {
        changed.push(info.rel);
        uploadBytes += info.size;
      }
    }
    const deleted = [...previous.files.keys()].filter((rel) => !current.has(rel));

    if (changed.length === 0 && deleted.length === 0) {
      return {
        localDir: source.dir,
        remoteDir,
        fullSync: false,
        uploadedFiles: 0,
        deletedFiles: 0,
        uploadedBytes: 0,
        durationMs: now() - startedAt,
        ...(source.hostLabel ? { host: source.hostLabel } : {}),
      };
    }

    let tokenMismatch = false;
    if (changed.length > 0) {
      if (uploadBytes > MAX_SYNC_BYTES) {
        throw new Error(
          `Gönderilecek proje dosyaları çok büyük (${Math.round(uploadBytes / 1024 / 1024)} MB). Büyük veri dosyalarını colab_upload ile ayrıca gönderin.`
        );
      }
      const up = await uploadFiles(colabBin, session, source, changed, {
        expectedToken: previous.token,
      });
      if (up.code === SYNC_TOKEN_MISMATCH_EXIT_CODE) {
        tokenMismatch = true;
      } else if (up.code !== 0) {
        throw new Error(`Proje Colab'a gönderilemedi: ${up.stderr.trim().slice(-600)}`);
      }
    }

    if (!tokenMismatch) {
      if (deleted.length > 0) {
        const deleteLines: string[] = [`cd ${shellQuote(remoteDir)}`];
        for (let i = 0; i < deleted.length; i += DELETE_BATCH) {
          deleteLines.push(
            `rm -f -- ${deleted
              .slice(i, i + DELETE_BATCH)
              .map(shellQuote)
              .join(' ')}`
          );
        }
        const script =
          changed.length === 0
            ? [
                `if [ "$(cat ${shellQuote(`${remoteDir}/${SYNC_TOKEN_FILE}`)} 2>/dev/null)" = ${shellQuote(previous.token)} ]; then`,
                ...deleteLines.map((line) => `  ${line}`),
                'else',
                `  exit ${SYNC_TOKEN_MISMATCH_EXIT_CODE}`,
                'fi',
              ].join('\n')
            : deleteLines.join('\n');
        const tailRes = await runSsh(colabBin, session, ['bash'], {
          input: `${script}\n`,
          timeoutMs: 60_000,
        });
        if (tailRes.code === SYNC_TOKEN_MISMATCH_EXIT_CODE) {
          tokenMismatch = true;
        } else if (tailRes.code !== 0) {
          throw new Error(`Colab'daki proje güncellenemedi: ${tailRes.stderr.trim().slice(-400)}`);
        }
      }

      if (!tokenMismatch) {
        const finishedAt = now();
        syncStates.set(stateKey, { token: previous.token, files: current, verifiedAt: finishedAt });
        return {
          localDir: source.dir,
          remoteDir,
          fullSync: false,
          uploadedFiles: changed.length,
          deletedFiles: deleted.length,
          uploadedBytes: uploadBytes,
          durationMs: finishedAt - startedAt,
          ...(source.hostLabel ? { host: source.hostLabel } : {}),
        };
      }
    }

    // Uzak belirteç uyuşmadı (VM sıfırlanmış ya da klasör silinmiş); tam eşitlemeye düş.
    remoteToken = '';
  } else {
    // Uzak belirteç kontrolü ile yerel dosya taramasını paralel yap.
    [remoteToken, listed] = await Promise.all([readRemoteToken(), source.list()]);
    listed = listed.filter(maySyncProjectFile);
  }

  // Makine değiştiyse ya da ilk kez eşitleniyorsa her şeyi gönder.
  const fullSync = !previous || !remoteToken || previous.token !== remoteToken;
  const prevFiles = fullSync ? new Map<string, string>() : previous.files;

  const current = new Map<string, string>();
  const changed: string[] = [];
  let uploadBytes = 0;
  for (const info of listed) {
    current.set(info.rel, info.sig);
    if (prevFiles.get(info.rel) !== info.sig) {
      changed.push(info.rel);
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
    const up = await uploadFiles(colabBin, session, source, changed);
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
    const tailRes = await runSsh(colabBin, session, ['bash'], {
      input: `${tailScript.join('\n')}\n`,
      timeoutMs: 60_000,
    });
    if (tailRes.code !== 0) {
      throw new Error(`Colab'daki proje güncellenemedi: ${tailRes.stderr.trim().slice(-400)}`);
    }
  }

  const finishedAt = now();
  syncStates.set(stateKey, { token, files: current, verifiedAt: finishedAt });
  return {
    localDir: source.dir,
    remoteDir,
    fullSync,
    uploadedFiles: changed.length,
    deletedFiles: deleted.length,
    uploadedBytes: uploadBytes,
    durationMs: finishedAt - startedAt,
    ...(source.hostLabel ? { host: source.hostLabel } : {}),
  };
}

async function resolveSyncSource(
  localDir: string,
  host?: ColabRemoteProjectHost
): Promise<SyncSource> {
  if (!localDir || !(host ? posix.isAbsolute(localDir) : isAbsolute(localDir))) {
    throw new Error('"local_dir" mutlak bir klasör yolu olmalı (çalıştığın proje klasörü).');
  }
  if (host) {
    const dir = posix.resolve(localDir);
    return remoteSyncSource(host, dir);
  }
  const dir = resolve(localDir);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(
      `Klasör bu bilgisayarda bulunamadı: ${dir}. Proje başka bir makinedeyse colab_upload kullanın.`
    );
  }
  return localSyncSource(dir);
}

/**
 * Projeyi Colab'a eşitler. Farklı çalışma alanlarına eşitlemeler tamamen paralel yürür; aynı
 * çalışma alanına aynı anda gelen birden çok çağrı tek bir ortak doğrulama adımında birleşir
 * (N çağrı arka arkaya sıraya girmez).
 */
export async function syncProjectToColab(options: {
  localDir: string;
  session?: string;
  /** Proje bu Mac'te değilse bulunduğu makine. */
  host?: ColabRemoteProjectHost;
  deps?: ProjectSyncDeps;
}): Promise<ColabProjectSyncResult> {
  const deps = options.deps ?? {};
  const resolveSource = deps.resolveSource ?? resolveSyncSource;
  const resolveTarget = deps.resolveTarget ?? resolveColabComputeTarget;
  const source = await resolveSource(options.localDir, options.host);
  const target = resolveTarget(options.session);
  const session = assertValidColabSessionName(target.session);
  const stateKey = `${target.colabBin}\u0000${session}\u0000${source.key}`;

  const running = activeSyncs.get(stateKey);
  if (!running) {
    const task = syncProjectOnce(source, session, target.colabBin, stateKey, deps).finally(() => {
      if (activeSyncs.get(stateKey) === task) activeSyncs.delete(stateKey);
    });
    activeSyncs.set(stateKey, task);
    return await task;
  }

  const existingFollower = pendingFollowerSyncs.get(stateKey);
  if (existingFollower) {
    return await existingFollower;
  }

  const follower: Promise<ColabProjectSyncResult> = running
    .catch(() => undefined)
    .then(() => {
      if (pendingFollowerSyncs.get(stateKey) === follower) {
        pendingFollowerSyncs.delete(stateKey);
      }
      return syncProjectOnce(source, session, target.colabBin, stateKey, deps);
    })
    .finally(() => {
      if (activeSyncs.get(stateKey) === follower) activeSyncs.delete(stateKey);
      if (pendingFollowerSyncs.get(stateKey) === follower) pendingFollowerSyncs.delete(stateKey);
    });
  // activeSyncs hemen follower'a devredilir; eşzamanlı çağrılar arasında boşluk kalmaz.
  activeSyncs.set(stateKey, follower);
  pendingFollowerSyncs.set(stateKey, follower);
  return await follower;
}

/**
 * Ajan aracının hedeflediği çalışma alanı (verilmediyse varsayılan) için Colab araç kutusunu
 * hazırlar; ilk açılışta kurulum sürüyorsa bitmesini bekler. Hata fırlatmaz.
 */
export async function ensureColabToolboxForWorkspace(session?: string): Promise<boolean> {
  try {
    const target = resolveColabComputeTarget(session);
    return await ensureColabToolbox(target.colabBin, assertValidColabSessionName(target.session));
  } catch {
    return false;
  }
}

export interface ColabProjectRunOptions {
  localDir: string;
  command: string;
  timeoutSec?: number;
  env?: Record<string, string>;
  background?: boolean;
  label?: string;
  /** Çalıştırma sonrası projenin makinesine geri getirilecek proje içi göreli yollar. */
  download?: string[];
  session?: string;
  /** Proje bu Mac'te değilse bulunduğu makine (ör. Huawei). */
  host?: ColabRemoteProjectHost;
}

export interface ColabProjectRunResult {
  sync: ColabProjectSyncResult;
  result?: ColabExecResult;
  job?: ColabJobInfo;
  downloads?: Array<{ path: string; ok: boolean; error?: string } & Partial<ColabTransferResult>>;
}

/** Colab'daki proje kopyasından göreli yolları uzak makinedeki proje klasörüne geri getirir. */
async function downloadProjectPathToHost(
  host: ColabRemoteProjectHost,
  session: string | undefined,
  remoteDir: string,
  dir: string,
  rel: string
): Promise<{ ok: boolean; error?: string; bytesTransferred?: number; durationMs?: number }> {
  const startedAt = Date.now();
  const target = resolveColabComputeTarget(session);
  const colabSession = assertValidColabSessionName(target.session);
  const producer = await spawnOnColab(
    target.colabBin,
    colabSession,
    `cd ${shellQuote(remoteDir)} && tar -czf - -- ${shellQuote(rel)}`
  );
  let consumer: ColabHostProcess;
  try {
    consumer = await host.spawn(`mkdir -p ${shellQuote(dir)} && tar -xzf - -C ${shellQuote(dir)}`);
  } catch (error) {
    producer.kill();
    throw error;
  }
  const res = await pipeHostProcesses(producer, consumer);
  if (res.code !== 0) return { ok: false, error: res.stderr.slice(-400) || 'aktarım başarısız' };
  return { ok: true, bytesTransferred: res.bytes, durationMs: Date.now() - startedAt };
}

/** Projeyi eşitleyip komutu Colab'daki kopyasında çalıştırır. */
export async function runProjectOnColab(
  options: ColabProjectRunOptions
): Promise<ColabProjectRunResult> {
  const downloads = (options.download ?? []).map(normalizeProjectRelativePath);
  const routed = resolveAutoScaledColabTarget({
    explicitSession: options.session,
    command: options.command,
  });
  const effectiveSession = options.session ?? routed.session;
  const sync = await syncProjectToColab({
    localDir: options.localDir,
    ...(effectiveSession ? { session: effectiveSession } : {}),
    ...(options.host ? { host: options.host } : {}),
  });

  if (routed.autoScaledSlot) {
    const target = resolveColabComputeTarget(effectiveSession);
    await bootstrapBurstProjectDepsIfNeeded({
      session: target.session,
      remoteDir: sync.remoteDir,
      command: options.command,
      colabBin: target.colabBin,
    });
  }

  if (options.background) {
    const job = await startColabJob({
      command: options.command,
      cwd: sync.remoteDir,
      localDir: sync.localDir,
      ...(options.env ? { env: options.env } : {}),
      ...(options.label ? { label: options.label } : {}),
      ...(effectiveSession ? { session: effectiveSession } : {}),
    });
    return { sync, job };
  }

  const result = await execOnColab({
    command: options.command,
    cwd: sync.remoteDir,
    ...(options.env ? { env: options.env } : {}),
    ...(options.timeoutSec !== undefined ? { timeoutSec: options.timeoutSec } : {}),
    ...(effectiveSession ? { session: effectiveSession } : {}),
  });

  if (downloads.length === 0) return { sync, result };
  const fetched: NonNullable<ColabProjectRunResult['downloads']> = await Promise.all(
    downloads.map(async (rel) => {
      try {
        if (options.host) {
          const res = await downloadProjectPathToHost(
            options.host,
            effectiveSession,
            sync.remoteDir,
            sync.localDir,
            rel
          );
          return { path: rel, ...res };
        }
        const res = await downloadFromColab({
          remotePath: `${sync.remoteDir}/${rel}`,
          localPath: join(sync.localDir, rel),
          ...(effectiveSession ? { session: effectiveSession } : {}),
        });
        return { path: rel, ...res, ok: res.ok };
      } catch (error) {
        return {
          path: rel,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    })
  );
  return { sync, result, downloads: fetched };
}

/** Yolun klasör mü, dosya mı olduğunu soran kabuk komutu ("dir" / "file" / "none"). */
function pathKindCommand(path: string): string {
  const q = shellQuote(path);
  return `if [ -d ${q} ]; then echo dir; elif [ -e ${q} ]; then echo file; else echo none; fi`;
}

/** Uzak makinedeki bir dosyayı ya da klasörü Colab'a yükler (Mac üzerinden akıtılır). */
export async function uploadHostPathToColab(options: {
  host: ColabRemoteProjectHost;
  localPath: string;
  remotePath?: string;
  session?: string;
}): Promise<ColabTransferResult & { host: string }> {
  const { host } = options;
  if (!posix.isAbsolute(options.localPath)) {
    throw new Error('"local_path" mutlak bir yol olmalı.');
  }
  const localPath = posix.resolve(options.localPath);
  const kind = await host.exec(pathKindCommand(localPath), { timeoutMs: 20_000 });
  const what = kind.stdout.trim();
  if (kind.code !== 0 || (what !== 'dir' && what !== 'file')) {
    throw new Error(`Yüklenecek yol ${host.label} makinesinde bulunamadı: ${localPath}`);
  }
  const isDirectory = what === 'dir';
  const remotePath = options.remotePath?.trim() || `/content/work/${posix.basename(localPath)}`;
  const target = resolveColabComputeTarget(options.session);
  const session = assertValidColabSessionName(target.session);
  const startedAt = Date.now();
  const consumer = await spawnOnColab(
    target.colabBin,
    session,
    isDirectory
      ? `mkdir -p ${shellQuote(remotePath)} && tar --warning=no-unknown-keyword -xzf - -C ${shellQuote(remotePath)}`
      : `mkdir -p ${shellQuote(posix.dirname(remotePath))} && cat > ${shellQuote(remotePath)}`
  );
  let producer: ColabHostProcess;
  try {
    producer = await host.spawn(
      isDirectory ? `tar -czf - -C ${shellQuote(localPath)} .` : `cat ${shellQuote(localPath)}`
    );
  } catch (error) {
    consumer.kill();
    throw error;
  }
  const res = await pipeHostProcesses(producer, consumer);
  if (res.code !== 0) {
    throw new Error(`Colab'a yükleme başarısız: ${res.stderr.slice(-400) || 'aktarım hatası'}`);
  }
  return {
    ok: true,
    localPath,
    remotePath,
    isDirectory,
    bytesTransferred: res.bytes,
    durationMs: Date.now() - startedAt,
    host: host.label,
  };
}

/** Colab'daki bir dosyayı ya da klasörü uzak makineye indirir (Mac üzerinden akıtılır). */
export async function downloadColabPathToHost(options: {
  host: ColabRemoteProjectHost;
  remotePath: string;
  localPath: string;
  session?: string;
}): Promise<ColabTransferResult & { host: string }> {
  const { host } = options;
  if (!posix.isAbsolute(options.localPath)) {
    throw new Error('"local_path" mutlak bir yol olmalı.');
  }
  const localPath = posix.resolve(options.localPath);
  const remotePath = options.remotePath.trim();
  const target = resolveColabComputeTarget(options.session);
  const session = assertValidColabSessionName(target.session);
  const probe = await runColabSshCommand(target.colabBin, session, [pathKindCommand(remotePath)]);
  const what = probe.stdout.trim();
  if (probe.code !== 0 || (what !== 'dir' && what !== 'file')) {
    throw new Error(`Colab'da yol bulunamadı: ${remotePath}`);
  }
  const isDirectory = what === 'dir';
  const startedAt = Date.now();
  const producer = await spawnOnColab(
    target.colabBin,
    session,
    isDirectory ? `tar -czf - -C ${shellQuote(remotePath)} .` : `cat ${shellQuote(remotePath)}`
  );
  let consumer: ColabHostProcess;
  try {
    consumer = await host.spawn(
      isDirectory
        ? `mkdir -p ${shellQuote(localPath)} && tar -xzf - -C ${shellQuote(localPath)}`
        : `mkdir -p ${shellQuote(posix.dirname(localPath))} && cat > ${shellQuote(localPath)}`
    );
  } catch (error) {
    producer.kill();
    throw error;
  }
  const res = await pipeHostProcesses(producer, consumer);
  if (res.code !== 0) {
    throw new Error(`Colab'dan indirme başarısız: ${res.stderr.slice(-400) || 'aktarım hatası'}`);
  }
  return {
    ok: true,
    localPath,
    remotePath,
    isDirectory,
    bytesTransferred: res.bytes,
    durationMs: Date.now() - startedAt,
    host: host.label,
  };
}
