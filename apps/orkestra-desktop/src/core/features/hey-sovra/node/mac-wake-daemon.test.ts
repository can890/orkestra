import { describe, expect, it, vi } from 'vitest';
import {
  HEY_SOVRA_LAUNCH_AGENT_LABEL,
  MacWakeDaemonController,
  type MacWakeDaemonFs,
} from './mac-wake-daemon';

function createMemoryFs(initialFiles: Record<string, string> = {}): MacWakeDaemonFs & {
  files: Map<string, { content: string; mode?: number }>;
} {
  const files = new Map<string, { content: string; mode?: number }>();
  for (const [k, v] of Object.entries(initialFiles)) {
    files.set(k, { content: v });
  }
  return {
    files,
    mkdir: vi.fn(async () => {}),
    writeFile: vi.fn(async (path, data, opts) => {
      files.set(path, { content: data, mode: opts?.mode });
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
  it('installs, reports running status, and uninstalls LaunchAgent on macOS', async () => {
    const scriptPath = '/app/resources/hey-sovra/wake_daemon.py';
    const pythonPath = '/tmp/userData/streaming-stt/venv/bin/python';
    const fs = createMemoryFs({
      [scriptPath]: '# daemon',
      [pythonPath]: '# python',
    });

    let loaded = false;
    const exec = vi.fn(async (_cmd: string, args: readonly string[]) => {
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

  it('starts a localhost Bearer-protected wake bridge, handles /wake, and cleans up on stop', async () => {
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

    // Yankı bastırma ve proje anahtar kelimeleri köprü JSON dosyalarına yazılır
    await controller.updateBridgeMeta({
      suppressUntilMs: 1_700_000_005_000,
      hotwords: ['Hey Sovra', 'Sovra', 'cansellerai', 'cansellerai', ' '],
    });
    const writtenPrimary = JSON.parse(fs.files.get(controller.primaryBridgePath)!.content) as {
      suppressUntilMs: number;
      hotwords: string[];
    };
    expect(writtenPrimary.suppressUntilMs).toBe(1_700_000_005_000);
    expect(writtenPrimary.hotwords).toEqual(['Hey Sovra', 'Sovra', 'cansellerai']);

    await controller.stopBridge();
    expect(fs.files.has(controller.primaryBridgePath)).toBe(false);
  });
});
