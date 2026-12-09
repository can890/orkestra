import { describe, expect, it, vi } from 'vitest';
import {
  HEY_SOVRA_LAUNCH_AGENT_LABEL,
  MacWakeDaemonController,
  SOVRA_WAKE_DAEMON_HASH_ENV,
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
    const controller = new MacWakeDaemonController({
      userDataDir: '/tmp/userData',
      homeDir: '/Users/tester',
      platform: 'darwin',
      onWake,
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
});
