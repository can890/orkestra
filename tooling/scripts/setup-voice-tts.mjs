#!/usr/bin/env node
/**
 * Sovra yerel Türkçe ses paketleri kurucusu:
 * 1) Pocket TTS Türkçe (sesli özet okuma: 6 ses + 6 konuşma modu)
 * 2) Anlık Türkçe Dikte (sherpa-onnx + mihuai/turkish-stt-66m-v2 ~71 MB + Damga ITN)
 *
 * GitHub'dan kaynak kodla kurulum (`pnpm install`) veya doğrudan `pnpm run setup:voice`
 * çağrıldığında her iki motoru Sovra'nın uygulama verisi dizininde izole ortamlarla hazırlar.
 *
 * Atlama için: `ORKESTRA_SKIP_VOICE_TTS=1`, `ORKESTRA_SKIP_VOICE_STT=1` (CI'da otomatik atlanır).
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const SOFT_MODE = process.argv.includes('--soft');
const FORCE = process.argv.includes('--force');

if (
  !FORCE &&
  (process.env.CI === 'true' || process.env.CI === '1' || process.env.SOVRA_COLAB === '1')
) {
  process.exit(0);
}

function resolveOrkestraUserDataDir() {
  const home = homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Orkestra');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'Orkestra');
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(configHome, 'Orkestra');
}

function resolveTtsDir() {
  if (process.env.ORKESTRA_VOICE_TTS_DIR?.trim()) {
    return path.resolve(process.env.ORKESTRA_VOICE_TTS_DIR.trim());
  }
  return path.join(resolveOrkestraUserDataDir(), 'pocket-tts');
}

function resolveSttDir() {
  if (process.env.ORKESTRA_VOICE_STT_DIR?.trim()) {
    return path.resolve(process.env.ORKESTRA_VOICE_STT_DIR.trim());
  }
  return path.join(resolveOrkestraUserDataDir(), 'streaming-stt');
}

function enrichedPath(...extraDirs) {
  const home = homedir();
  const candidates = [
    ...extraDirs,
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    ...(process.env.PATH ? process.env.PATH.split(path.delimiter) : []),
  ];
  return [...new Set(candidates.filter(Boolean))].join(path.delimiter);
}

function findInPath(binName, pathEnv) {
  for (const dir of pathEnv.split(path.delimiter)) {
    const candidate = path.join(dir, binName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function run(cmd, args, env, label) {
  const res = spawnSync(cmd, args, {
    stdio: 'inherit',
    env,
    shell: process.platform === 'win32',
  });
  if (res.error) throw new Error(`${label}: ${res.error.message}`);
  if (res.status !== 0) throw new Error(`${label} başarısız oldu (kod=${String(res.status)})`);
}

function hasPythonModules(pythonBin, modules, env) {
  if (!existsSync(pythonBin)) return false;
  const expr = modules.map((m) => `u.find_spec(${JSON.stringify(m)})`).join(' and ');
  const check = spawnSync(
    pythonBin,
    ['-c', `import importlib.util as u; raise SystemExit(0 if (${expr}) else 1)`],
    { stdio: 'ignore', env }
  );
  return check.status === 0;
}

function ensureUv(baseDir, pathEnv) {
  const uvName = process.platform === 'win32' ? 'uv.exe' : 'uv';
  const existing = findInPath(uvName, pathEnv);
  if (existing) return existing;
  const localBin = path.join(baseDir, 'bin');
  const localUv = path.join(localBin, uvName);
  if (existsSync(localUv)) return localUv;
  if (process.platform === 'win32') return null;

  mkdirSync(localBin, { recursive: true });
  console.log('[setup:voice] Python paket yöneticisi (uv) indiriliyor…');
  run(
    '/bin/sh',
    ['-c', 'curl -LsSf https://astral.sh/uv/install.sh | sh'],
    {
      ...process.env,
      PATH: pathEnv,
      UV_INSTALL_DIR: localBin,
      UV_NO_MODIFY_PATH: '1',
    },
    'uv kurulumu'
  );
  return existsSync(localUv) ? localUv : null;
}

function ensureVenvAndPackages({ baseDir, venvDir, pythonBin, packages, modules, label, env, uvBin, pathEnv }) {
  if (!FORCE && hasPythonModules(pythonBin, modules, env)) {
    return;
  }
  if (uvBin) {
    if (!existsSync(pythonBin)) {
      console.log(`[setup:voice] ${label}: izole Python 3.12 ortamı oluşturuluyor…`);
      run(uvBin, ['venv', '--python', '3.12', venvDir], env, `${label} Python 3.12 venv`);
    }
    console.log(`[setup:voice] ${label}: paketler kuruluyor…`);
    run(uvBin, ['pip', 'install', '--python', pythonBin, ...packages], env, `${label} paket kurulumu`);
  } else {
    const pyBin =
      findInPath(process.platform === 'win32' ? 'python.exe' : 'python3.12', pathEnv) ??
      findInPath(process.platform === 'win32' ? 'python3.exe' : 'python3', pathEnv);
    if (!pyBin) {
      throw new Error('Kurulum için uv veya Python 3.10+ gerekli.');
    }
    if (!existsSync(pythonBin)) {
      console.log(`[setup:voice] ${label}: Python sanal ortamı oluşturuluyor…`);
      run(pyBin, ['-m', 'venv', venvDir], env, `${label} Python venv`);
    }
    console.log(`[setup:voice] ${label}: paketler kuruluyor…`);
    run(pythonBin, ['-m', 'pip', 'install', '--upgrade', ...packages], env, `${label} pip kurulumu`);
  }
}

function setupPocketTts() {
  if (!FORCE && process.env.ORKESTRA_SKIP_VOICE_TTS === '1') return;

  const baseDir = resolveTtsDir();
  const venvDir = path.join(baseDir, 'venv');
  const modelDir = path.join(baseDir, 'model');
  const pythonBin = path.join(
    venvDir,
    process.platform === 'win32' ? 'Scripts' : 'bin',
    process.platform === 'win32' ? 'python.exe' : 'python'
  );
  const pathEnv = enrichedPath(path.join(baseDir, 'bin'));
  const env = { ...process.env, PATH: pathEnv, HF_HUB_DISABLE_PROGRESS_BARS: '1' };

  const pkgReady = hasPythonModules(pythonBin, ['pocket_tts_turkish'], env);
  const modelReady =
    existsSync(path.join(modelDir, 'model.safetensors')) &&
    existsSync(path.join(modelDir, 'config.yaml'));

  if (!FORCE && pkgReady && modelReady) {
    console.log(`[setup:voice] Pocket TTS Türkçe ses paketi zaten hazır (${baseDir}).`);
    return;
  }

  mkdirSync(baseDir, { recursive: true });
  const uvBin = ensureUv(baseDir, pathEnv);

  ensureVenvAndPackages({
    baseDir,
    venvDir,
    pythonBin,
    packages: ['pocket-tts-turkish', 'lameenc'],
    modules: ['pocket_tts_turkish'],
    label: 'Pocket TTS Türkçe',
    env,
    uvBin,
    pathEnv,
  });

  if (!modelReady || FORCE) {
    mkdirSync(modelDir, { recursive: true });
    console.log('[setup:voice] Türkçe ses modeli ve 6 konuşmacı indiriliyor…');
    const downloadCode = [
      'import os',
      'from huggingface_hub import snapshot_download',
      'snapshot_download(',
      '  repo_id="wite-tech/pocket-tts-turkish",',
      '  local_dir=os.environ["SOVRA_MODEL_OUT"],',
      '  allow_patterns=["config.yaml", "model.safetensors", "tokenizer.model", "voices/*.wav"],',
      '  ignore_patterns=["voices/*/*"],',
      ')',
    ].join('\n');
    run(
      pythonBin,
      ['-c', downloadCode],
      { ...env, SOVRA_MODEL_OUT: modelDir },
      'Türkçe ses modeli indirme'
    );
  }

  console.log(`[setup:voice] Pocket TTS Türkçe ses paketi hazır (${baseDir}).`);
}

function setupStreamingStt() {
  if (!FORCE && process.env.ORKESTRA_SKIP_VOICE_STT === '1') return;

  const baseDir = resolveSttDir();
  const ttsDir = resolveTtsDir();
  const venvDir = path.join(baseDir, 'venv');
  const modelDir = path.join(baseDir, 'model');
  const pythonBin = path.join(
    venvDir,
    process.platform === 'win32' ? 'Scripts' : 'bin',
    process.platform === 'win32' ? 'python.exe' : 'python'
  );
  const pathEnv = enrichedPath(path.join(baseDir, 'bin'), path.join(ttsDir, 'bin'));
  const env = { ...process.env, PATH: pathEnv, HF_HUB_DISABLE_PROGRESS_BARS: '1' };

  const requiredFiles = ['tokens.txt', 'encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx'];
  const pkgReady = hasPythonModules(pythonBin, ['sherpa_onnx', 'damga', 'numpy'], env);
  const modelReady = requiredFiles.every((f) => existsSync(path.join(modelDir, f)));

  if (!FORCE && pkgReady && modelReady) {
    console.log(`[setup:voice] Anlık Türkçe dikte paketi zaten hazır (${baseDir}).`);
    return;
  }

  mkdirSync(baseDir, { recursive: true });
  const uvBin = ensureUv(baseDir, pathEnv);

  ensureVenvAndPackages({
    baseDir,
    venvDir,
    pythonBin,
    packages: ['sherpa-onnx', 'damga', 'numpy', 'huggingface_hub'],
    modules: ['sherpa_onnx', 'damga', 'numpy'],
    label: 'Anlık Türkçe Dikte',
    env,
    uvBin,
    pathEnv,
  });

  if (!modelReady || FORCE) {
    mkdirSync(modelDir, { recursive: true });
    console.log('[setup:voice] Anlık Türkçe dikte modeli indiriliyor (~71 MB)…');
    const downloadCode = [
      'import os',
      'from huggingface_hub import snapshot_download',
      'snapshot_download(',
      '  repo_id="mihuai/turkish-stt-66m-v2",',
      '  local_dir=os.environ["SOVRA_STT_MODEL_OUT"],',
      '  allow_patterns=["config.json", "tokens.txt", "bpe.model", "encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx"],',
      ')',
    ].join('\n');
    run(
      pythonBin,
      ['-c', downloadCode],
      { ...env, SOVRA_STT_MODEL_OUT: modelDir },
      'Anlık Türkçe dikte modeli indirme'
    );
  }

  console.log(`[setup:voice] Anlık Türkçe dikte paketi hazır (~71 MB model, ${baseDir}).`);
}

function main() {
  setupPocketTts();
  setupStreamingStt();
}

try {
  main();
} catch (error) {
  const msg = error instanceof Error ? error.message : String(error);
  if (SOFT_MODE) {
    console.warn(
      `[setup:voice] Uyarı: Türkçe ses paketleri şimdilik kurulamadı (${msg}). Uygulama ilk açıldığında otomatik tekrar denenecek veya "pnpm run setup:voice" ile kurabilirsiniz.`
    );
    process.exit(0);
  }
  console.error(`[setup:voice] Hata: ${msg}`);
  process.exit(1);
}
