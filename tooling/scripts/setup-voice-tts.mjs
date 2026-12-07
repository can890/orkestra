#!/usr/bin/env node
/**
 * Sovra yerel Türkçe ses paketi kurucusu (Pocket TTS Türkçe).
 *
 * GitHub'dan kaynak kodla kurulum (`pnpm install`) veya doğrudan `pnpm run setup:voice`
 * çağrıldığında Sovra'nın uygulama verisi dizinine izole Python 3.12 ortamını,
 * `pocket-tts-turkish` + `lameenc` paketlerini ve `wite-tech/pocket-tts-turkish`
 * Türkçe ses modelini (6 ses + 6 konuşma modu) indirip hazırlar.
 *
 * Atlama için: `ORKESTRA_SKIP_VOICE_TTS=1` (CI ortamlarında otomatik atlanır).
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const SOFT_MODE = process.argv.includes('--soft');
const FORCE = process.argv.includes('--force');

if (!FORCE && (process.env.CI === 'true' || process.env.CI === '1' || process.env.ORKESTRA_SKIP_VOICE_TTS === '1')) {
  process.exit(0);
}

function resolveUserDataDir() {
  if (process.env.ORKESTRA_VOICE_TTS_DIR?.trim()) {
    return path.resolve(process.env.ORKESTRA_VOICE_TTS_DIR.trim());
  }
  const home = homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Orkestra', 'pocket-tts');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'Orkestra', 'pocket-tts');
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(configHome, 'Orkestra', 'pocket-tts');
}

function enrichedPath(extraDir) {
  const home = homedir();
  const candidates = [
    extraDir,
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

function hasPocketPackage(pythonBin, env) {
  if (!existsSync(pythonBin)) return false;
  const check = spawnSync(
    pythonBin,
    ['-c', "import importlib.util as u; raise SystemExit(0 if u.find_spec('pocket_tts_turkish') else 1)"],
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

function main() {
  const baseDir = resolveUserDataDir();
  const venvDir = path.join(baseDir, 'venv');
  const modelDir = path.join(baseDir, 'model');
  const pythonBin = path.join(
    venvDir,
    process.platform === 'win32' ? 'Scripts' : 'bin',
    process.platform === 'win32' ? 'python.exe' : 'python'
  );
  const pathEnv = enrichedPath(path.join(baseDir, 'bin'));
  const env = { ...process.env, PATH: pathEnv, HF_HUB_DISABLE_PROGRESS_BARS: '1' };

  const pkgReady = hasPocketPackage(pythonBin, env);
  const modelReady =
    existsSync(path.join(modelDir, 'model.safetensors')) &&
    existsSync(path.join(modelDir, 'config.yaml'));

  if (!FORCE && pkgReady && modelReady) {
    console.log(`[setup:voice] Yerel Türkçe ses paketi zaten hazır (${baseDir}).`);
    return;
  }

  mkdirSync(baseDir, { recursive: true });
  const uvBin = ensureUv(baseDir, pathEnv);

  if (!pkgReady || FORCE) {
    if (uvBin) {
      if (!existsSync(pythonBin)) {
        console.log('[setup:voice] İzole Python 3.12 ortamı oluşturuluyor…');
        run(uvBin, ['venv', '--python', '3.12', venvDir], env, 'Python 3.12 venv');
      }
      console.log('[setup:voice] Pocket TTS Türkçe paketleri kuruluyor…');
      run(
        uvBin,
        ['pip', 'install', '--python', pythonBin, 'pocket-tts-turkish', 'lameenc'],
        env,
        'Pocket TTS paket kurulumu'
      );
    } else {
      const pyBin =
        findInPath(process.platform === 'win32' ? 'python.exe' : 'python3.12', pathEnv) ??
        findInPath(process.platform === 'win32' ? 'python3.exe' : 'python3', pathEnv);
      if (!pyBin) {
        throw new Error('Kurulum için uv veya Python 3.10+ gerekli.');
      }
      if (!existsSync(pythonBin)) {
        console.log('[setup:voice] Python sanal ortamı oluşturuluyor…');
        run(pyBin, ['-m', 'venv', venvDir], env, 'Python venv');
      }
      console.log('[setup:voice] Pocket TTS Türkçe paketleri kuruluyor…');
      run(
        pythonBin,
        ['-m', 'pip', 'install', '--upgrade', 'pocket-tts-turkish', 'lameenc'],
        env,
        'Pocket TTS pip kurulumu'
      );
    }
  }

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

  console.log(`[setup:voice] Yerel Türkçe ses paketi hazır (${baseDir}).`);
}

try {
  main();
} catch (error) {
  const msg = error instanceof Error ? error.message : String(error);
  if (SOFT_MODE) {
    console.warn(
      `[setup:voice] Uyarı: Türkçe ses paketi şimdilik kurulamadı (${msg}). Uygulama ilk açıldığında otomatik tekrar denenecek veya "pnpm run setup:voice" ile kurabilirsiniz.`
    );
    process.exit(0);
  }
  console.error(`[setup:voice] Hata: ${msg}`);
  process.exit(1);
}
