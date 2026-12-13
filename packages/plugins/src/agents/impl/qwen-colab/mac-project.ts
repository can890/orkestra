import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { ColabExecResult } from './compute';
import {
  macSyncSource,
  normalizeProjectRelativePath,
  type ColabRemoteProjectHost,
} from './project-sync';
import { shellQuote } from './ssh';

const SANDBOX = '/usr/bin/sandbox-exec';
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_LOG_BYTES = 256 * 1024;
const PATH =
  '/opt/homebrew/bin:/usr/local/bin:/Applications/Xcode.app/Contents/Developer/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin';

// Her işin ayrı bir çalışma alanı vardır. Ev klasörü, kullanıcı ortamı ve ağ paylaşılmaz.
const PROFILE = `(version 1)
(deny default)
(import "system.sb")
(allow process-fork process-exec sysctl-read)
(allow file-read* file-map-executable (subpath "/System") (subpath "/bin") (subpath "/sbin")
  (subpath "/usr/bin") (subpath "/usr/sbin") (subpath "/usr/lib")
  (subpath "/usr/libexec") (subpath "/usr/share") (subpath "/usr/local/bin")
  (subpath "/usr/local/lib") (subpath "/opt/homebrew/bin") (subpath "/opt/homebrew/Cellar")
  (subpath "/opt/homebrew/opt") (subpath "/Library/Developer") (subpath "/Applications/Xcode.app/Contents/Developer")
  (subpath "/Library/Frameworks/Python.framework")
  (subpath "/private/var/db/timezone") (subpath "/private/var/db/dyld")
  (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/fd")
  (literal "/private/etc/localtime") (literal "/private/etc/hosts"))
(allow file-read-metadata (literal "/") (literal "/Applications") (literal "/Applications/Xcode.app") (literal "/Applications/Xcode.app/Contents") (literal "/usr") (literal "/usr/local")
  (literal "/opt") (literal "/opt/homebrew") (literal "/Library") (literal "/private")
  (literal "/var") (literal "/private/var") (literal "/private/tmp") (literal "/tmp"))
(allow file-read* file-map-executable file-write* (literal "/dev/null") (subpath (param "WORK")))
(allow mach-lookup (global-name "com.apple.system.logger")
  (global-name "com.apple.system.notification_center")
  (global-name "com.apple.system.opendirectoryd.libinfo"))`;

export function supportsMacWorker(command?: string): boolean {
  if (process.platform !== 'darwin' || !existsSync(SANDBOX)) return false;
  // Geçici kopya Linux bağımlılıklarını içermez. Yüklü olmayan araçlar için yanlışlıkla
  // başarısız bir komut başlatma. Çalışma başladıktan sonra otomatik tekrar yapılmaz.
  if (!command) return true;
  const bin =
    /^(?:[\w-]+=\S+\s+)*(pnpm|yarn|bun|vite|vitest|jest|tsc|tsgo|pytest|ruff|node|python3?|go|rustc|cargo|blender|ffmpeg|cmake|ninja|rtrace|rpict|rtpict)\b/.exec(
      command.trim()
    )?.[1];
  return (
    !bin ||
    PATH.split(':').some((path) => existsSync(join(path, bin === 'python' ? 'python3' : bin)))
  );
}

export interface MacProjectRequest {
  host: ColabRemoteProjectHost;
  root: string;
  localDir: string;
  command: string;
  timeoutSec?: number;
  env?: Record<string, string>;
  download?: string[];
  signal: AbortSignal;
}

export interface MacProjectResult {
  result: ColabExecResult;
  sync: { uploadedFiles: number; uploadedBytes: number; durationMs: number };
  downloads: { path: string; ok: boolean; error?: string }[];
}

function validateRelative(rel: string) {
  if (
    !rel ||
    rel.startsWith('-') ||
    rel.includes('\0') ||
    rel.includes('\\') ||
    rel === '.' ||
    rel.split('/').some((part) => !part || part === '..' || part === '.') ||
    normalizeProjectRelativePath(rel) !== rel
  )
    throw new Error('Geçersiz proje yolu.');
  return rel;
}

export function relativeMacProjectDir(root: string, dir: string) {
  if (
    !posix.isAbsolute(root) ||
    !posix.isAbsolute(dir) ||
    root.includes('\0') ||
    dir.includes('\0') ||
    root.split('/').includes('..') ||
    dir.split('/').includes('..') ||
    posix.normalize(root) === '/'
  )
    throw new Error('Projenin çalışma alanı doğrulanamadı.');
  const rel = posix.relative(root, dir);
  return rel ? validateRelative(rel) : '';
}

export function macEnvironment(work: string, env: Record<string, string> = {}): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {
    PATH,
    HOME: join(work, 'home'),
    TMPDIR: join(work, 'tmp') + '/',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    CI: '1',
    SOVRA_MAC_WORKER: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    npm_config_offline: 'true',
    COREPACK_ENABLE_NETWORK: '0',
  };
  for (const [key, value] of Object.entries(env)) {
    if (
      !/^(?:CI|NODE_ENV|NO_COLOR|FORCE_COLOR|LANG|LC_ALL|TZ|PYTHONUNBUFFERED|OMP_NUM_THREADS|RAYON_NUM_THREADS|RUST_BACKTRACE|CARGO_BUILD_JOBS|GOMAXPROCS|VITEST_MAX_THREADS)$/.test(
        key
      )
    )
      throw new Error('Bu ortam değişkeni Mac çalışma alanına aktarılamaz.');
    clean[key] = value;
  }
  clean.PATH = join(work, 'bin') + ':' + PATH;
  return clean;
}

function stopChild(pid?: number) {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    /* İş grubu kapanmış olabilir. */
  }
}

function isolated(
  work: string,
  cwd: string,
  exec: string,
  args: string[],
  signal: AbortSignal,
  env?: Record<string, string>
) {
  signal.throwIfAborted();
  const child = spawn(SANDBOX, ['-D', 'WORK=' + work, '-p', PROFILE, exec, ...args], {
    cwd,
    env: macEnvironment(work, env),
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const stop = () => stopChild(child.pid);
  signal.addEventListener('abort', stop, { once: true });
  let stdout = '',
    stderr = '';
  const done = new Promise<ColabExecResult>((resolve, reject) => {
    const start = Date.now();
    child.once('error', reject);
    child.once('exit', stop);
    child.once('close', (code) => {
      signal.removeEventListener('abort', stop);
      resolve({
        session: 'mac',
        exitCode: code ?? -1,
        ok: code === 0,
        stdout,
        stderr,
        durationMs: Date.now() - start,
      });
    });
  });
  child.stderr.on('data', (buf: Buffer) => {
    stderr = (stderr + buf.toString()).slice(-MAX_LOG_BYTES);
  });
  // Senkronizasyon hatasıyla erken kapanan kanalda EPIPE ana uygulamayı etkilemesin.
  child.stdin.on('error', () => undefined);
  return {
    child,
    done,
    collect: () => {
      child.stdout.on('data', (buf: Buffer) => {
        stdout = (stdout + buf.toString()).slice(-MAX_LOG_BYTES);
      });
    },
  };
}

async function stageProject(
  request: MacProjectRequest,
  work: string,
  dir: string,
  signal: AbortSignal
) {
  const start = Date.now();
  const { host, root, localDir } = request;
  const boundary = await host.exec(
    'root=$(realpath -e -- ' +
      shellQuote(root) +
      ') && dest=$(realpath -e -- ' +
      shellQuote(localDir) +
      ') && test "$root" != / && test "$root" != "$HOME" && case "$dest/" in "$root/"*) exit 0;; *) exit 1;; esac',
    { timeoutMs: 5000 }
  );
  if (boundary.code !== 0) throw new Error('SSH çalışma alanı proje sınırları dışında.');
  signal.throwIfAborted();
  const source = await macSyncSource(host, root);
  let bytes = 0;
  for (const file of source.files) {
    validateRelative(file.rel);
    if (!Number.isSafeInteger(file.size) || file.size < 0)
      throw new Error('Dosya boyutu geçersiz.');
    bytes += file.size;
  }
  if (bytes > MAX_BYTES || source.files.length > 30000)
    throw new Error('Proje tek adımda Mac’e aktarılamayacak kadar büyük.');
  if (source.files.length) {
    signal.throwIfAborted();
    const producer = await source.open();
    const close = () => producer.kill();
    try {
      signal.throwIfAborted();
      signal.addEventListener('abort', close, { once: true });
      const tar = isolated(
        work,
        dir,
        '/usr/bin/tar',
        ['-xzf', '-', '--no-same-owner', '--no-same-permissions', '--no-xattrs'],
        signal
      );
      tar.collect();
      const [, sent, unpacked] = await Promise.all([
        pipeline(producer.stdout, tar.child.stdin, { signal }),
        producer.done,
        tar.done,
      ]);
      if (sent.code !== 0 || !unpacked.ok) throw new Error('Proje aktarımı tamamlanamadı.');
    } finally {
      signal.removeEventListener('abort', close);
      close();
    }
  }
  return {
    uploadedFiles: source.files.length,
    uploadedBytes: bytes,
    durationMs: Date.now() - start,
  };
}

// Yalnızca açıkça istenen yeni sonuçlar, SSH üzerindeki proje klasörüne yazılabilir.
// Hem dizinlerde hem dosyalarda bağlantı izlemeyi ve mevcut dosya ezmeyi reddet.
const RECEIVE = String.raw`import os, sys, tarfile, shutil
out=sys.argv[1]
root=os.path.realpath(sys.argv[2])
if root in ('/',os.path.expanduser('~')) or os.path.commonpath([root,os.getcwd()])!=root: raise ValueError()
count=0
size=0
with tarfile.open(fileobj=sys.stdin.buffer,mode='r|gz') as src:
 for m in src:
  parts=m.name.split('/')
  if m.name!=out and not m.name.startswith(out+'/'): raise ValueError()
  if any(p in ('','.','..') for p in parts): raise ValueError()
  if not (m.isfile() or m.isdir()): raise ValueError()
  count+=1
  size+=m.size
  if count>30000 or size>268435456: raise ValueError()
  fd=os.open('.',os.O_RDONLY|os.O_DIRECTORY)
  try:
   for p in (parts if m.isdir() else parts[:-1]):
    try: os.mkdir(p,0o700,dir_fd=fd)
    except FileExistsError: pass
    n=os.open(p,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd)
    os.close(fd)
    fd=n
   if m.isfile():
    f=os.open(parts[-1],os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=fd)
    try:
     with os.fdopen(f,'wb') as dst: shutil.copyfileobj(src.extractfile(m),dst)
    except BaseException:
     os.unlink(parts[-1],dir_fd=fd)
     raise
  finally: os.close(fd)
if not count: raise ValueError()
`;

async function returnOutput(
  request: MacProjectRequest,
  work: string,
  cwd: string,
  path: string,
  signal: AbortSignal
) {
  const output = await realpath(join(cwd, path));
  if (output !== join(cwd, path)) throw new Error('Bağlantılı sonuç kopyalanamaz.');
  const receiver = await request.host.spawn(
    'cd ' +
      shellQuote(request.localDir) +
      ' && python3 -c ' +
      shellQuote(RECEIVE) +
      ' ' +
      shellQuote(path) +
      ' ' +
      shellQuote(request.root)
  );
  const close = () => receiver.kill();
  try {
    signal.throwIfAborted();
    signal.addEventListener('abort', close, { once: true });
    const archive = isolated(
      work,
      cwd,
      '/usr/bin/tar',
      ['--no-mac-metadata', '-czf', '-', '--', path],
      signal
    );
    const [, packed, saved] = await Promise.all([
      pipeline(archive.child.stdout, receiver.stdin, { signal }),
      archive.done,
      receiver.done,
    ]);
    if (!packed.ok || saved.code !== 0) throw new Error('Sonuç aktarılamadı.');
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}

export async function runMacProject(request: MacProjectRequest): Promise<MacProjectResult> {
  if (!supportsMacWorker(request.command)) throw new Error('Mac çalışma alanı kullanılamıyor.');
  const rel = relativeMacProjectDir(request.root, request.localDir);
  const downloads = (request.download ?? []).map(validateRelative);
  const timeout = AbortSignal.timeout(Math.floor(Math.min(3600, request.timeoutSec ?? 300) * 1000));
  const controller = new AbortController();
  const signal = AbortSignal.any([request.signal, timeout, controller.signal]);
  const work = await mkdtemp('/private/tmp/sovra-worker-');
  const dir = join(work, 'project');
  try {
    await Promise.all(
      [dir, join(work, 'home'), join(work, 'tmp'), join(work, 'bin')].map((d) =>
        mkdir(d, { mode: 0o700 })
      )
    );
    const python = PATH.split(':')
      .map((d) => join(d, 'python3'))
      .find((file) => existsSync(file));
    if (python) await symlink(python, join(work, 'bin', 'python'));
    const sync = await stageProject(request, work, dir, signal);
    const cwd = await realpath(join(dir, rel));
    if (cwd !== join(dir, rel)) throw new Error('Mac çalışma yolu doğrulanamadı.');
    const run = isolated(
      work,
      cwd,
      '/bin/bash',
      ['--noprofile', '--norc', '-c', request.command],
      signal,
      request.env
    );
    run.collect();
    run.child.stdin.end();
    const result = await run.done;
    signal.throwIfAborted();
    const outputs: MacProjectResult['downloads'] = [];
    if (result.ok)
      for (const path of downloads) {
        try {
          await returnOutput(request, work, cwd, path, signal);
          outputs.push({ path, ok: true });
        } catch {
          outputs.push({
            path,
            ok: false,
            error: 'Sonuç geri alınamadı. Mevcut dosyalar korunur.',
          });
        }
      }
    return { sync, result, downloads: outputs };
  } finally {
    controller.abort();
    await rm(work, { recursive: true, force: true, maxRetries: 2 });
  }
}
