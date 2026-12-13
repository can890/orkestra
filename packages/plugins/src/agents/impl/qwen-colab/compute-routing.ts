import type { ColabOffloadMode } from './ssh';

export type ColabCommandTarget = 'local' | 'colab';

export type ColabCommandCategory =
  | 'local_fast'
  | 'device_local'
  | 'colab_heavy'
  | 'colab_gpu'
  | 'colab_media';

export interface ColabCommandClassification {
  target: ColabCommandTarget;
  category: ColabCommandCategory;
  heavy: boolean;
  reason: string;
}

export interface ClassifyColabCommandOptions {
  offloadMode?: ColabOffloadMode;
  hostLoadLevel?: 'healthy' | 'elevated' | 'stressed';
  remoteHost?: boolean;
}

type SegmentKind =
  | 'local_fast'
  | 'unknown'
  | 'colab_heavy'
  | 'colab_media'
  | 'colab_gpu'
  | 'device_local';

interface SegmentClassification {
  kind: SegmentKind;
  coreFast: boolean;
  heavy: boolean;
  reason: string;
}

const DEVICE_LOCAL_COMMANDS = new Set([
  'codesign',
  'productbuild',
  'pkgbuild',
  'hdiutil',
  'security',
  'osascript',
  'open',
  'adb',
  'launchctl',
  'plutil',
  'plistbuddy',
  'xcrun',
  'xcodebuild',
  'diskutil',
  'pmset',
]);

const COLAB_GPU_COMMANDS = new Set([
  'nvidia-smi',
  'comfyui',
  'llama-server',
  'torch',
  'torchrun',
  'cuda',
  'faster-whisper',
  'whisper',
]);

const COLAB_MEDIA_COMMANDS = new Set(['ffmpeg', 'ffprobe', 'melt', 'blender', 'auto-editor']);

const COLAB_HEAVY_COMMANDS = new Set([
  'pnpm',
  'npm',
  'npx',
  'yarn',
  'bun',
  'nx',
  'vitest',
  'jest',
  'mocha',
  'pytest',
  'mypy',
  'pyright',
  'ruff',
  'biome',
  'cargo',
  'rustc',
  'gradle',
  'gradlew',
  'mvn',
  'flutter',
  'dart',
  'tsc',
  'tsgo',
  'vite',
  'webpack',
  'esbuild',
  'tsdown',
  'rollup',
  'oxlint',
  'eslint',
  'prettier',
  'oxfmt',
  'playwright',
  'electron-builder',
  'docker',
  'pip',
  'pip3',
  'uv',
  'poetry',
  'make',
  'cmake',
  'ninja',
  'gcc',
  'clang',
  'rtrace',
  'rpict',
  'rtpict',
  'rcontrib',
]);

const LIGHTWEIGHT_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'branch',
  'show',
  'rev-parse',
  'ls-files',
  'config',
  'remote',
  'tag',
  'worktree',
  'add',
  'commit',
  'checkout',
  'switch',
  'stash',
  'merge-base',
  'rev-list',
  'describe',
  'fetch',
]);

/** Yük yüksekken (`stressed`) bile yerelde kalacak dosya/git/arama komutları. */
const CORE_FAST_COMMANDS = new Set([
  'rg',
  'grep',
  'egrep',
  'fgrep',
  'fd',
  'find',
  'ls',
  'll',
  'stat',
  'cat',
  'head',
  'tail',
  'wc',
  'pwd',
  'cd',
  'realpath',
  'dirname',
  'basename',
  'readlink',
  'which',
  'test',
  '[',
  '[[',
  'true',
  'false',
  ':',
]);

/** Normal ve `elevated` yükte yerelde kalan diğer hızlı inceleme araçları. */
const OTHER_FAST_COMMANDS = new Set([
  'jq',
  'sed',
  'awk',
  'cut',
  'sort',
  'uniq',
  'tr',
  'echo',
  'printf',
  'date',
  'uname',
  'hostname',
  'env',
  'printenv',
  'export',
  'unset',
  'set',
]);

const PYTHON_HEAVY_MODULES = new Set([
  'pytest',
  'mypy',
  'pyright',
  'ruff',
  'pip',
  'unittest',
  'build',
  'venv',
  'pipenv',
  'poetry',
]);

const PYTHON_GPU_MODULES = new Set(['torch', 'torchrun', 'whisper', 'faster_whisper', 'diffusers']);

const PYTHON_BIN_RE = /^python3?(?:\.\d+)?$/;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const GPU_ENV_RE = /(?:^|_)(?:CUDA|TORCH|NVIDIA)(?:_|=)/i;
const PYTHON_GPU_ARG_RE = /(?:^|[\s/._-])(?:train|infer|transcribe|whisper|comfy|diffus|torch|cuda)/i;
const PYTHON_MEDIA_ARG_RE = /(?:^|[\s/._-])(?:render|encode)/i;
const PYTHON_BUILD_ARG_RE = /(?:^|[\s/._-])build(?:\b|[._-])/i;
const REDIRECTION_TOKEN_RE = /^(?:\d+)?(?:>>?|<<?|[<>]&)(?:\d+|-|\S*)?$/;
const SHELL_WRAPPERS = new Set(['bash', 'sh', 'zsh']);

const GIT_VALUE_FLAGS = new Set([
  '-c',
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--exec-path',
]);

const KIND_RANK: Record<SegmentKind, number> = {
  local_fast: 0,
  unknown: 1,
  colab_heavy: 2,
  colab_media: 3,
  colab_gpu: 4,
  device_local: 5,
};

/**
 * Birleşik kabuk komutlarını tek/çift tırnak ve kaçış karakterlerini koruyarak
 * `&&`, `||`, `;`, `|`, `|&` ve satır sonlarından güvenli biçimde böler.
 */
function splitCompoundCommand(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const pushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed) segments.push(trimmed);
    current = '';
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }

    if (ch === '\\' && !inSingle) {
      current += ch;
      escaped = true;
      continue;
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }

    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }

    if (!inSingle && !inDouble) {
      if (ch === '\n' || ch === ';') {
        pushCurrent();
        continue;
      }
      if (ch === '&' && next === '&') {
        pushCurrent();
        i += 1;
        continue;
      }
      if (ch === '|' && (next === '|' || next === '&')) {
        pushCurrent();
        i += 1;
        continue;
      }
      if (ch === '|') {
        pushCurrent();
        continue;
      }
    }

    current += ch;
  }

  pushCurrent();
  return segments;
}

/** Tek bir komutu basit kabuk kurallarıyla belirteçlere (argv) ayırır. */
function tokenizeSegment(segment: string): string[] {
  let trimmed = segment.trim();
  while (
    (trimmed.startsWith('(') && trimmed.endsWith(')')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}'))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (trimmed.startsWith('! ')) {
    trimmed = trimmed.slice(2).trim();
  }

  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (escaped) {
      current += ch;
      inToken = true;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      inToken = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      inToken = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      inToken = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) tokens.push(current);
  return tokens;
}

function commandBasename(raw: string): string {
  const slash = raw.lastIndexOf('/');
  return (slash >= 0 ? raw.slice(slash + 1) : raw).toLowerCase();
}

function stripRedirections(tokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (REDIRECTION_TOKEN_RE.test(tok)) {
      // `> file` veya `2> file` biçiminde hedef dosya bir sonraki belirteçse onu da atla.
      if (/^(?:\d+)?(?:>>?|<<?)$/.test(tok) && i + 1 < tokens.length) {
        i += 1;
      }
      continue;
    }
    out.push(tok);
  }
  return out;
}

function unwrapCommandPrefix(tokens: string[]): { tokens: string[]; envAssignments: string[] } {
  const envAssignments: string[] = [];
  let idx = 0;

  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (ENV_ASSIGNMENT_RE.test(tok)) {
      envAssignments.push(tok);
      idx += 1;
      continue;
    }

    const base = commandBasename(tok);
    if (base === 'env') {
      // Tek başına `env` komutuysa sarmalayıcı olarak soyma.
      if (idx + 1 >= tokens.length) break;
      let cursor = idx + 1;
      let sawNonFlag = false;
      while (cursor < tokens.length) {
        const arg = tokens[cursor]!;
        if (arg === '-u' || arg === '--unset') {
          cursor += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          cursor += 1;
          continue;
        }
        if (ENV_ASSIGNMENT_RE.test(arg)) {
          envAssignments.push(arg);
          cursor += 1;
          continue;
        }
        sawNonFlag = true;
        break;
      }
      if (!sawNonFlag) break;
      idx = cursor;
      continue;
    }

    if (base === 'nohup' || base === 'time' || base === 'exec' || base === 'builtin' || base === 'caffeinate') {
      if (idx + 1 >= tokens.length) break;
      idx += 1;
      continue;
    }

    if (base === 'command') {
      const next = tokens[idx + 1];
      if (!next || next === '-v' || next === '-V') break;
      idx += 1;
      continue;
    }

    if (base === 'sudo') {
      let cursor = idx + 1;
      while (cursor < tokens.length) {
        const arg = tokens[cursor]!;
        if (arg === '-u' || arg === '-g' || arg === '-p' || arg === '-C') {
          cursor += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          cursor += 1;
          continue;
        }
        break;
      }
      if (cursor >= tokens.length) break;
      idx = cursor;
      continue;
    }

    if (base === 'nice' || base === 'ionice') {
      let cursor = idx + 1;
      while (cursor < tokens.length) {
        const arg = tokens[cursor]!;
        if (arg === '-n' || arg === '-c') {
          cursor += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          cursor += 1;
          continue;
        }
        break;
      }
      if (cursor >= tokens.length) break;
      idx = cursor;
      continue;
    }

    if (base === 'timeout') {
      let cursor = idx + 1;
      while (cursor < tokens.length && tokens[cursor]!.startsWith('-')) {
        const arg = tokens[cursor]!;
        cursor += arg === '-k' || arg === '-s' ? 2 : 1;
      }
      // Süre argümanını da atla (örn. `timeout 60 pytest`).
      if (cursor < tokens.length) cursor += 1;
      if (cursor >= tokens.length) break;
      idx = cursor;
      continue;
    }

    if (base === 'arch' && idx + 2 < tokens.length && tokens[idx + 1]!.startsWith('-')) {
      idx += 2;
      continue;
    }

    break;
  }

  return { tokens: tokens.slice(idx), envAssignments };
}

function extractGitSubcommand(args: string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--') {
      return args[i + 1]?.toLowerCase() ?? null;
    }
    if (GIT_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return arg.toLowerCase();
  }
  return null;
}

function extractShellDashCScript(args: string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--') return null;
    if (arg === '-c' || (/^-[a-zA-Z]+$/.test(arg) && arg.includes('c'))) {
      return args[i + 1] ?? null;
    }
    if (!arg.startsWith('-')) return null;
  }
  return null;
}

function classifyPythonSegment(args: string[]): SegmentClassification {
  if (
    args.length === 1 &&
    (args[0] === '--version' || args[0] === '-V')
  ) {
    return {
      kind: 'local_fast',
      coreFast: false,
      heavy: false,
      reason: 'Hızlı yerel Python sürüm kontrolü',
    };
  }

  const mIdx = args.indexOf('-m');
  if (mIdx >= 0 && mIdx + 1 < args.length) {
    const mod = args[mIdx + 1]!.toLowerCase();
    if (mod === 'py_compile') {
      return {
        kind: 'local_fast',
        coreFast: false,
        heavy: false,
        reason: 'Hızlı yerel Python sözdizimi kontrolü',
      };
    }
    if (PYTHON_GPU_MODULES.has(mod)) {
      return {
        kind: 'colab_gpu',
        coreFast: false,
        heavy: true,
        reason: `GPU/yapay zekâ Python modülü (${mod})`,
      };
    }
    if (PYTHON_HEAVY_MODULES.has(mod)) {
      return {
        kind: 'colab_heavy',
        coreFast: false,
        heavy: true,
        reason: `Ağır Python modülü (${mod})`,
      };
    }
  }

  const joinedArgs = args.join(' ');
  if (PYTHON_GPU_ARG_RE.test(joinedArgs)) {
    return {
      kind: 'colab_gpu',
      coreFast: false,
      heavy: true,
      reason: 'GPU/yapay zekâ Python iş yükü',
    };
  }
  if (PYTHON_MEDIA_ARG_RE.test(joinedArgs)) {
    return {
      kind: 'colab_media',
      coreFast: false,
      heavy: true,
      reason: 'Medya/render Python iş yükü',
    };
  }
  if (PYTHON_BUILD_ARG_RE.test(joinedArgs)) {
    return {
      kind: 'colab_heavy',
      coreFast: false,
      heavy: true,
      reason: 'Derleme Python iş yükü',
    };
  }

  return {
    kind: 'unknown',
    coreFast: false,
    heavy: false,
    reason: 'Özel Python betiği',
  };
}

function classifySingleSegment(segment: string, depth = 0): SegmentClassification {
  const rawTokens = stripRedirections(tokenizeSegment(segment));
  if (rawTokens.length === 0) {
    return { kind: 'local_fast', coreFast: true, heavy: false, reason: 'Boş komut parçası' };
  }

  const { tokens, envAssignments } = unwrapCommandPrefix(rawTokens);
  if (tokens.length === 0) {
    // Yalnızca `FOO=bar` gibi ortam değişkeni ataması.
    const gpuEnv = envAssignments.some((entry) => GPU_ENV_RE.test(entry));
    if (gpuEnv) {
      return {
        kind: 'colab_gpu',
        coreFast: false,
        heavy: true,
        reason: 'GPU/CUDA ortam yapılandırması',
      };
    }
    return {
      kind: 'local_fast',
      coreFast: false,
      heavy: false,
      reason: 'Hızlı ortam değişkeni ataması',
    };
  }

  const cmd = commandBasename(tokens[0]!);
  const args = tokens.slice(1);

  // Yalnız cihazın kendisinde çalışabilen yerel komutlar (macOS imza, keychain, adb vb.).
  if (
    DEVICE_LOCAL_COMMANDS.has(cmd) ||
    (tokens.includes('electron-builder') && args.includes('--mac'))
  ) {
    return {
      kind: 'device_local',
      coreFast: true,
      heavy: false,
      reason: `Yerel cihaza bağımlı komut (${cmd})`,
    };
  }

  // `bash -c "..."` / `sh -c "..."` içindeki gerçek komutu çözümle.
  if (depth < 3 && SHELL_WRAPPERS.has(cmd)) {
    const inlineScript = extractShellDashCScript(args);
    if (inlineScript !== null) {
      const innerSegments = splitCompoundCommand(inlineScript);
      if (innerSegments.length > 0) {
        const innerResults = innerSegments.map((part) => classifySingleSegment(part, depth + 1));
        return combineSegments(innerResults);
      }
    }
  }

  if (COLAB_GPU_COMMANDS.has(cmd)) {
    return {
      kind: 'colab_gpu',
      coreFast: false,
      heavy: true,
      reason: `GPU/yapay zekâ aracı (${cmd})`,
    };
  }

  if (COLAB_MEDIA_COMMANDS.has(cmd)) {
    return {
      kind: 'colab_media',
      coreFast: false,
      heavy: true,
      reason: `Medya işleme aracı (${cmd})`,
    };
  }

  if (COLAB_HEAVY_COMMANDS.has(cmd)) {
    return {
      kind: 'colab_heavy',
      coreFast: false,
      heavy: true,
      reason: `Ağır derleme/test/paket aracı (${cmd})`,
    };
  }

  if (cmd === 'go') {
    const sub = args[0]?.toLowerCase();
    if (sub === 'test' || sub === 'build') {
      return {
        kind: 'colab_heavy',
        coreFast: false,
        heavy: true,
        reason: `Ağır Go komutu (go ${sub})`,
      };
    }
  }

  if (cmd === 'swift') {
    const sub = args[0]?.toLowerCase();
    if (sub === 'build' || sub === 'test') {
      return {
        kind: 'colab_heavy',
        coreFast: false,
        heavy: true,
        reason: `Ağır Swift komutu (swift ${sub})`,
      };
    }
  }

  if (PYTHON_BIN_RE.test(cmd)) {
    const pyRes = classifyPythonSegment(args);
    if (
      pyRes.kind === 'unknown' &&
      envAssignments.some((entry) => GPU_ENV_RE.test(entry))
    ) {
      return {
        kind: 'colab_gpu',
        coreFast: false,
        heavy: true,
        reason: 'CUDA/GPU ortamıyla çalışan Python komutu',
      };
    }
    return pyRes;
  }

  if (cmd === 'node') {
    if (
      args.length === 1 &&
      (args[0] === '-v' || args[0] === '--version')
    ) {
      return {
        kind: 'local_fast',
        coreFast: false,
        heavy: false,
        reason: 'Hızlı yerel Node sürüm kontrolü',
      };
    }
    if (args.includes('--check') || args.includes('-c')) {
      return {
        kind: 'local_fast',
        coreFast: false,
        heavy: false,
        reason: 'Hızlı yerel Node sözdizimi kontrolü',
      };
    }
  }

  if (cmd === 'git') {
    const sub = extractGitSubcommand(args);
    if (sub && LIGHTWEIGHT_GIT_SUBCOMMANDS.has(sub)) {
      return {
        kind: 'local_fast',
        coreFast: true,
        heavy: false,
        reason: `Hızlı yerel git komutu (git ${sub})`,
      };
    }
    return {
      kind: 'unknown',
      coreFast: false,
      heavy: false,
      reason: sub ? `Yoğun olabilecek git komutu (git ${sub})` : 'Git komutu',
    };
  }

  if (cmd === 'command' && (args[0] === '-v' || args[0] === '-V')) {
    return {
      kind: 'local_fast',
      coreFast: true,
      heavy: false,
      reason: 'Hızlı yerel komut yolu sorgusu',
    };
  }

  if (CORE_FAST_COMMANDS.has(cmd)) {
    return {
      kind: 'local_fast',
      coreFast: true,
      heavy: false,
      reason: `Hızlı yerel dosya/arama komutu (${cmd})`,
    };
  }

  if (OTHER_FAST_COMMANDS.has(cmd)) {
    return {
      kind: 'local_fast',
      coreFast: false,
      heavy: false,
      reason: `Hızlı yerel inceleme komutu (${cmd})`,
    };
  }

  if (envAssignments.some((entry) => GPU_ENV_RE.test(entry))) {
    return {
      kind: 'colab_gpu',
      coreFast: false,
      heavy: true,
      reason: 'CUDA/GPU ortamıyla çalışan komut',
    };
  }

  return {
    kind: 'unknown',
    coreFast: false,
    heavy: false,
    reason: `Belirsiz veya özel kabuk komutu (${cmd})`,
  };
}

function combineSegments(results: readonly SegmentClassification[]): SegmentClassification {
  let winner = results[0]!;
  let anyHeavy = false;
  let allCoreFast = true;

  for (const res of results) {
    if (res.heavy) anyHeavy = true;
    if (!res.coreFast) allCoreFast = false;
    if (KIND_RANK[res.kind] > KIND_RANK[winner.kind]) {
      winner = res;
    }
  }

  return {
    kind: winner.kind,
    coreFast: allCoreFast,
    heavy: anyHeavy,
    reason: winner.reason,
  };
}

/**
 * Bir kabuk komutunu kanıta dayalı kurallarla sınıflandırır:
 * - Birleşik komutlarda (`&&`, `||`, `;`, `|`) tüm parçalar incelenir; en ağır parça kazanır.
 * - Yerel cihaza bağımlı komutlar (`codesign`, `osascript`, `adb`, `PlistBuddy` vb.) her modda yerelde kalır.
 * - `offloadMode: 'off'` tüm komutları yerelde bırakır ama `heavy` bilgisini doğru raporlar.
 * - `offloadMode: 'colab_all'` cihaz-yerel komutlar dışındaki her şeyi Colab'a yönlendirir.
 */
export function classifyColabCommand(
  command: string | undefined,
  options: ClassifyColabCommandOptions = {}
): ColabCommandClassification {
  const offloadMode: ColabOffloadMode = options.offloadMode ?? 'hybrid';
  const hostLoadLevel = options.hostLoadLevel ?? 'healthy';
  const remoteHost = options.remoteHost === true;

  if (!command || !command.trim()) {
    return {
      target: 'local',
      category: 'local_fast',
      heavy: false,
      reason: 'Boş komut',
    };
  }

  const segments = splitCompoundCommand(command);
  if (segments.length === 0) {
    return {
      target: 'local',
      category: 'local_fast',
      heavy: false,
      reason: 'Boş komut',
    };
  }

  const segmentResults = segments.map((seg) => classifySingleSegment(seg));
  const combined = combineSegments(segmentResults);

  // Cihaza özgü komutlar hiçbir modda Colab Linux makinesine gönderilemez.
  if (combined.kind === 'device_local') {
    return {
      target: 'local',
      category: 'device_local',
      heavy: combined.heavy,
      reason: combined.reason,
    };
  }

  if (combined.kind === 'colab_gpu' || combined.kind === 'colab_media' || combined.kind === 'colab_heavy') {
    return {
      target: offloadMode === 'off' ? 'local' : 'colab',
      category: combined.kind,
      heavy: true,
      reason:
        offloadMode === 'off'
          ? `${combined.reason} (Colab aktarma kapalı olduğu için yerel)`
          : combined.reason,
    };
  }

  if (combined.kind === 'unknown') {
    if (offloadMode === 'off') {
      return {
        target: 'local',
        category: 'colab_heavy',
        heavy: false,
        reason: `${combined.reason} (Colab aktarma kapalı olduğu için yerel)`,
      };
    }
    const reason =
      hostLoadLevel === 'stressed'
        ? `${combined.reason} (ana makine yükü yüksek, Colab'a yönlendirildi)`
        : remoteHost && segments.length > 1
          ? `${combined.reason} (çok adımlı uzak betik, Colab'a yönlendirildi)`
          : `${combined.reason} (güvenli varsayılan olarak Colab'a yönlendirildi)`;
    return {
      target: 'colab',
      category: 'colab_heavy',
      heavy: false,
      reason,
    };
  }

  // Tüm parçalar `local_fast` ile eşleşti.
  if (offloadMode === 'off') {
    return {
      target: 'local',
      category: 'local_fast',
      heavy: false,
      reason: combined.reason,
    };
  }

  if (offloadMode === 'colab_all') {
    return {
      target: 'colab',
      category: 'local_fast',
      heavy: false,
      reason: `${combined.reason} (tümü Colab modunda)`,
    };
  }

  // `hybrid` modu: yüksek yükte yalnız temel dosya/git/rg/fd yerelde kalır; uzak makinede çok adımlı betikler Colab'a gider.
  if (hostLoadLevel === 'stressed' && !combined.coreFast) {
    return {
      target: 'colab',
      category: 'local_fast',
      heavy: false,
      reason: `${combined.reason} (ana makine yükü yüksek, Colab'a yönlendirildi)`,
    };
  }

  if (remoteHost && segments.length >= 4) {
    return {
      target: 'colab',
      category: 'local_fast',
      heavy: false,
      reason: `${combined.reason} (uzak makinede çok adımlı kabuk akışı, Colab'a yönlendirildi)`,
    };
  }

  return {
    target: 'local',
    category: 'local_fast',
    heavy: false,
    reason: combined.reason,
  };
}
