import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ok } from '@orkestra/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultDesktopAppPermissions, type DesktopAppPermissionKey } from '../api';
import { buildDesktopAppDocument } from './app-document';
import {
  DesktopAppsService,
  type DesktopAppPermissionPromptOutcome,
  type DesktopAppsHostAdapter,
} from './desktop-apps-service';
import {
  buildDesktopAppIconSvg,
  buildIcnsFromPng,
  buildIcoFromPng,
  buildSolidFallbackPng,
} from './icon-generator';

function createFakeHost(overrides?: {
  promptDecision?: (input: {
    appId: string;
    appName: string;
    permission: DesktopAppPermissionKey;
    reason?: string;
    isCodeUpdateReapproval?: boolean;
  }) => DesktopAppPermissionPromptOutcome;
}) {
  const openWindows = new Set<string>();
  const menuBars = new Map<string, { title?: string; tooltip?: string }>();
  const shortcuts = new Map<string, Map<string, () => void>>();
  const notifications: Array<{ title: string; body: string }> = [];
  const emitted: Array<{ appId: string; type: string; payload?: unknown }> = [];
  const revealed: string[] = [];
  let clipboardText = '';

  const promptPermission = vi.fn(async (input) =>
    overrides?.promptDecision ? overrides.promptDecision(input) : ('deny' as const)
  );

  const host: DesktopAppsHostAdapter = {
    openWindow: vi.fn(async ({ app }) => {
      openWindows.add(app.id);
    }),
    reloadWindow: vi.fn(async () => undefined),
    closeWindow: vi.fn(async (appId) => {
      openWindows.delete(appId);
    }),
    showWindow: vi.fn(async (appId) => {
      openWindows.add(appId);
    }),
    hideWindow: vi.fn(async () => undefined),
    setAlwaysOnTop: vi.fn(async () => undefined),
    setBadge: vi.fn(async () => undefined),
    isWindowOpen: (appId) => openWindows.has(appId),
    sendNotification: vi.fn(async ({ title, body }) => {
      notifications.push({ title, body });
    }),
    enableMenuBar: vi.fn(async ({ appId, title, tooltip }) => {
      menuBars.set(appId, { title, tooltip });
    }),
    updateMenuBarTitle: vi.fn(async (appId, title) => {
      const cur = menuBars.get(appId) ?? {};
      menuBars.set(appId, { ...cur, title });
    }),
    updateMenuBarTooltip: vi.fn(async (appId, tooltip) => {
      const cur = menuBars.get(appId) ?? {};
      menuBars.set(appId, { ...cur, tooltip });
    }),
    updateMenuBarItems: vi.fn(async () => undefined),
    disableMenuBar: vi.fn(async (appId) => {
      menuBars.delete(appId);
    }),
    isMenuBarActive: (appId) => menuBars.has(appId),
    registerShortcut: vi.fn((appId, accelerator, onTrigger) => {
      let map = shortcuts.get(appId);
      if (!map) {
        map = new Map();
        shortcuts.set(appId, map);
      }
      map.set(accelerator, onTrigger);
      return true;
    }),
    unregisterShortcut: vi.fn((appId, accelerator) => {
      shortcuts.get(appId)?.delete(accelerator);
    }),
    unregisterAllShortcuts: vi.fn((appId) => {
      shortcuts.delete(appId);
    }),
    emitToApp: vi.fn((appId, event) => {
      emitted.push({ appId, ...event });
    }),
    promptPermission,
    readClipboardText: () => clipboardText,
    writeClipboardText: (text) => {
      clipboardText = text;
    },
    openExternalUrl: vi.fn(async () => undefined),
    revealPathInFolder: vi.fn((targetPath) => {
      revealed.push(targetPath);
    }),
  };

  return {
    host,
    openWindows,
    menuBars,
    shortcuts,
    notifications,
    emitted,
    revealed,
    promptPermission,
  };
}

describe('DesktopAppsService & helpers', () => {
  let tmpRoot: string;
  let storeDir: string;
  let appsDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'sovra-desktop-apps-'));
    storeDir = join(tmpRoot, 'store');
    appsDir = join(tmpRoot, 'Sovra Apps');
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it('generates valid SVG, PNG, ICNS and ICO icons', () => {
    const svg = buildDesktopAppIconSvg({
      emoji: '📋',
      accentColor: '#ea580c',
      backgroundColor: '#241813',
    });
    expect(svg).toContain('<svg');
    expect(svg).toContain('📋');

    const png = buildSolidFallbackPng('#ea580c');
    expect(png.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    );

    const icns = buildIcnsFromPng(png, 'ic09');
    expect(icns.subarray(0, 4).toString('ascii')).toBe('icns');
    expect(icns.subarray(8, 12).toString('ascii')).toBe('ic09');
    expect(icns.readUInt32BE(4)).toBe(icns.length);

    const ico = buildIcoFromPng(png, 256);
    expect(ico.readUInt16LE(0)).toBe(0);
    expect(ico.readUInt16LE(2)).toBe(1);
    expect(ico.readUInt16LE(4)).toBe(1);
  });

  it('builds strict CSP document for default tier and extended CSP for app/full tiers', () => {
    const defaultDoc = buildDesktopAppDocument({
      appId: 'a1',
      title: 'Test',
      rawHtml: '<div>Merhaba</div>',
      permissions: defaultDesktopAppPermissions('default'),
    });
    expect(defaultDoc).toContain("connect-src 'none'");
    expect(defaultDoc).toContain('<div>Merhaba</div>');

    const appDoc = buildDesktopAppDocument({
      appId: 'a2',
      title: 'Siparişler',
      rawHtml: '<!doctype html><html><head></head><body><h1>Sipariş</h1></body></html>',
      permissions: defaultDesktopAppPermissions('app'),
    });
    expect(appDoc).toContain('connect-src');
    expect(appDoc).not.toContain("connect-src 'none'");
    expect(appDoc).toContain('<h1>Sipariş</h1>');
  });

  it('installs a macOS .app bundle with Info.plist, AppIcon.icns and deep-link launcher, then cleanly uninstalls', async () => {
    const fake = createFakeHost();
    const service = new DesktopAppsService({
      rootDir: storeDir,
      appsRootDir: appsDir,
      platform: 'darwin',
      deepLinkScheme: 'orkestra',
      host: fake.host,
    });

    const installed = await service.install({
      name: 'Sipariş Takibi',
      description: 'Günlük gönderim listesi',
      html: '<h1>Siparişler</h1>',
      source: {
        kind: 'widget',
        conversationId: 'conv-1',
        widgetId: 'w-1',
        title: 'Sipariş Takibi',
      },
      permissions: defaultDesktopAppPermissions('app'),
      launchAfterInstall: true,
    });

    expect(installed.success).toBe(true);
    if (!installed.success) return;

    const appInfo = installed.data;
    expect(appInfo.osBundlePath).toBe(join(appsDir, 'Sipariş Takibi.app'));
    expect(appInfo.isRunning).toBe(true);

    const plist = await readFile(join(appInfo.osBundlePath!, 'Contents', 'Info.plist'), 'utf8');
    expect(plist).toContain('<string>Sipariş Takibi</string>');
    expect(plist).toContain(`<string>${appInfo.id}</string>`);

    const icns = await readFile(
      join(appInfo.osBundlePath!, 'Contents', 'Resources', 'AppIcon.icns')
    );
    expect(icns.subarray(0, 4).toString('ascii')).toBe('icns');

    const launcherPath = join(appInfo.osBundlePath!, 'Contents', 'MacOS', 'launcher');
    const launcher = await readFile(launcherPath, 'utf8');
    expect(launcher).toContain(`orkestra://desktop-app/${appInfo.id}`);
    const launcherStat = await stat(launcherPath);
    expect(launcherStat.mode & 0o111).not.toBe(0);

    // Aynı kaynaktan kurulu uygulama tespiti
    const found = await service.findBySource({
      kind: 'widget',
      conversationId: 'conv-1',
      widgetId: 'w-1',
    });
    expect(found?.id).toBe(appInfo.id);

    // Kaldırma: .app paketi, çalışan pencere ve depolama silinir
    const removed = await service.uninstall(appInfo.id);
    expect(removed.success).toBe(true);
    await expect(access(appInfo.osBundlePath!)).rejects.toThrow();
    expect(await service.list()).toEqual([]);

    await service.dispose();
  });

  it('enforces tiered permissions, runtime prompts, storage, menuBar, shortcuts, AI, connectors and full computer access', async () => {
    let nextDecision: DesktopAppPermissionPromptOutcome = 'deny';
    const fake = createFakeHost({ promptDecision: () => nextDecision });
    const aiComplete = vi.fn(async () => ok({ text: '3 sipariş bekliyor', model: 'test-model' }));
    const connectors = {
      listServers: vi.fn(async () => [{ name: 'gmail', transport: 'http', enabled: true }]),
      listTools: vi.fn(async () => [{ name: 'list_messages', description: 'Mesajları listele' }]),
      callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] })),
    };

    const service = new DesktopAppsService({
      rootDir: storeDir,
      appsRootDir: appsDir,
      platform: 'darwin',
      host: fake.host,
      ai: { complete: aiComplete },
      connectors,
    });

    const res = await service.install({
      name: 'İzin Testi',
      html: '<p>test</p>',
      source: { kind: 'inline', label: 'test' },
      permissions: defaultDesktopAppPermissions('default'),
      launchAfterInstall: true,
    });
    expect(res.success).toBe(true);
    if (!res.success) return;
    const appId = res.data.id;

    // 1. Default kademede kalıcı depolama (storage) izin sormadan çalışır
    await service.invokeBridge(appId, 'storage.set', { key: 'count', value: 42 });
    expect(await service.invokeBridge(appId, 'storage.get', { key: 'count' })).toBe(42);
    expect(await service.invokeBridge(appId, 'storage.keys')).toEqual(['count']);

    // 2. Bildirim izni kapalıyken kullanıcı "Verme" derse reddedilir
    nextDecision = 'deny';
    await expect(
      service.invokeBridge(appId, 'notifications.send', { title: 'Test', body: 'Merhaba' })
    ).rejects.toThrow(/İzin reddedildi/);
    expect(fake.promptPermission).toHaveBeenCalledTimes(1);

    // 3. Kullanıcı "İzin ver" (kalıcı) derse hem izin kaydedilir hem bildirim gider
    nextDecision = 'allow-always';
    await service.invokeBridge(appId, 'notifications.send', {
      title: 'Hazır',
      body: 'Sipariş tamam',
    });
    expect(fake.notifications).toEqual([{ title: 'Hazır', body: 'Sipariş tamam' }]);
    const updatedInfo = await service.get(appId);
    expect(updatedInfo.success && updatedInfo.data.permissions.notifications).toBe(true);
    expect(updatedInfo.success && updatedInfo.data.permissions.tier).toBe('app');

    // 4. Menü çubuğu ve global kısayollar
    await service.invokeBridge(appId, 'menuBar.enable', { title: '24:59' });
    expect(fake.menuBars.get(appId)?.title).toBe('24:59');
    await service.invokeBridge(appId, 'menuBar.setTitle', { title: '24:58' });
    expect(fake.menuBars.get(appId)?.title).toBe('24:58');

    const sc = (await service.invokeBridge(appId, 'shortcuts.register', {
      accelerator: 'CommandOrControl+Shift+9',
      id: 'quick-toggle',
    })) as { registered: boolean };
    expect(sc.registered).toBe(true);
    fake.shortcuts.get(appId)?.get('CommandOrControl+Shift+9')?.();
    expect(fake.emitted.some((e) => e.type === 'shortcut-trigger')).toBe(true);

    // 5. AI & Bağlayıcılar
    const aiOut = (await service.invokeBridge(appId, 'ai.complete', {
      prompt: 'Özetle',
    })) as { text: string; model: string };
    expect(aiOut.text).toBe('3 sipariş bekliyor');
    const afterAi = await service.get(appId);
    expect(afterAi.success && afterAi.data.aiRequestCount).toBe(1);

    expect(await service.invokeBridge(appId, 'connectors.list')).toHaveLength(1);
    await service.invokeBridge(appId, 'connectors.callTool', {
      server: 'gmail',
      tool: 'list_messages',
      arguments: { limit: 5 },
    });
    expect(connectors.callTool).toHaveBeenCalledWith('gmail', 'list_messages', { limit: 5 });

    // 6. Tam Bilgisayar Erişimi (fs + childProcess)
    const testFile = join(tmpRoot, 'notes.txt');
    await service.invokeBridge(appId, 'fs.writeText', { path: testFile, content: 'Sovra OK' });
    expect(await service.invokeBridge(appId, 'fs.readText', { path: testFile })).toBe('Sovra OK');

    const execOut = (await service.invokeBridge(appId, 'childProcess.exec', {
      command: process.execPath,
      args: ['-e', 'process.stdout.write("hello-desktop")'],
    })) as { exitCode: number; stdout: string };
    expect(execOut.exitCode).toBe(0);
    expect(execOut.stdout).toBe('hello-desktop');

    await service.dispose();
  });

  it('live-syncs from source file and requires re-approval for elevated permissions after code changes', async () => {
    let promptCount = 0;
    let lastReapprovalFlag = false;
    const fake = createFakeHost({
      promptDecision: (input) => {
        promptCount += 1;
        lastReapprovalFlag = Boolean(input.isCodeUpdateReapproval);
        return 'deny';
      },
    });

    const sourceHtmlPath = join(tmpRoot, 'tool.html');
    await writeFile(sourceHtmlPath, '<h1>v1</h1>', 'utf8');

    const service = new DesktopAppsService({
      rootDir: storeDir,
      appsRootDir: appsDir,
      platform: 'darwin',
      host: fake.host,
    });

    const installed = await service.install({
      name: 'Canlı Araç',
      html: '<h1>v1</h1>',
      source: { kind: 'file', filePath: sourceHtmlPath },
      permissions: defaultDesktopAppPermissions('full'),
      launchAfterInstall: true,
    });
    expect(installed.success).toBe(true);
    if (!installed.success) return;
    const appId = installed.data.id;
    expect(installed.data.pendingReapproval).toBe(false);

    // Kaynak dosyayı güncelle ve eşitle
    await writeFile(sourceHtmlPath, '<h1>v2-updated</h1>', 'utf8');
    const synced = await service.syncFromSource(appId);
    expect(synced.success).toBe(true);
    if (!synced.success) return;
    expect(synced.data.updated).toBe(true);
    expect(synced.data.app.pendingReapproval).toBe(true);
    expect(fake.host.reloadWindow).toHaveBeenCalledWith(appId);

    // Kod değiştiği için yüksek izin çağrısı yeniden onay ister
    await expect(
      service.invokeBridge(appId, 'notifications.send', { title: 'Test', body: 'x' })
    ).rejects.toThrow(/İzin reddedildi/);
    expect(promptCount).toBe(1);
    expect(lastReapprovalFlag).toBe(true);

    // Kullanıcı yeniden onayladıktan sonra normal çalışır
    const approved = await service.approveUpdate(appId);
    expect(approved.success && approved.data.pendingReapproval).toBe(false);
    await service.invokeBridge(appId, 'notifications.send', { title: 'Onaylı', body: 'Tamam' });
    expect(fake.notifications).toHaveLength(1);

    await service.dispose();
  });
});
