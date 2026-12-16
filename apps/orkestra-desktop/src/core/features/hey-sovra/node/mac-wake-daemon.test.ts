import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_SPEAKER_GATE_IDLE_UNLOAD_MS,
  HEADLESS_SPEAKER_GATE_IDLE_UNLOAD_MS,
  HEY_SOVRA_LAUNCH_AGENT_LABEL,
  MacWakeDaemonController,
  SOVRA_WAKE_DAEMON_HASH_ENV,
  resolveSpeakerGateIdleUnloadMs,
  type MacWakeDaemonFs,
} from './mac-wake-daemon';

function createMemoryFs(initialFiles: Record<string, string> = {}): MacWakeDaemonFs & {
  files: Map<string, { content: string; mode?: number }>;
  renames: Array<{ from: string; to: string }>;
} {
  const files = new Map<string, { content: string; mode?: number }>();
  const renames: Array<{ from: string; to: string }> = [];
  for (const [k, v] of Object.entries(initialFiles)) {
    files.set(k, { content: v });
  }
  return {
    files,
    renames,
    mkdir: vi.fn(async () => {}),
    readFile: vi.fn(async (path) => {
      const entry = files.get(path);
      if (!entry) throw new Error(`ENOENT: ${path}`);
      return entry.content;
    }),
    writeFile: vi.fn(async (path, data, opts) => {
      files.set(path, { content: data, mode: opts?.mode });
    }),
    rename: vi.fn(async (oldPath, newPath) => {
      const entry = files.get(oldPath);
      if (!entry) throw new Error(`ENOENT: ${oldPath}`);
      files.delete(oldPath);
      files.set(newPath, entry);
      renames.push({ from: oldPath, to: newPath });
    }),
    chmod: vi.fn(async (path, mode) => {
      const existing = files.get(path);
      if (existing) existing.mode = mode;
    }),
    unlink: vi.fn(async (path) => {
      files.delete(path);
    }),
    exists: vi.fn(async (path) => files.has(path)),
  };
}

describe('MacWakeDaemonController', () => {
  it('installs, reports running status, includes ~/.local/bin PATH and hash, and uninstalls LaunchAgent on macOS', async () => {
    const scriptPath = '/app/resources/hey-sovra/wake_daemon.py';
    const swiftPath = '/app/resources/hey-sovra/mic_capture.swift';
    const pythonPath = '/tmp/userData/streaming-stt/venv/bin/python';
    const fs = createMemoryFs({
      [scriptPath]: '# daemon v1',
      [swiftPath]: '// swift v1',
      [pythonPath]: '# python',
    });

    let loaded = false;
    const exec = vi.fn(async (cmd: string, args: readonly string[]) => {
      if (cmd === pythonPath) return { stdout: '', stderr: '' };
      if (args[0] === 'bootstrap') loaded = true;
      if (args[0] === 'bootout') loaded = false;
      if (args[0] === 'print') {
        if (!loaded) throw new Error('Could not find service');
        return { stdout: 'state = running\npid = 4242\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const controller = new MacWakeDaemonController({
      userDataDir: '/tmp/userData',
      resourcesPath: '/app/resources',
      appVersion: '1.2.155',
      homeDir: '/Users/tester',
      uid: 501,
      platform: 'darwin',
      onWake: vi.fn(),
      fs,
      exec,
    });

    const before = await controller.getStatus();
    expect(before).toMatchObject({ supported: true, installed: false, running: false });

    const installed = await controller.installLaunchAgent();
    expect(installed).toMatchObject({ supported: true, installed: true, running: true });
    expect(fs.files.has(controller.plistPath)).toBe(true);
    const plist = fs.files.get(controller.plistPath)!.content;
    expect(plist).toContain(HEY_SOVRA_LAUNCH_AGENT_LABEL);
    expect(plist).toContain(pythonPath);
    expect(plist).toContain(scriptPath);
    expect(plist).toContain('/Users/tester/.local/bin:');
    expect(plist).toContain(`<key>${SOVRA_WAKE_DAEMON_HASH_ENV}</key>`);
    expect(exec).toHaveBeenCalledWith('launchctl', [
      'bootstrap',
      'gui/501',
      controller.plistPath,
    ]);

    const removed = await controller.uninstallLaunchAgent();
    expect(removed).toMatchObject({ supported: true, installed: false, running: false });
    expect(fs.files.has(controller.plistPath)).toBe(false);
  });

  it('falls back to dev appPath/resources/hey-sovra when process.resourcesPath does not contain wake_daemon.py', async () => {
    const devScriptPath = '/repo/apps/orkestra-desktop/resources/hey-sovra/wake_daemon.py';
    const pythonPath = '/tmp/userData/streaming-stt/venv/bin/python';
    const fs = createMemoryFs({
      [devScriptPath]: '# dev daemon',
      [pythonPath]: '# python',
    });
    const exec = vi.fn(async (_cmd: string, args: readonly string[]) => {
      if (args[0] === 'print') return { stdout: 'state = running\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });

    const controller = new MacWakeDaemonController({
      userDataDir: '/tmp/userData',
      resourcesPath: '/node_modules/electron/dist/Electron.app/Contents/Resources',
      appPath: '/repo/apps/orkestra-desktop',
      homeDir: '/Users/tester',
      uid: 501,
      platform: 'darwin',
      onWake: vi.fn(),
      fs,
      exec,
    });

    const status = await controller.installLaunchAgent();
    expect(status).toMatchObject({ supported: true, installed: true, running: true });
    const plist = fs.files.get(controller.plistPath)!.content;
    expect(plist).toContain(devScriptPath);
    expect(plist).toContain('/repo/apps/orkestra-desktop/resources');
  });

  it('refuses system python lacking sherpa_onnx/numpy while venv is installing, then auto-installs once venv is ready', async () => {
    const scriptPath = '/app/resources/hey-sovra/wake_daemon.py';
    const venvPython = '/tmp/userData/streaming-stt/venv/bin/python';
    const fs = createMemoryFs({
      [scriptPath]: '# daemon',
      '/usr/bin/python3': '# system python',
      '/opt/homebrew/bin/python3': '# brew python',
    });

    let loaded = false;
    const exec = vi.fn(async (cmd: string, args: readonly string[]) => {
      if (cmd === '/usr/bin/python3' || cmd === '/opt/homebrew/bin/python3') {
        throw new Error('ModuleNotFoundError: No module named sherpa_onnx');
      }
      if (cmd === venvPython) return { stdout: '', stderr: '' };
      if (args[0] === 'bootstrap') loaded = true;
      if (args[0] === 'bootout') loaded = false;
      if (args[0] === 'print') {
        if (!loaded) throw new Error('Could not find service');
        return { stdout: 'state = running\npid = 9001\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const controller = new MacWakeDaemonController({
      userDataDir: '/tmp/userData',
      resourcesPath: '/app/resources',
      homeDir: '/Users/tester',
      uid: 501,
      platform: 'darwin',
      onWake: vi.fn(),
      fs,
      exec,
    });

    const pending = await controller.installLaunchAgent();
    expect(pending).toMatchObject({ supported: true, installed: false, running: false });
    expect(fs.files.has(controller.plistPath)).toBe(false);

    // venv hazır olunca reconcileLaunchAgent / getStatus otomatik kurulumu tamamlar
    fs.files.set(venvPython, { content: '# ready venv python' });
    const reconciled = await controller.reconcileLaunchAgent();
    expect(reconciled).toBe(true);
    expect(fs.files.has(controller.plistPath)).toBe(true);
    expect(fs.files.get(controller.plistPath)!.content).toContain(venvPython);
  });

  it('automatically reconciles and kickstarts LaunchAgent inside startBridge when script or appVersion hash changes', async () => {
    const scriptPath = '/app/resources/hey-sovra/wake_daemon.py';
    const swiftPath = '/app/resources/hey-sovra/mic_capture.swift';
    const venvPython = '/tmp/userData/streaming-stt/venv/bin/python';
    const fs = createMemoryFs({
      [scriptPath]: '# daemon v1',
      [swiftPath]: '// swift v1',
      [venvPython]: '# venv python',
    });

    // Gerçek launchd gibi: bootout servisi kaldırır, bootstrap yeniden yükler.
    let loaded = true;
    const exec = vi.fn(async (_cmd: string, args: readonly string[]) => {
      if (args[0] === 'bootout') loaded = false;
      if (args[0] === 'bootstrap') loaded = true;
      if (args[0] === 'print') {
        if (!loaded) throw new Error('Could not find service');
        return { stdout: 'state = running\npid = 5150\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const controllerV1 = new MacWakeDaemonController({
      userDataDir: '/tmp/userData',
      resourcesPath: '/app/resources',
      appVersion: '1.2.154',
      homeDir: '/Users/tester',
      uid: 501,
      platform: 'darwin',
      onWake: vi.fn(),
      fs,
      exec,
    });

    await controllerV1.installLaunchAgent();
    const plistV1 = fs.files.get(controllerV1.plistPath)!.content;
    exec.mockClear();

    // Aynı sürüm ve içerikle startBridge gereksiz kickstart yapmaz
    await controllerV1.startBridge();
    expect(exec).not.toHaveBeenCalledWith('launchctl', expect.arrayContaining(['kickstart']));
    await controllerV1.stopBridge();

    // Yeni sürümde wake_daemon.py değişince startBridge plist'i otomatik günceller ve yeniden başlatır
    fs.files.set(scriptPath, { content: '# daemon v2 with media ducking' });
    const controllerV2 = new MacWakeDaemonController({
      userDataDir: '/tmp/userData',
      resourcesPath: '/app/resources',
      appVersion: '1.2.155',
      homeDir: '/Users/tester',
      uid: 501,
      platform: 'darwin',
      onWake: vi.fn(),
      fs,
      exec,
    });

    await controllerV2.startBridge();
    const plistV2 = fs.files.get(controllerV2.plistPath)!.content;
    expect(plistV2).not.toBe(plistV1);
    expect(exec).toHaveBeenCalledWith('launchctl', [
      'kickstart',
      '-k',
      `gui/501/${HEY_SOVRA_LAUNCH_AGENT_LABEL}`,
    ]);
    await controllerV2.stopBridge();
  });

  it('does not report running=true when launchctl print shows spawn scheduled or waiting crash-loop states', async () => {
    const plistPath = `/Users/tester/Library/LaunchAgents/${HEY_SOVRA_LAUNCH_AGENT_LABEL}.plist`;
    const fs = createMemoryFs({ [plistPath]: '<plist/>' });

    let launchctlOutput = 'state = spawn scheduled\nlast exit code = 1\n';
    const exec = vi.fn(async () => ({ stdout: launchctlOutput, stderr: '' }));

    const controller = new MacWakeDaemonController({
      userDataDir: '/tmp/userData',
      homeDir: '/Users/tester',
      uid: 501,
      platform: 'darwin',
      onWake: vi.fn(),
      fs,
      exec,
    });

    expect((await controller.getStatus()).running).toBe(false);

    launchctlOutput = 'state = waiting\n';
    expect((await controller.getStatus()).running).toBe(false);

    launchctlOutput = 'state = running\npid = 7777\n';
    expect((await controller.getStatus()).running).toBe(true);
  });

  it('acts as a safe no-op on non-macOS platforms', async () => {
    const fs = createMemoryFs();
    const exec = vi.fn();
    const controller = new MacWakeDaemonController({
      userDataDir: '/tmp/userData',
      platform: 'linux',
      homeDir: '/home/tester',
      onWake: vi.fn(),
      fs,
      exec,
    });

    const status = await controller.installLaunchAgent();
    expect(status).toMatchObject({ supported: false, installed: false, running: false });
    expect(exec).not.toHaveBeenCalled();
  });

  it('starts a localhost Bearer-protected wake bridge, writes bridge JSON atomically with mediaDuckOnWake, handles /wake, and cleans up on stop', async () => {
    const fs = createMemoryFs();
    const onWake = vi.fn();
    const onPartial = vi.fn();
    const controller = new MacWakeDaemonController({
      userDataDir: '/tmp/userData',
      homeDir: '/Users/tester',
      platform: 'darwin',
      onWake,
      onPartial,
      fs,
      exec: vi.fn(async () => ({ stdout: '', stderr: '' })),
    });

    const bridge = await controller.startBridge();
    expect(bridge).not.toBeNull();
    expect(fs.files.get(controller.primaryBridgePath)?.mode).toBe(0o600);
    // Atomik yazım: geçici .tmp dosyasına yazıp hedef üzerine rename etmeli
    expect(
      fs.renames.some(
        (entry) =>
          entry.from.startsWith(`${controller.primaryBridgePath}.tmp.`) &&
          entry.to === controller.primaryBridgePath
      )
    ).toBe(true);
    expect(
      [...fs.files.keys()].some((k) => k.includes('.tmp.'))
    ).toBe(false);

    // Yanlış token -> 401
    const unauth = await fetch(`http://127.0.0.1:${bridge!.port}/wake`, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ commandText: 'test' }),
    });
    expect(unauth.status).toBe(401);
    expect(onWake).not.toHaveBeenCalled();

    const partial = await fetch(`http://127.0.0.1:${bridge!.port}/partial`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bridge!.token}` },
      body: JSON.stringify({ text: 'bugün hava' }),
    });
    expect(partial.status).toBe(200);
    expect(onPartial).toHaveBeenCalledWith('bugün hava');
    expect(onWake).not.toHaveBeenCalled();

    // Doğru token -> 200 ve onWake tetiklenir
    const okRes = await fetch(`http://127.0.0.1:${bridge!.port}/wake`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bridge!.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ commandText: 'Can Seller AI testleri çalıştır' }),
    });
    expect(okRes.status).toBe(200);
    expect(onWake).toHaveBeenCalledWith({
      source: 'daemon',
      commandText: 'Can Seller AI testleri çalıştır',
    });

    // İki aşamalı uyandırma fazları (listening / cancelled) doğru ayrıştırılır
    const listeningRes = await fetch(`http://127.0.0.1:${bridge!.port}/wake`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bridge!.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ phase: 'listening', daemonCapturing: true }),
    });
    expect(listeningRes.status).toBe(200);
    expect(onWake).toHaveBeenLastCalledWith({
      source: 'daemon',
      phase: 'listening',
      daemonCapturing: true,
    });

    const cancelRes = await fetch(`http://127.0.0.1:${bridge!.port}/wake`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bridge!.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ phase: 'cancelled' }),
    });
    expect(cancelRes.status).toBe(200);
    expect(onWake).toHaveBeenLastCalledWith({
      source: 'daemon',
      phase: 'cancelled',
    });

    // Komut kaydı yalnız uygulamanın kendi clips klasöründen kabul edilir.
    const postWake = (body: Record<string, unknown>) =>
      fetch(`http://127.0.0.1:${bridge!.port}/wake`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bridge!.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    await postWake({
      phase: 'command',
      commandText: 'televizyonu kap',
      audioPath: '/tmp/userData/hey-sovra/clips/cmd-1.wav',
      audioHasWake: false,
    });
    expect(onWake).toHaveBeenLastCalledWith({
      source: 'daemon',
      phase: 'command',
      commandText: 'televizyonu kap',
      audioPath: '/tmp/userData/hey-sovra/clips/cmd-1.wav',
      audioHasWake: false,
    });
    for (const audioPath of [
      '/etc/passwd',
      '/tmp/userData/hey-sovra/clips/../bridge.json',
      '/tmp/userData/hey-sovra/clips/sub/cmd.wav',
      '/tmp/userData/hey-sovra/clips/cmd.txt',
    ]) {
      await postWake({ phase: 'command', commandText: 'saat kaç', audioPath, audioHasWake: true });
      expect(onWake).toHaveBeenLastCalledWith({
        source: 'daemon',
        phase: 'command',
        commandText: 'saat kaç',
      });
    }

    // Yankı bastırma, proje anahtar kelimeleri ve mediaDuckOnWake köprü JSON dosyalarına yazılır
    await controller.updateBridgeMeta({
      suppressUntilMs: 1_700_000_005_000,
      hotwords: ['Hey Sovra', 'Sovra', 'cansellerai', 'cansellerai', ' '],
      mediaDuckOnWake: false,
    });
    const writtenPrimary = JSON.parse(fs.files.get(controller.primaryBridgePath)!.content) as {
      suppressUntilMs: number;
      hotwords: string[];
      mediaDuckOnWake: boolean;
    };
    expect(writtenPrimary.suppressUntilMs).toBe(1_700_000_005_000);
    expect(writtenPrimary.hotwords).toEqual(['Hey Sovra', 'Sovra', 'cansellerai']);
    expect(writtenPrimary.mediaDuckOnWake).toBe(false);

    await controller.stopBridge();
    expect(fs.files.has(controller.primaryBridgePath)).toBe(false);
  });

  describe('"yalnızca benim sesim" (ses parmak izi)', () => {
    const scriptPath = '/app/resources/hey-sovra/wake_daemon.py';
    const gatePath = '/app/resources/hey-sovra/speaker_gate.py';
    const pythonPath = '/tmp/userData/streaming-stt/venv/bin/python';

    function makeController(
      runner: ReturnType<typeof vi.fn>,
      files: Record<string, string> = { [scriptPath]: '# d', [gatePath]: '# g', [pythonPath]: '#' }
    ) {
      const fs = createMemoryFs(files);
      const controller = new MacWakeDaemonController({
        userDataDir: '/tmp/userData',
        resourcesPath: '/app/resources',
        homeDir: '/Users/tester',
        uid: 501,
        platform: 'darwin',
        onWake: vi.fn(),
        fs,
        exec: vi.fn(async () => ({ stdout: '', stderr: '' })),
        speakerGateRunner: runner as never,
      });
      return { controller, fs };
    }

    it('verifySpeaker PCM sesi betiğe stdin ile verir ve eşik altını reddeder', async () => {
      const runner = vi.fn(async () => '{"ok": true, "verified": false, "score": 0.12}\n');
      const { controller } = makeController(runner);
      const pcm = Buffer.from([1, 2, 3, 4]);
      const result = await controller.verifySpeaker(pcm, 0.36);
      expect(result).toEqual({ checked: true, verified: false, score: 0.12 });
      expect(runner).toHaveBeenCalledWith(
        pythonPath,
        [gatePath, 'verify', '--threshold', '0.360'],
        expect.objectContaining({
          stdin: pcm,
          env: expect.objectContaining({ SOVRA_USER_DATA_DIR: '/tmp/userData' }),
        })
      );
    });

    it('verifySpeaker çok kısa (karar verilemeyen) sesi engellemez', async () => {
      const runner = vi.fn(
        async () => '{"ok": true, "verified": false, "score": null, "reason": "too-short"}'
      );
      const { controller } = makeController(runner);
      expect(await controller.verifySpeaker(Buffer.from([1, 2]), 0.36)).toEqual({
        checked: false,
        verified: true,
        score: null,
      });
    });

    it('verifySpeaker betik hata verirse ya da yoksa sesi engellemez', async () => {
      const failing = vi.fn(async () => {
        throw new Error('boom');
      });
      const { controller } = makeController(failing);
      expect(await controller.verifySpeaker(Buffer.from([1, 2]), 0.36)).toEqual({
        checked: false,
        verified: true,
        score: null,
      });

      const runner = vi.fn(async () => '{"ok": true, "verified": false, "score": 0.1}');
      const { controller: noGate } = makeController(runner, {
        [scriptPath]: '# d',
        [pythonPath]: '#',
      });
      expect(await noGate.verifySpeaker(Buffer.from([1, 2]), 0.36)).toMatchObject({
        checked: false,
        verified: true,
      });
      expect(runner).not.toHaveBeenCalled();
    });

    it('enrollSpeaker önce modeli hazırlar, kayıt sırasında servisi duraklatır ve sonra açar', async () => {
      const runner = vi.fn(async (_py: string, args: readonly string[]) => {
        if (args[1] === 'ensure-model') return '{"ok": true}';
        if (args[1] === 'enroll') return '{"ok": true, "enrolled": true, "voicedSeconds": 11.2}';
        return '{}';
      });
      const { controller } = makeController(runner);
      const metaSpy = vi.spyOn(controller, 'updateBridgeMeta');
      const result = await controller.enrollSpeaker(15);
      expect(result).toEqual({ ok: true, enrolled: true, voicedSeconds: 11.2 });
      expect(runner.mock.calls.map((call) => call[1][1])).toEqual(['ensure-model', 'enroll']);
      expect(runner.mock.calls[1][1]).toEqual([gatePath, 'enroll', '--seconds', '15']);
      expect(metaSpy.mock.calls[0][0].pauseUntilMs).toBeGreaterThan(Date.now());
      expect(metaSpy.mock.calls.at(-1)?.[0]).toEqual({ pauseUntilMs: 0 });
    });

    it('enrollSpeaker betiğin hata mesajını kullanıcıya iletir', async () => {
      const runner = vi.fn(async (_py: string, args: readonly string[]) =>
        args[1] === 'ensure-model'
          ? '{"ok": true}'
          : '{"ok": false, "error": "Yeterince konuşma duyulmadı (2.0 sn)."}'
      );
      const { controller } = makeController(runner);
      expect(await controller.enrollSpeaker(15)).toEqual({
        ok: false,
        enrolled: false,
        error: 'Yeterince konuşma duyulmadı (2.0 sn).',
      });
    });

    it('köprü dosyasına ses kilidi ve eşiğini yazar', async () => {
      const { controller, fs } = makeController(vi.fn());
      await controller.startBridge();
      await controller.updateBridgeMeta({ speakerLockEnabled: true, speakerLockThreshold: 0.46 });
      const written = JSON.parse(fs.files.get(controller.primaryBridgePath)!.content) as {
        speakerLockEnabled: boolean;
        speakerLockThreshold: number;
        pauseUntilMs?: number;
      };
      expect(written.speakerLockEnabled).toBe(true);
      expect(written.speakerLockThreshold).toBe(0.46);
      expect(written.pauseUntilMs).toBeUndefined();
      await controller.stopBridge();
    });
  });

  describe('TV arka plan ses filtresi ve kalıcı ses kapısı işçisi', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptDir = resolve(here, '../../../../../resources/hey-sovra');

    it('speaker_gate.py filter_owner_frames TV kuyruğunu, başlangıç/bitiş TV sesini keser ve saf TV klibini reddeder', () => {
      const pyCode = [
        'import io, json, math, sys, base64',
        'import numpy as np',
        `sys.path.insert(0, ${JSON.stringify(scriptDir)})`,
        'import speaker_gate as sg',
        '',
        'def make_frames(freq_hz, amp, count):',
        '    out = []',
        '    for idx in range(count):',
        '        t = (np.arange(sg.FRAME_SAMPLES, dtype=np.float32) + idx * sg.FRAME_SAMPLES) / sg.SAMPLE_RATE',
        '        sig = np.sin(2.0 * math.pi * freq_hz * t) * amp',
        '        pcm = np.clip(sig * 32767.0, -32768, 32767).astype(np.int16).tobytes()',
        '        out.append(pcm)',
        '    return out',
        '',
        'class FakeGate(sg.SpeakerGate):',
        '    def __init__(self):',
        '        self.np = np',
        '        self.centroid = np.array([1.0, 0.0], dtype=np.float32)',
        '        self.samples = np.array([[1.0, 0.0]], dtype=np.float32)',
        '        self.enrolled_flag = True',
        '    def reload_profile(self):',
        '        return self.enrolled_flag',
        '    def embed(self, samples):',
        '        spec = np.abs(np.fft.rfft(samples))',
        '        freqs = np.fft.rfftfreq(len(samples), 1.0 / sg.SAMPLE_RATE)',
        '        owner_e = float(spec[(freqs >= 150) & (freqs <= 350)].sum())',
        '        tv_e = float(spec[(freqs >= 900) & (freqs <= 1600)].sum())',
        '        return sg._normalize(np.array([owner_e + 1e-6, tv_e + 1e-6], dtype=np.float32))',
        '',
        'gate = FakeGate()',
        '# 1. Yüksek sesli "Hey Sovra" (0.8 sn) + daha kısık TV kuyruğu (3.2 sn)',
        'owner_wake = make_frames(220.0, 0.40, 8)',
        'tv_tail = make_frames(1200.0, 0.08, 32)',
        'wake_plus_tv = owner_wake + tv_tail',
        'filtered_wake, has_owner, best_sc = gate.filter_owner_frames(wake_plus_tv, 0.37)',
        'assert has_owner is True',
        'assert best_sc is not None and best_sc >= 0.37',
        'assert 6 <= len(filtered_wake) <= 14, f"unexpected wake len {len(filtered_wake)}"',
        'assert gate.score_trailing(wake_plus_tv, 10) < 0.2',
        '',
        '# 2. Başta TV (2.0 sn) + ortada kullanıcı (1.6 sn) + sonda TV (2.0 sn)',
        'lead_tv = make_frames(1200.0, 0.12, 20)',
        'mid_owner = make_frames(220.0, 0.25, 16)',
        'end_tv = make_frames(1200.0, 0.12, 20)',
        'sandwich = lead_tv + mid_owner + end_tv',
        'filtered_mid, mid_ok, _ = gate.filter_owner_frames(sandwich, 0.37)',
        'assert mid_ok is True',
        'assert 12 <= len(filtered_mid) <= 22, f"unexpected mid len {len(filtered_mid)}"',
        'assert gate.score_frames(filtered_mid) >= 0.7',
        '',
        '# 3. Saf TV klibi reddedilir',
        'pure_tv = make_frames(1200.0, 0.15, 30)',
        'filtered_tv, tv_ok, tv_sc = gate.filter_owner_frames(pure_tv, 0.37)',
        'assert tv_ok is False',
        'assert filtered_tv == []',
        'assert tv_sc is not None and tv_sc < 0.37',
        '',
        '# 4. serve_loop NDJSON protokolü (ping, owner verify, tv verify, too-short, bad json, EOF)',
        'owner_b64 = base64.b64encode(b"".join(make_frames(220.0, 0.25, 10))).decode("ascii")',
        'tv_b64 = base64.b64encode(b"".join(make_frames(1200.0, 0.20, 10))).decode("ascii")',
        'short_b64 = base64.b64encode(b"\\x00\\x00" * 100).decode("ascii")',
        'req_lines = "\\n".join([',
        '    json.dumps({"cmd": "ping"}),',
        '    json.dumps({"cmd": "verify", "threshold": 0.37, "pcm16Base64": owner_b64}),',
        '    json.dumps({"cmd": "verify", "threshold": 0.37, "pcm16Base64": tv_b64}),',
        '    json.dumps({"cmd": "verify", "threshold": 0.37, "pcm16Base64": short_b64}),',
        '    "not-valid-json",',
        ']) + "\\n"',
        'out_buf = io.StringIO()',
        'rc = sg.serve_loop(gate, stdin=io.StringIO(req_lines), stdout=out_buf)',
        'assert rc == 0',
        'replies = [json.loads(line) for line in out_buf.getvalue().splitlines() if line.strip()]',
        'assert len(replies) == 5',
        'assert replies[0] == {"ok": True}',
        'assert replies[1]["ok"] is True and replies[1]["verified"] is True and replies[1]["score"] >= 0.8',
        'assert replies[2]["ok"] is True and replies[2]["verified"] is False and replies[2]["score"] < 0.2',
        'assert replies[3]["ok"] is True and replies[3]["verified"] is False and replies[3]["score"] is None and replies[3]["reason"] == "too-short"',
        'assert replies[4]["ok"] is False',
        'print(json.dumps({"ok": True, "wakeLen": len(filtered_wake), "midLen": len(filtered_mid)}))',
      ].join('\n');

      const stdout = execFileSync('python3', ['-c', pyCode], { encoding: 'utf8' });
      const parsed = JSON.parse(stdout.trim()) as { ok: boolean; wakeLen: number; midLen: number };
      expect(parsed.ok).toBe(true);
      expect(parsed.wakeLen).toBeLessThanOrEqual(14);
      expect(parsed.midLen).toBeLessThanOrEqual(22);
    });

    it('yakın komutun iki ucunu korur, duraklama ve TV sesini ayırır, yalnız uyandırmayı doğrular', () => {
      const pyCode = [
        'import json, math, os, sys, threading, time',
        'import numpy as np',
        `sys.path.insert(0, ${JSON.stringify(scriptDir)})`,
        'import speaker_gate as sg',
        'import wake_daemon as wd',
        '',
        'def make_frames(freq_hz, amp, count):',
        '    out = []',
        '    for idx in range(count):',
        '        t = (np.arange(wd.FRAME_SAMPLES, dtype=np.float32) + idx * wd.FRAME_SAMPLES) / wd.SAMPLE_RATE',
        '        sig = np.sin(2.0 * math.pi * freq_hz * t) * amp',
        '        pcm = np.clip(sig * 32767.0, -32768, 32767).astype(np.int16).tobytes()',
        '        out.append(pcm)',
        '    return out',
        '',
        'class FakeGate(sg.SpeakerGate):',
        '    def __init__(self):',
        '        self.np = np',
        '        self.centroid = np.array([1.0, 0.0], dtype=np.float32)',
        '        self.samples = np.array([[1.0, 0.0]], dtype=np.float32)',
        '    def reload_profile(self):',
        '        return True',
        '    def embed(self, samples):',
        '        spec = np.abs(np.fft.rfft(samples))',
        '        freqs = np.fft.rfftfreq(len(samples), 1.0 / sg.SAMPLE_RATE)',
        '        owner_e = float(spec[(freqs >= 150) & (freqs <= 350)].sum())',
        '        tv_e = float(spec[(freqs >= 900) & (freqs <= 1600)].sum())',
        '        return sg._normalize(np.array([owner_e + 1e-6, tv_e + 1e-6], dtype=np.float32))',
        '',
        'gate = FakeGate()',
        'lock = wd.SpeakerLock()',
        'lock._gate = gate',
        'cache = {',
        '    "checked_at": time.monotonic() + 3600.0,',
        '    "suppress_until_ms": 0.0,',
        '    "hotwords": [],',
        '    "media_duck_on_wake": False,',
        '    "speaker_lock_enabled": True,',
        '    "speaker_lock_threshold": 0.37,',
        '}',
        '',
        'tv = make_frames(1200.0, 0.026, 12)',
        'first = make_frames(220.0, 0.18, 16)',
        'last = make_frames(260.0, 0.09, 6)',
        'frames = tv + first + tv + last + tv * 2',
        'r_fd, w_fd = os.pipe()',
        'def feed():',
        '    try:',
        '        for fr in frames:',
        '            os.write(w_fd, fr)',
        '    except BrokenPipeError:',
        '        pass',
        '    finally:',
        '        os.close(w_fd)',
        't = threading.Thread(target=feed, daemon=True)',
        't.start()',
        'class FakeProc:',
        '    def __init__(self, fd):',
        '        self.stdout = os.fdopen(fd, "rb", buffering=0)',
        'proc = FakeProc(r_fd)',
        'try:',
        '    captured, _floor, ok = wd._capture_followup_command(',
        '        proc, np, 0.004, cache, wake_peak_rms=0.22',
        '    )',
        'finally:',
        '    proc.stdout.close()',
        '    t.join(timeout=2.0)',
        'assert ok is True',
        'assert captured[3:19] == first',
        'assert captured[23] == bytes(wd.FRAME_BYTES)',
        'assert captured[31:37] == last',
        'assert len(captured) == 41',
        'assert wd._verify_wake(first + tv * 4, lock, cache, np)',
        'assert not wd._verify_wake(tv + first * 3, lock, cache, np)',
        '',
        '# 3. Kayan uyandırma: 56 kare sürekli TV (uyandırma yok) -> tampon 15 kareye yuvarlanır',
        'tv_56 = make_frames(1200.0, 0.08, 56)',
        'hit, _cap, _cmd, _phr, rolled, new_floor = wd._check_rolling_wake(',
        '    tv_56, 0.004, 0.0, 10.0, np, lambda _f: "haber bülteni devam ediyor"',
        ')',
        'assert hit is False',
        'assert len(rolled) == 15',
        'assert new_floor > 0.004',
        'print(json.dumps({"ok": True, "captured": len(captured)}))',
      ].join('\n');

      const stdout = execFileSync('python3', ['-c', pyCode], { encoding: 'utf8' });
      const parsed = JSON.parse(stdout.trim()) as {
        ok: boolean;
        captured: number;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.captured).toBe(41);
    });

    it('MacWakeDaemonController kalıcı serve işçisini yeniden kullanır, çökmede tekil doğrulamaya düşer ve dispose ile kapatır', async () => {
      const tmp = await mkdtemp(join(tmpdir(), 'mac-wake-worker-'));
      try {
        const resDir = join(tmp, 'resources');
        const heyDir = join(resDir, 'hey-sovra');
        const binDir = join(resDir, 'streaming-stt', 'venv', 'bin');
        const userDataDir = join(tmp, 'userData');
        const logPath = join(userDataDir, 'worker-events.log');
        await mkdir(heyDir, { recursive: true });
        await mkdir(binDir, { recursive: true });
        await mkdir(userDataDir, { recursive: true });

        const pyShim = join(binDir, 'python');
        await writeFile(pyShim, '#!/bin/sh\nexec python3 "$@"\n', 'utf8');
        await chmod(pyShim, 0o755);

        const fakeGateScript = join(heyDir, 'speaker_gate.py');
        await writeFile(
          fakeGateScript,
          [
            'import base64, json, os, sys, time',
            'log_path = os.path.join(os.environ["SOVRA_USER_DATA_DIR"], "worker-events.log")',
            'def log(entry):',
            '    with open(log_path, "a", encoding="utf-8") as fh:',
            '        fh.write(json.dumps(entry) + "\\n")',
            'cmd = sys.argv[1] if len(sys.argv) > 1 else ""',
            'if cmd == "serve":',
            '    log({"event": "serve_start", "pid": os.getpid()})',
            '    while True:',
            '        line = sys.stdin.readline()',
            '        if not line:',
            '            break',
            '        req = json.loads(line)',
            '        raw = base64.b64decode(req.get("pcm16Base64", ""))',
            '        if raw == b"CRASH":',
            '            log({"event": "serve_crash", "pid": os.getpid()})',
            '            sys.exit(2)',
            '        if raw == b"HANG":',
            '            time.sleep(2.0)',
            '            continue',
            '        thr = float(req.get("threshold", 0.37))',
            '        score = 0.62 if raw == b"OWNER" else 0.14',
            '        sys.stdout.write(json.dumps({"ok": True, "verified": score >= thr, "score": score, "threshold": thr}) + "\\n")',
            '        sys.stdout.flush()',
            '    log({"event": "serve_eof", "pid": os.getpid()})',
            'elif cmd == "verify":',
            '    raw = sys.stdin.buffer.read()',
            '    log({"event": "oneshot_verify", "pid": os.getpid(), "len": len(raw)})',
            '    sys.stdout.write(json.dumps({"ok": True, "verified": True, "score": 0.55}) + "\\n")',
            '    sys.stdout.flush()',
          ].join('\n'),
          'utf8'
        );

        const controller = new MacWakeDaemonController({
          userDataDir,
          resourcesPath: resDir,
          homeDir: tmp,
          platform: 'darwin',
          onWake: vi.fn(),
          exec: vi.fn(async () => ({ stdout: '', stderr: '' })),
          speakerWorkerTimeoutMs: 250,
        });

        try {
          // 1. Paralel çağrılar tek kalıcı işçi üzerinden sıralı ve hatasız geçer
          const [r1, r2] = await Promise.all([
            controller.verifySpeaker(Buffer.from('OWNER'), 0.37),
            controller.verifySpeaker(Buffer.from('TV'), 0.37),
          ]);
          expect(r1).toEqual({ checked: true, verified: true, score: 0.62 });
          expect(r2).toEqual({ checked: true, verified: false, score: 0.14 });

          const eventsAfterReuse = (await readFile(logPath, 'utf8'))
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as { event: string; pid: number });
          const serveStarts = eventsAfterReuse.filter((e) => e.event === 'serve_start');
          expect(serveStarts).toHaveLength(1);
          const firstPid = serveStarts[0]!.pid;

          // 2. İşçi çökerse tekil doğrulamaya düşer ve sonucu yine döner
          const rCrash = await controller.verifySpeaker(Buffer.from('CRASH'), 0.37);
          expect(rCrash).toEqual({ checked: true, verified: true, score: 0.55 });

          // 3. Yeni çağrıda kalıcı işçi yeniden başlar; zaman aşımında öldürülüp tekil doğrulamaya düşer
          const rHang = await controller.verifySpeaker(Buffer.from('HANG'), 0.37);
          expect(rHang).toEqual({ checked: true, verified: true, score: 0.55 });

          // 4. Tekrar sağlıklı çağrı -> yeni kalıcı işçi ayakta; dispose() işçiyi temizce kapatır
          const rAgain = await controller.verifySpeaker(Buffer.from('OWNER'), 0.37);
          expect(rAgain).toEqual({ checked: true, verified: true, score: 0.62 });

          const beforeDispose = (await readFile(logPath, 'utf8'))
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as { event: string; pid: number });
          const lastServePid = beforeDispose.filter((e) => e.event === 'serve_start').at(-1)!.pid;
          expect(lastServePid).not.toBe(firstPid);
          expect(beforeDispose.filter((e) => e.event === 'oneshot_verify')).toHaveLength(2);

          await controller.dispose();

          // İşçinin gerçekten kapandığını doğrula (sinyal 0 -> ESRCH beklenir)
          let stillAlive = true;
          for (let i = 0; i < 20; i += 1) {
            try {
              process.kill(lastServePid, 0);
              await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
            } catch {
              stillAlive = false;
              break;
            }
          }
          expect(stillAlive).toBe(false);
        } finally {
          await controller.dispose();
        }
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    });

    it('tek nefeslik komutları ve duraksamayı korur, düşük sesli TV sürerken dinlemeyi bitirir', () => {
      const pyCode = [
        'import json, math, sys, time',
        'import numpy as np',
        `sys.path.insert(0, ${JSON.stringify(scriptDir)})`,
        'import wake_daemon as wd',
        '',
        'def make_frames(freq_hz, amp, count):',
        '    out = []',
        '    for idx in range(count):',
        '        t = (np.arange(wd.FRAME_SAMPLES, dtype=np.float32) + idx * wd.FRAME_SAMPLES) / wd.SAMPLE_RATE',
        '        sig = np.sin(2.0 * math.pi * freq_hz * t) * amp',
        '        pcm = np.clip(sig * 32767.0, -32768, 32767).astype(np.int16).tobytes()',
        '        out.append(pcm)',
        '    return out',
        'for count in (50, 170):',
        '    tracker = wd.RollingWakeTracker()',
        '    owner_50 = make_frames(220.0, 0.25, count)',
        '    buf = []',
        '    noise_floor = 0.004',
        '    def decode_long(frs):',
        '        if len(frs) >= 50:',
        '            return "Hey Sovra bugünkü bütün toplantı notlarını özetle ve e-posta taslağı hazırla"',
        '        return "Hey Sovra bugünkü bütün"',
        '    for idx, fr in enumerate(owner_50, start=1):',
        '        buf.append(fr)',
        '        rms = wd._pcm16_rms(fr, np)',
        '        hit, _cap, _cmd, _phr, buf, noise_floor = tracker.step(',
        '            buf, rms, noise_floor, 0.0, 10.0, np, decode_long,',
        '        )',
        '        assert hit is False, f"unexpected early cut at frame {idx}"',
        '        if idx == 28:',
        '            assert tracker.armed is True',
        '    assert len(buf) == count',
        '    full_text = decode_long(buf)',
        '    matched, cmd, _phr = wd.detect_hey_sovra_wake(full_text)',
        '    assert matched is True and "e-posta taslağı hazırla" in cmd',
        '    tracker.reset()',
        '    assert tracker.armed is False',
        '',
        'tracker_drop = wd.RollingWakeTracker()',
        'owner_cmd = make_frames(220.0, 0.30, 28)',
        'quieter_tv = make_frames(1200.0, 0.07, 22)',
        'buf = []',
        'noise_floor = 0.004',
        'drop_cut_at = None',
        'drop_cap = []',
        'drop_cmd = ""',
        'def decode_cmd_drop(frs):',
        '    return "Hey Sovra saat kaç"',
        'for idx, fr in enumerate(owner_cmd + quieter_tv, start=1):',
        '    buf.append(fr)',
        '    rms = wd._pcm16_rms(fr, np)',
        '    assert rms >= wd._vad_threshold(noise_floor)',
        '    hit, cap, cmd, _phr, buf, noise_floor = tracker_drop.step(',
        '        buf, rms, noise_floor, 0.0, 10.0, np, decode_cmd_drop,',
        '    )',
        '    if idx == 28:',
        '        assert hit is False and tracker_drop.armed is True',
        '    if hit:',
        '        drop_cut_at = idx',
        '        drop_cap = cap',
        '        drop_cmd = cmd',
        '        break',
        'assert drop_cut_at == 50',
        'assert len(drop_cap) == 32',
        'assert drop_cmd == "saat kaç"',
        'assert tracker_drop.armed is False',
        'print(json.dumps({"ok": True, "dropCut": drop_cut_at, "dropLen": len(drop_cap)}))',
      ].join('\n');

      const stdout = execFileSync('python3', ['-c', pyCode], { encoding: 'utf8' });
      const parsed = JSON.parse(stdout.trim()) as {
        ok: boolean;
        dropCut: number;
        dropLen: number;
      };
      expect(parsed).toEqual({ ok: true, dropCut: 50, dropLen: 32 });
    });

    it('speaker_gate.py çoklu örnek tutarlılığı, yabancı boşluk köprüleme yasağı ve >=1.6 sn pencereli verify kontrolü çalışır', () => {
      const pyCode = [
        'import base64, io, json, math, sys',
        'import numpy as np',
        `sys.path.insert(0, ${JSON.stringify(scriptDir)})`,
        'import speaker_gate as sg',
        '',
        'def make_frames(freq_hz, amp, count):',
        '    out = []',
        '    for idx in range(count):',
        '        t = (np.arange(sg.FRAME_SAMPLES, dtype=np.float32) + idx * sg.FRAME_SAMPLES) / sg.SAMPLE_RATE',
        '        sig = np.sin(2.0 * math.pi * freq_hz * t) * amp',
        '        pcm = np.clip(sig * 32767.0, -32768, 32767).astype(np.int16).tobytes()',
        '        out.append(pcm)',
        '    return out',
        '',
        '# 1. score_samples centroid + top_k_mean harmanı ve self.samples=None uyumluluğu',
        'class SampleBlendGate(sg.SpeakerGate):',
        '    def __init__(self, samples_arr):',
        '        self.np = np',
        '        self.centroid = sg._normalize(np.array([1.0, 0.0, 0.0], dtype=np.float32))',
        '        self.samples = samples_arr',
        '    def embed(self, samples):',
        '        # centroid ile ~0.39, ama kayıt örneklerinin her biriyle ~0.27 benzerlik',
        '        return sg._normalize(np.array([0.39, 0.0, math.sqrt(1.0 - 0.39**2)], dtype=np.float32))',
        '',
        'enrolled_samples = np.array([',
        '    sg._normalize(np.array([0.70, 0.71, 0.0], dtype=np.float32)),',
        '    sg._normalize(np.array([0.70, -0.71, 0.0], dtype=np.float32)),',
        '    sg._normalize(np.array([0.70, 0.71, 0.0], dtype=np.float32)),',
        '    sg._normalize(np.array([0.70, -0.71, 0.0], dtype=np.float32)),',
        '], dtype=np.float32)',
        'one_sec = np.frombuffer(b"".join(make_frames(220.0, 0.25, 10)), dtype=np.int16).astype(np.float32) / 32768.0',
        'gate_centroid_only = SampleBlendGate(None)',
        'gate_blended = SampleBlendGate(enrolled_samples)',
        'sc_centroid = gate_centroid_only.score_samples(one_sec)',
        'sc_blended = gate_blended.score_samples(one_sec)',
        'assert sc_centroid >= 0.37, f"expected centroid score >= 0.37, got {sc_centroid}"',
        'assert sc_blended < 0.37, f"expected blended score < 0.37 to reject TV impostor, got {sc_blended}"',
        '',
        '# 2. filter_owner_frames yabancı baskın aralıkta asla köprüleme yapmaz',
        'class FreqGate(sg.SpeakerGate):',
        '    def __init__(self):',
        '        self.np = np',
        '        self.centroid = np.array([1.0, 0.0], dtype=np.float32)',
        '        self.samples = np.array([[1.0, 0.0]], dtype=np.float32)',
        '    def reload_profile(self):',
        '        return True',
        '    def embed(self, samples):',
        '        spec = np.abs(np.fft.rfft(samples))',
        '        freqs = np.fft.rfftfreq(len(samples), 1.0 / sg.SAMPLE_RATE)',
        '        owner_e = float(spec[(freqs >= 150) & (freqs <= 350)].sum())',
        '        tv_e = float(spec[(freqs >= 900) & (freqs <= 1600)].sum())',
        '        return sg._normalize(np.array([owner_e + 1e-6, tv_e + 1e-6], dtype=np.float32))',
        '',
        'fg = FreqGate()',
        '# 1.2 sn sahip + 0.7 sn baskın TV + 1.2 sn sahip -> ortadaki yabancı boşluk köprülenmemeli',
        'gap_clip = make_frames(220.0, 0.25, 12) + make_frames(1200.0, 0.60, 7) + make_frames(220.0, 0.25, 12)',
        'gap_filtered, gap_ok, _ = fg.filter_owner_frames(gap_clip, 0.37)',
        'assert gap_ok is True',
        'assert len(gap_filtered) < len(gap_clip), f"foreign gap must not be bridged ({len(gap_filtered)}/{len(gap_clip)})"',
        '# Kısa sessiz duraksama (0.4 sn) ise normal şekilde köprülenir',
        'silence_gap_clip = make_frames(220.0, 0.25, 12) + [b"\\x00\\x00" * sg.FRAME_SAMPLES] * 4 + make_frames(220.0, 0.25, 12)',
        'silence_filtered, silence_ok, _ = fg.filter_owner_frames(silence_gap_clip, 0.37)',
        'assert silence_ok is True and len(silence_filtered) == len(silence_gap_clip)',
        '',
        '# 3. serve_loop verify >= 1.6 sn klipte pencereli kontrol: saf sahip geçer, sahip+TV kuyruğu ve TV+sahip reddedilir',
        'pure_owner_24 = base64.b64encode(b"".join(make_frames(220.0, 0.25, 24))).decode("ascii")',
        'owner_plus_tv_24 = base64.b64encode(b"".join(make_frames(220.0, 0.35, 10) + make_frames(1200.0, 0.15, 14))).decode("ascii")',
        'tv_plus_owner_24 = base64.b64encode(b"".join(make_frames(1200.0, 0.25, 18) + make_frames(220.0, 0.30, 6))).decode("ascii")',
        'req_lines = "\\n".join([',
        '    json.dumps({"cmd": "verify", "threshold": 0.37, "pcm16Base64": pure_owner_24}),',
        '    json.dumps({"cmd": "verify", "threshold": 0.37, "pcm16Base64": owner_plus_tv_24}),',
        '    json.dumps({"cmd": "verify", "threshold": 0.37, "pcm16Base64": tv_plus_owner_24}),',
        ']) + "\\n"',
        'out_buf = io.StringIO()',
        'assert sg.serve_loop(fg, stdin=io.StringIO(req_lines), stdout=out_buf) == 0',
        'replies = [json.loads(line) for line in out_buf.getvalue().splitlines() if line.strip()]',
        'assert replies[0]["verified"] is True and replies[0]["score"] >= 0.8',
        'assert replies[1]["verified"] is False and replies[1]["score"] < 0.37',
        'assert replies[2]["verified"] is False and replies[2]["score"] < 0.37',
        'print(json.dumps({"ok": True, "scCentroid": sc_centroid, "scBlended": sc_blended, "gapLen": len(gap_filtered)}))',
      ].join('\n');

      const stdout = execFileSync('python3', ['-c', pyCode], { encoding: 'utf8' });
      const parsed = JSON.parse(stdout.trim()) as {
        ok: boolean;
        scCentroid: number;
        scBlended: number;
        gapLen: number;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.scCentroid).toBeGreaterThanOrEqual(0.37);
      expect(parsed.scBlended).toBeLessThan(0.37);
      expect(parsed.gapLen).toBeLessThan(30);
    });

    it('yalın uyandırmaya erken yanıt verir, komutun içindeki duraklamada bekler', () => {
      const pyCode = [
        'import sys',
        `sys.path.insert(0, ${JSON.stringify(scriptDir)})`,
        'import wake_daemon as wd',
        'frames = [bytes(wd.FRAME_BYTES)] * 15',
        'calls = []',
        'def decode(blocks):',
        '    calls.append(len(blocks))',
        '    return "Hey Sovra!"',
        'for quiet in range(5): assert not wd._early_bare_wake(frames, quiet, decode)',
        'assert not calls',
        'assert wd._early_bare_wake(frames, 5, decode) == "hey sovra"',
        'assert calls == [15]',
        'for phrase in ("Hey Sovra yarın sabah", "he sonra görüşürüz", ""):',
        '    assert not wd._early_bare_wake(frames, 5, lambda _: phrase)',
        'assert len(frames) == 15 and wd.SILENCE_FRAMES_TO_END == 22',
      ].join('\n');
      execFileSync('python3', ['-c', pyCode], { encoding: 'utf8' });
    });

    it('yanlış uyanmaları reddeder, ilk heceyi ve 12 saniyeyi geçen komutu korur', () => {
      const pyCode = [
        'import json, math, os, sys, threading, time',
        'import numpy as np',
        `sys.path.insert(0, ${JSON.stringify(scriptDir)})`,
        'import wake_daemon as wd',
        '',
        '# 1. detect_hey_sovra_wake hizalaması',
        'for bad_phrase in ("he sonra görüşürüz", "he sofra kuruldu", "he sora bakarız"):',
        '    matched, _, _ = wd.detect_hey_sovra_wake(bad_phrase)',
        '    assert matched is False, f"unexpected wake match for {bad_phrase!r}"',
        'for good_phrase in ("he sovra saat kaç", "hey sonra saat kaç", "ey sofra durum ne", "hey sovra"):',
        '    matched, _, _ = wd.detect_hey_sovra_wake(good_phrase)',
        '    assert matched is True, f"expected wake match for {good_phrase!r}"',
        '',
        'from types import SimpleNamespace',
        'cache = {"checked_at": time.monotonic() + 3600.0, "speaker_lock_enabled": True}',
        'voice = np.full(wd.FRAME_SAMPLES, 5000, dtype=np.int16).tobytes()',
        'quiet = bytes(wd.FRAME_BYTES)',
        'def capture(seq):',
        '    frames = iter(seq)',
        '    wd._read_audio_frame = lambda *_: next(frames, None)',
        '    return wd._capture_followup_command(SimpleNamespace(stdout=True), np, 0.004, cache, wake_peak_rms=0.2)',
        'captured, _, ok = capture([voice] * 170 + [quiet] * 24)',
        'assert ok and captured[:170] == [voice] * 170',
        'normal = np.full(wd.FRAME_SAMPLES, 1000, dtype=np.int16).tobytes()',
        'started, _, ok = capture([normal] * 8 + [quiet] * 24)',
        'assert ok and started[:8] == [normal] * 8',
        'lower = np.full(wd.FRAME_SAMPLES, 750, dtype=np.int16).tobytes()',
        'continued, _, ok = capture([voice] * 5 + [lower] * 28 + [quiet] * 24)',
        'assert ok and continued[5:33] == [lower] * 28',
        'soft = np.full(wd.FRAME_SAMPLES, 480, dtype=np.int16).tobytes()',
        'soft_end, _, ok = capture([voice] * 5 + [soft] * 6 + [quiet] * 22)',
        'assert ok and soft_end[5:11] == [soft] * 6',
        'tv_end, _, ok = capture([voice] * 5 + [soft] * 26)',
        'assert ok and len(tv_end) < len(soft_end) and tv_end[-1] == quiet',
        'empty, _, ok = capture([voice] + [quiet] * 80)',
        'assert ok and not empty',
        'empty, _, ok = capture([np.full(wd.FRAME_SAMPLES, 600, dtype=np.int16).tobytes()] * 80)',
        'assert ok and not empty',
        'print(json.dumps({"ok": True, "captured": len(captured)}))',
      ].join('\n');

      const stdout = execFileSync('python3', ['-c', pyCode], { encoding: 'utf8' });
      const parsed = JSON.parse(stdout.trim()) as { ok: boolean; captured: number };
      expect(parsed.ok).toBe(true);
      expect(parsed.captured).toBeGreaterThanOrEqual(6);
    });

    it('MacWakeDaemonController kalıcı işçi ayaktayken python paket kontrolünü önbellekten kullanır ve çökme sonrası yeniler', async () => {
      const tmp = await mkdtemp(join(tmpdir(), 'mac-wake-cache-'));
      try {
        const resDir = join(tmp, 'resources');
        const heyDir = join(resDir, 'hey-sovra');
        const binDir = join(resDir, 'streaming-stt', 'venv', 'bin');
        const userDataDir = join(tmp, 'userData');
        await mkdir(heyDir, { recursive: true });
        await mkdir(binDir, { recursive: true });
        await mkdir(userDataDir, { recursive: true });

        const pyShim = join(binDir, 'python');
        await writeFile(pyShim, '#!/bin/sh\nexec python3 "$@"\n', 'utf8');
        await chmod(pyShim, 0o755);

        const fakeGateScript = join(heyDir, 'speaker_gate.py');
        await writeFile(
          fakeGateScript,
          [
            'import base64, json, sys',
            'cmd = sys.argv[1] if len(sys.argv) > 1 else ""',
            'if cmd == "serve":',
            '    while True:',
            '        line = sys.stdin.readline()',
            '        if not line:',
            '            break',
            '        req = json.loads(line)',
            '        raw = base64.b64decode(req.get("pcm16Base64", ""))',
            '        if raw == b"CRASH":',
            '            sys.exit(2)',
            '        thr = float(req.get("threshold", 0.37))',
            '        score = 0.65 if raw == b"OWNER" else 0.10',
            '        sys.stdout.write(json.dumps({"ok": True, "verified": score >= thr, "score": score, "threshold": thr}) + "\\n")',
            '        sys.stdout.flush()',
            'elif cmd == "verify":',
            '    sys.stdin.buffer.read()',
            '    sys.stdout.write(json.dumps({"ok": True, "verified": True, "score": 0.58}) + "\\n")',
            '    sys.stdout.flush()',
          ].join('\n'),
          'utf8'
        );

        const exec = vi.fn(async () => ({ stdout: '', stderr: '' }));
        const controller = new MacWakeDaemonController({
          userDataDir,
          resourcesPath: resDir,
          homeDir: tmp,
          platform: 'darwin',
          onWake: vi.fn(),
          exec,
          speakerWorkerTimeoutMs: 500,
        });

        try {
          // Ardışık 3 verifySpeaker çağrısında python bağımlılık kontrolü (exec) yalnızca 1 kez yapılır
          expect(await controller.verifySpeaker(Buffer.from('OWNER'), 0.37)).toEqual({
            checked: true,
            verified: true,
            score: 0.65,
          });
          expect(exec).toHaveBeenCalledTimes(1);

          expect(await controller.verifySpeaker(Buffer.from('TV'), 0.37)).toEqual({
            checked: true,
            verified: false,
            score: 0.1,
          });
          expect(exec).toHaveBeenCalledTimes(1);

          expect(await controller.verifySpeaker(Buffer.from('OWNER'), 0.37)).toEqual({
            checked: true,
            verified: true,
            score: 0.65,
          });
          expect(exec).toHaveBeenCalledTimes(1);

          // İşçi çökünce önbellek temizlenir ve tekil yedek için çalışma zamanı yeniden çözümlenir
          expect(await controller.verifySpeaker(Buffer.from('CRASH'), 0.37)).toEqual({
            checked: true,
            verified: true,
            score: 0.58,
          });
          expect(exec.mock.calls.length).toBeGreaterThanOrEqual(2);
          const countAfterCrash = exec.mock.calls.length;

          // Yeniden önbelleğe alınan çalışma zamanı sonraki kalıcı işçi çağrısında tekrar exec tetiklemez
          expect(await controller.verifySpeaker(Buffer.from('OWNER'), 0.37)).toEqual({
            checked: true,
            verified: true,
            score: 0.65,
          });
          expect(await controller.verifySpeaker(Buffer.from('TV'), 0.37)).toEqual({
            checked: true,
            verified: false,
            score: 0.1,
          });
          expect(exec.mock.calls.length).toBe(countAfterCrash);
        } finally {
          await controller.dispose();
        }
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    });

    it('ses parmak izi işçisi masaüstünde 90 sn, SOVRA_HEADLESS=1 iken 6 saat boşta bekleme süresi kullanır', () => {
      expect(resolveSpeakerGateIdleUnloadMs({})).toBe(DESKTOP_SPEAKER_GATE_IDLE_UNLOAD_MS);
      expect(DESKTOP_SPEAKER_GATE_IDLE_UNLOAD_MS).toBe(90_000);
      expect(resolveSpeakerGateIdleUnloadMs({ SOVRA_HEADLESS: '1' })).toBe(
        HEADLESS_SPEAKER_GATE_IDLE_UNLOAD_MS
      );
      expect(HEADLESS_SPEAKER_GATE_IDLE_UNLOAD_MS).toBe(6 * 60 * 60_000);
    });

    it('MacWakeDaemonController ses parmak izi işçisini boşta kalınca otomatik kapatır ve yeni istekte temizce yeniden başlatır', async () => {
      const tmp = await mkdtemp(join(tmpdir(), 'mac-wake-idle-'));
      try {
        const resDir = join(tmp, 'resources');
        const heyDir = join(resDir, 'hey-sovra');
        const binDir = join(resDir, 'streaming-stt', 'venv', 'bin');
        const userDataDir = join(tmp, 'userData');
        const logPath = join(userDataDir, 'worker-events.log');
        await mkdir(heyDir, { recursive: true });
        await mkdir(binDir, { recursive: true });
        await mkdir(userDataDir, { recursive: true });

        const pyShim = join(binDir, 'python');
        await writeFile(pyShim, '#!/bin/sh\nexec python3 "$@"\n', 'utf8');
        await chmod(pyShim, 0o755);

        const fakeGateScript = join(heyDir, 'speaker_gate.py');
        await writeFile(
          fakeGateScript,
          [
            'import base64, json, os, sys',
            'log_path = os.path.join(os.environ["SOVRA_USER_DATA_DIR"], "worker-events.log")',
            'def log(entry):',
            '    with open(log_path, "a", encoding="utf-8") as fh:',
            '        fh.write(json.dumps(entry) + "\\n")',
            'cmd = sys.argv[1] if len(sys.argv) > 1 else ""',
            'if cmd == "serve":',
            '    log({"event": "serve_start", "pid": os.getpid()})',
            '    while True:',
            '        line = sys.stdin.readline()',
            '        if not line:',
            '            break',
            '        req = json.loads(line)',
            '        raw = base64.b64decode(req.get("pcm16Base64", ""))',
            '        thr = float(req.get("threshold", 0.37))',
            '        score = 0.62 if raw == b"OWNER" else 0.14',
            '        sys.stdout.write(json.dumps({"ok": True, "verified": score >= thr, "score": score, "threshold": thr}) + "\\n")',
            '        sys.stdout.flush()',
            '    log({"event": "serve_eof", "pid": os.getpid()})',
            'elif cmd == "verify":',
            '    sys.stdin.buffer.read()',
            '    log({"event": "oneshot_verify", "pid": os.getpid()})',
            '    sys.stdout.write(json.dumps({"ok": True, "verified": True, "score": 0.55}) + "\\n")',
            '    sys.stdout.flush()',
          ].join('\n'),
          'utf8'
        );

        const exec = vi.fn(async () => ({ stdout: '', stderr: '' }));
        const controller = new MacWakeDaemonController({
          userDataDir,
          resourcesPath: resDir,
          homeDir: tmp,
          platform: 'darwin',
          onWake: vi.fn(),
          exec,
          speakerWorkerTimeoutMs: 500,
          speakerWorkerIdleUnloadMs: 120,
        });

        try {
          const r1 = await controller.verifySpeaker(Buffer.from('OWNER'), 0.37);
          expect(r1).toEqual({ checked: true, verified: true, score: 0.62 });

          const events1 = (await readFile(logPath, 'utf8'))
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as { event: string; pid: number });
          const firstStarts = events1.filter((e) => e.event === 'serve_start');
          expect(firstStarts).toHaveLength(1);
          const firstPid = firstStarts[0]!.pid;

          // Boşta süre (120 ms) dolunca ilk işçi kendiliğinden kapanmalı.
          let firstAlive = true;
          for (let i = 0; i < 40; i += 1) {
            try {
              process.kill(firstPid, 0);
              await new Promise((resolveDelay) => setTimeout(resolveDelay, 40));
            } catch {
              firstAlive = false;
              break;
            }
          }
          expect(firstAlive).toBe(false);

          // Yeni doğrulama isteğinde tekil yedeğe düşmeden taze kalıcı işçi başlatılmalı.
          const r2 = await controller.verifySpeaker(Buffer.from('TV'), 0.37);
          expect(r2).toEqual({ checked: true, verified: false, score: 0.14 });

          const events2 = (await readFile(logPath, 'utf8'))
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as { event: string; pid: number });
          const allStarts = events2.filter((e) => e.event === 'serve_start');
          expect(allStarts).toHaveLength(2);
          const secondPid = allStarts[1]!.pid;
          expect(secondPid).not.toBe(firstPid);
          expect(events2.filter((e) => e.event === 'oneshot_verify')).toHaveLength(0);
          // Çalışma zamanı önbelleği korunduğu için python paket kontrolü tekrar edilmez.
          expect(exec).toHaveBeenCalledTimes(1);

          await controller.dispose();
          let secondAlive = true;
          for (let i = 0; i < 30; i += 1) {
            try {
              process.kill(secondPid, 0);
              await new Promise((resolveDelay) => setTimeout(resolveDelay, 40));
            } catch {
              secondAlive = false;
              break;
            }
          }
          expect(secondAlive).toBe(false);
        } finally {
          await controller.dispose();
        }
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    });
  });
});
