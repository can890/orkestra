import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { access, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { err, ok, type Result } from '@orkestra/shared';
import type { Logger } from '@orkestra/shared/logger';
import {
  DESKTOP_APP_MAX_HTML_BYTES,
  defaultDesktopAppPermissions,
  hasElevatedPermissions,
  normalizeDesktopAppPermissions,
  type DesktopAppError,
  type DesktopAppEvent,
  type DesktopAppIconSpec,
  type DesktopAppInfo,
  type DesktopAppPermissionKey,
  type DesktopAppPermissions,
  type DesktopAppSource,
  type DesktopAppWindowOptions,
} from '../api';
import { buildDesktopAppDocument } from './app-document';
import { DesktopAppsStore, type StoredDesktopAppRecord } from './desktop-apps-store';
import {
  DEFAULT_DESKTOP_APP_ICON,
  buildDesktopAppIconSvg,
  buildSolidFallbackPng,
} from './icon-generator';
import { installOsAppBundle, uninstallOsAppBundle } from './os-installer';

export type DesktopAppPermissionPromptOutcome = 'allow-always' | 'allow-session' | 'deny';

export interface DesktopAppMenuItemInput {
  readonly id?: string;
  readonly label?: string;
  readonly type?: 'normal' | 'separator';
  readonly enabled?: boolean;
  readonly checked?: boolean;
}

export interface DesktopAppConnectorSummary {
  readonly name: string;
  readonly transport: string;
  readonly enabled: boolean;
}

export interface DesktopAppConnectorToolSummary {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
}

export interface DesktopAppsConnectorsAdapter {
  listServers(): Promise<DesktopAppConnectorSummary[]>;
  listTools(serverName: string): Promise<DesktopAppConnectorToolSummary[]>;
  callTool(serverName: string, toolName: string, args: Record<string, unknown>): Promise<unknown>;
}

export interface DesktopAppsAiAdapter {
  complete(input: {
    prompt: string;
    systemPrompt?: string;
    maxTokens?: number;
    temperature?: number;
  }): Promise<Result<{ text: string; model: string }, { message: string }>>;
}

export interface DesktopAppsHostAdapter {
  rasterizeIconSvg?(svg: string, size: number): Promise<Buffer | null>;
  openWindow(input: { app: DesktopAppInfo; iconPngPath: string; onClosed(): void }): Promise<void>;
  reloadWindow(appId: string): Promise<void>;
  closeWindow(appId: string): Promise<void>;
  showWindow(appId: string): Promise<void>;
  hideWindow(appId: string): Promise<void>;
  setAlwaysOnTop(appId: string, enabled: boolean): Promise<void>;
  setBadge(appId: string, text: string): Promise<void>;
  isWindowOpen(appId: string): boolean;
  sendNotification(input: {
    appId: string;
    appName: string;
    title: string;
    body: string;
    silent?: boolean;
    iconPngPath?: string;
    onClick?: () => void;
  }): Promise<void>;
  enableMenuBar(input: {
    appId: string;
    appName: string;
    iconPngPath: string;
    title?: string;
    tooltip?: string;
    items?: readonly DesktopAppMenuItemInput[];
    onShowWindow(): void;
    onQuitApp(): void;
    onItemClick(itemId: string): void;
    onTrayClick(): void;
  }): Promise<void>;
  updateMenuBarTitle(appId: string, title: string): Promise<void>;
  updateMenuBarTooltip(appId: string, tooltip: string): Promise<void>;
  updateMenuBarItems(
    appId: string,
    items: readonly DesktopAppMenuItemInput[],
    handlers: {
      onShowWindow(): void;
      onQuitApp(): void;
      onItemClick(itemId: string): void;
    }
  ): Promise<void>;
  disableMenuBar(appId: string): Promise<void>;
  isMenuBarActive(appId: string): boolean;
  registerShortcut(appId: string, accelerator: string, onTrigger: () => void): boolean;
  unregisterShortcut(appId: string, accelerator: string): void;
  unregisterAllShortcuts(appId: string): void;
  emitToApp(appId: string, event: { type: string; payload?: unknown }): void;
  promptPermission(input: {
    appId: string;
    appName: string;
    permission: DesktopAppPermissionKey;
    reason?: string;
    isCodeUpdateReapproval?: boolean;
  }): Promise<DesktopAppPermissionPromptOutcome>;
  readClipboardText(): string;
  writeClipboardText(text: string): void;
  openExternalUrl(url: string): Promise<void>;
  revealPathInFolder(targetPath: string): void;
}

export interface DesktopAppsServiceDeps {
  readonly rootDir: string;
  readonly host: DesktopAppsHostAdapter;
  readonly ai?: DesktopAppsAiAdapter;
  readonly connectors?: DesktopAppsConnectorsAdapter;
  readonly logger?: Logger;
  readonly appsRootDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly deepLinkScheme?: string;
  readonly now?: () => number;
}

const DEFAULT_WINDOW_OPTIONS: DesktopAppWindowOptions = {
  width: 920,
  height: 680,
  alwaysOnTop: false,
  startInMenuBar: false,
};

const MAX_EXEC_OUTPUT_BYTES = 1024 * 1024;
const MAX_EXEC_TIMEOUT_MS = 60_000;
const MAX_FS_READ_BYTES = 8 * 1024 * 1024;

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return base || 'sovra-app';
}

function expandUserPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return resolve(trimmed);
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class DesktopAppsService {
  private readonly store: DesktopAppsStore;
  private records = new Map<string, StoredDesktopAppRecord>();
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private readonly listeners = new Set<(event: DesktopAppEvent) => void>();
  private readonly sessionGrants = new Map<string, Set<DesktopAppPermissionKey>>();
  private readonly shortcutMap = new Map<string, Map<string, string>>(); // appId -> (accelerator -> shortcutId)
  private readonly fileWatchers = new Map<string, { watcher: FSWatcher; timer?: NodeJS.Timeout }>();
  private disposed = false;

  constructor(private readonly deps: DesktopAppsServiceDeps) {
    this.store = new DesktopAppsStore(deps.rootDir);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  subscribe(listener: (event: DesktopAppEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: DesktopAppEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Dinleyici hatası diğer abonelikleri durdurmamalı.
      }
    }
  }

  async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    if (!this.initPromise) {
      this.initPromise = this.loadAll();
    }
    await this.initPromise;
  }

  private async loadAll(): Promise<void> {
    const items = await this.store.loadRegistry();
    this.records.clear();
    for (const item of items) {
      this.records.set(item.id, item);
      this.attachSourceWatcher(item);
    }
    this.initialized = true;
  }

  private async persist(): Promise<void> {
    const ordered = [...this.records.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    await this.store.saveRegistry(ordered);
  }

  private toInfo(record: StoredDesktopAppRecord): DesktopAppInfo {
    const pendingReapproval =
      record.codeHash !== record.approvedCodeHash && hasElevatedPermissions(record.permissions);
    return {
      ...record,
      pendingReapproval,
      isRunning:
        this.deps.host.isWindowOpen(record.id) || this.deps.host.isMenuBarActive(record.id),
      isMenuBarActive: this.deps.host.isMenuBarActive(record.id),
    };
  }

  async list(): Promise<DesktopAppInfo[]> {
    await this.ensureInitialized();
    return [...this.records.values()]
      .sort((a, b) => (b.lastLaunchedAt ?? b.updatedAt) - (a.lastLaunchedAt ?? a.updatedAt))
      .map((record) => this.toInfo(record));
  }

  async get(id: string): Promise<Result<DesktopAppInfo, DesktopAppError>> {
    await this.ensureInitialized();
    const record = this.records.get(id);
    if (!record) return err({ code: 'not-found', message: 'Kurulu uygulama bulunamadı.' });
    return ok(this.toInfo(record));
  }

  async findBySource(query: {
    kind: 'widget' | 'file' | 'inline';
    filePath?: string;
    conversationId?: string;
    widgetId?: string;
    title?: string;
  }): Promise<DesktopAppInfo | null> {
    await this.ensureInitialized();
    for (const record of this.records.values()) {
      if (record.source.kind !== query.kind) continue;
      if (query.kind === 'file' && record.source.kind === 'file' && query.filePath) {
        if (resolve(record.source.filePath) === resolve(query.filePath)) {
          return this.toInfo(record);
        }
      }
      if (query.kind === 'widget' && record.source.kind === 'widget') {
        if (query.widgetId && record.source.widgetId === query.widgetId) {
          return this.toInfo(record);
        }
        if (
          query.conversationId &&
          query.title &&
          record.source.conversationId === query.conversationId &&
          record.source.title.trim().toLowerCase() === query.title.trim().toLowerCase()
        ) {
          return this.toInfo(record);
        }
      }
    }
    return null;
  }

  private async rasterizeIcon(icon: DesktopAppIconSpec): Promise<{ svg: string; png: Buffer }> {
    const svg = buildDesktopAppIconSvg(icon, 512);
    let png: Buffer | null = null;
    if (this.deps.host.rasterizeIconSvg) {
      try {
        png = await this.deps.host.rasterizeIconSvg(svg, 512);
      } catch (error) {
        this.deps.logger?.warn(
          'Masaüstü uygulaması simgesi rasterize edilemedi, yedek kullanılıyor',
          {
            error: error instanceof Error ? error.message : String(error),
          }
        );
      }
    }
    if (!png || png.length === 0) {
      png = buildSolidFallbackPng(icon.accentColor);
    }
    return { svg, png };
  }

  async install(input: {
    existingId?: string;
    name: string;
    description?: string;
    html: string;
    icon?: DesktopAppIconSpec;
    source: DesktopAppSource;
    permissions?: DesktopAppPermissions;
    window?: Partial<DesktopAppWindowOptions>;
    launchAfterInstall?: boolean;
  }): Promise<Result<DesktopAppInfo, DesktopAppError>> {
    await this.ensureInitialized();
    const cleanName = input.name.trim();
    if (!cleanName) {
      return err({ code: 'invalid-input', message: 'Uygulama adı boş olamaz.' });
    }
    const htmlBytes = Buffer.byteLength(input.html, 'utf8');
    if (htmlBytes === 0) {
      return err({ code: 'invalid-input', message: 'Uygulama içeriği boş olamaz.' });
    }
    if (htmlBytes > DESKTOP_APP_MAX_HTML_BYTES) {
      return err({
        code: 'too-large',
        message: `Uygulama içeriği en fazla ${Math.round(DESKTOP_APP_MAX_HTML_BYTES / 1024 / 1024)} MB olabilir.`,
      });
    }

    const existing = input.existingId ? this.records.get(input.existingId) : undefined;
    const id = existing?.id ?? randomUUID().replace(/-/g, '').slice(0, 16);
    const slug = slugify(cleanName);
    const icon = input.icon ?? existing?.icon ?? DEFAULT_DESKTOP_APP_ICON;
    const permissions = normalizeDesktopAppPermissions(
      input.permissions ?? existing?.permissions ?? defaultDesktopAppPermissions('app')
    );
    const windowOptions: DesktopAppWindowOptions = {
      ...DEFAULT_WINDOW_OPTIONS,
      ...(existing?.window ?? {}),
      ...(input.window ?? {}),
    };
    const codeHash = sha256(input.html);
    const now = this.now();

    const { svg, png } = await this.rasterizeIcon(icon);
    await this.store.writeAppFiles({ appId: id, html: input.html, iconSvg: svg, iconPng: png });

    // Ad değiştiyse eski OS paketini temizle
    if (existing?.osBundlePath && existing.name !== cleanName) {
      await uninstallOsAppBundle(existing.osBundlePath, {
        platform: this.deps.platform,
        appsRootDir: this.deps.appsRootDir,
      });
    }

    let osBundlePath: string | null = existing?.osBundlePath ?? null;
    try {
      const installed = await installOsAppBundle({
        id,
        name: cleanName,
        slug,
        pngIcon: png,
        platform: this.deps.platform,
        appsRootDir: this.deps.appsRootDir,
        deepLinkScheme: this.deps.deepLinkScheme,
      });
      osBundlePath = installed.bundlePath;
    } catch (error) {
      return err({
        code: 'os-install-failed',
        message: `İşletim sistemi uygulaması oluşturulamadı: ${error instanceof Error ? error.message : String(error)}`,
      });
    }

    const record: StoredDesktopAppRecord = {
      id,
      name: cleanName,
      slug,
      description: (input.description ?? existing?.description ?? '').trim(),
      icon,
      source: input.source,
      permissions,
      window: windowOptions,
      codeHash,
      // Kurulum anında kullanıcı izinleri açıkça seçtiği için mevcut kod hash'i onaylıdır.
      approvedCodeHash: codeHash,
      osBundlePath,
      aiRequestCount: existing?.aiRequestCount ?? 0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      lastLaunchedAt: existing?.lastLaunchedAt ?? null,
      codeSizeBytes: htmlBytes,
    };

    this.records.set(id, record);
    await this.persist();
    this.attachSourceWatcher(record);
    this.emit({ type: 'changed' });

    if (existing && this.deps.host.isWindowOpen(id)) {
      await this.deps.host.reloadWindow(id).catch(() => undefined);
    }

    if (input.launchAfterInstall !== false) {
      const launched = await this.launch(id);
      if (launched.success) return launched;
    }

    return ok(this.toInfo(record));
  }

  async updateCode(input: {
    id: string;
    html: string;
    autoApprove?: boolean;
  }): Promise<Result<DesktopAppInfo, DesktopAppError>> {
    await this.ensureInitialized();
    const record = this.records.get(input.id);
    if (!record) return err({ code: 'not-found', message: 'Kurulu uygulama bulunamadı.' });
    const htmlBytes = Buffer.byteLength(input.html, 'utf8');
    if (htmlBytes === 0) {
      return err({ code: 'invalid-input', message: 'Uygulama içeriği boş olamaz.' });
    }
    if (htmlBytes > DESKTOP_APP_MAX_HTML_BYTES) {
      return err({ code: 'too-large', message: 'Uygulama içeriği boyut sınırını aşıyor.' });
    }

    const nextHash = sha256(input.html);
    if (nextHash === record.codeHash) {
      return ok(this.toInfo(record));
    }

    await this.store.writeHtml(record.id, input.html);
    // Kod değiştiyse oturum içi geçici izinleri sıfırla (güvenlik).
    this.sessionGrants.delete(record.id);

    const updated: StoredDesktopAppRecord = {
      ...record,
      codeHash: nextHash,
      approvedCodeHash: input.autoApprove ? nextHash : record.approvedCodeHash,
      updatedAt: this.now(),
      codeSizeBytes: htmlBytes,
    };
    this.records.set(record.id, updated);
    await this.persist();

    const info = this.toInfo(updated);
    if (this.deps.host.isWindowOpen(record.id)) {
      await this.deps.host.reloadWindow(record.id).catch(() => undefined);
    }
    this.emit({
      type: 'code-synced',
      appId: record.id,
      pendingReapproval: info.pendingReapproval,
    });
    this.emit({ type: 'changed' });
    return ok(info);
  }

  async updateSettings(input: {
    id: string;
    name?: string;
    description?: string;
    icon?: DesktopAppIconSpec;
    permissions?: DesktopAppPermissions;
    window?: Partial<DesktopAppWindowOptions>;
  }): Promise<Result<DesktopAppInfo, DesktopAppError>> {
    await this.ensureInitialized();
    const record = this.records.get(input.id);
    if (!record) return err({ code: 'not-found', message: 'Kurulu uygulama bulunamadı.' });

    const nextName = input.name !== undefined ? input.name.trim() : record.name;
    if (!nextName) return err({ code: 'invalid-input', message: 'Uygulama adı boş olamaz.' });

    const nextIcon = input.icon ?? record.icon;
    const nextPermissions = input.permissions
      ? normalizeDesktopAppPermissions(input.permissions)
      : record.permissions;
    const nextWindow: DesktopAppWindowOptions = {
      ...record.window,
      ...(input.window ?? {}),
    };

    const nameChanged = nextName !== record.name;
    const iconChanged = JSON.stringify(nextIcon) !== JSON.stringify(record.icon);
    let nextBundlePath = record.osBundlePath;

    if (nameChanged || iconChanged) {
      const { svg, png } = await this.rasterizeIcon(nextIcon);
      await this.store.writeIcons(record.id, svg, png);
      if (nameChanged && record.osBundlePath) {
        await uninstallOsAppBundle(record.osBundlePath, {
          platform: this.deps.platform,
          appsRootDir: this.deps.appsRootDir,
        });
      }
      const installed = await installOsAppBundle({
        id: record.id,
        name: nextName,
        slug: slugify(nextName),
        pngIcon: png,
        platform: this.deps.platform,
        appsRootDir: this.deps.appsRootDir,
        deepLinkScheme: this.deps.deepLinkScheme,
      }).catch(() => null);
      if (installed) nextBundlePath = installed.bundlePath;
    }

    // İzinler kapatıldıysa aktif kaynakları hemen temizle
    if (!nextPermissions.menuBar && this.deps.host.isMenuBarActive(record.id)) {
      await this.deps.host.disableMenuBar(record.id);
    }
    if (!nextPermissions.globalShortcuts) {
      this.clearShortcutsForApp(record.id);
    }
    if (!nextPermissions.alwaysOnTop && this.deps.host.isWindowOpen(record.id)) {
      await this.deps.host.setAlwaysOnTop(record.id, false).catch(() => undefined);
    }
    if (nextPermissions.alwaysOnTop && this.deps.host.isWindowOpen(record.id)) {
      await this.deps.host.setAlwaysOnTop(record.id, nextWindow.alwaysOnTop).catch(() => undefined);
    }

    const updated: StoredDesktopAppRecord = {
      ...record,
      name: nextName,
      slug: slugify(nextName),
      description: input.description !== undefined ? input.description.trim() : record.description,
      icon: nextIcon,
      permissions: nextPermissions,
      window: nextWindow,
      // Kullanıcı izin ekranından bilinçli kaydettiyse güncel kodu onaylamış olur.
      approvedCodeHash: input.permissions ? record.codeHash : record.approvedCodeHash,
      osBundlePath: nextBundlePath,
      updatedAt: this.now(),
    };
    this.records.set(record.id, updated);
    await this.persist();
    this.emit({ type: 'changed' });
    return ok(this.toInfo(updated));
  }

  async approveUpdate(id: string): Promise<Result<DesktopAppInfo, DesktopAppError>> {
    await this.ensureInitialized();
    const record = this.records.get(id);
    if (!record) return err({ code: 'not-found', message: 'Kurulu uygulama bulunamadı.' });
    const updated: StoredDesktopAppRecord = {
      ...record,
      approvedCodeHash: record.codeHash,
      updatedAt: this.now(),
    };
    this.records.set(id, updated);
    await this.persist();
    this.emit({ type: 'changed' });
    return ok(this.toInfo(updated));
  }

  async syncFromSource(
    id: string
  ): Promise<Result<{ app: DesktopAppInfo; updated: boolean }, DesktopAppError>> {
    await this.ensureInitialized();
    const record = this.records.get(id);
    if (!record) return err({ code: 'not-found', message: 'Kurulu uygulama bulunamadı.' });
    if (record.source.kind !== 'file') {
      return ok({ app: this.toInfo(record), updated: false });
    }
    try {
      const content = await readFile(record.source.filePath, 'utf8');
      const prevHash = record.codeHash;
      const result = await this.updateCode({ id, html: content, autoApprove: false });
      if (!result.success) return result;
      return ok({ app: result.data, updated: result.data.codeHash !== prevHash });
    } catch (error) {
      return err({
        code: 'sync-failed',
        message: `Kaynak dosya okunamadı: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  async launch(id: string): Promise<Result<DesktopAppInfo, DesktopAppError>> {
    await this.ensureInitialized();
    const record = this.records.get(id);
    if (!record) return err({ code: 'not-found', message: 'Kurulu uygulama bulunamadı.' });

    // Dosya kaynaklıysa açılmadan önce diskteki son değişiklikleri canlı senkronize et.
    if (record.source.kind === 'file') {
      await this.syncFromSource(id).catch(() => undefined);
    }

    const latest = this.records.get(id) ?? record;
    const stamped: StoredDesktopAppRecord = {
      ...latest,
      lastLaunchedAt: this.now(),
    };
    this.records.set(id, stamped);
    await this.persist();

    const info = this.toInfo(stamped);
    try {
      await this.deps.host.openWindow({
        app: info,
        iconPngPath: this.store.iconPngPath(id),
        onClosed: () => {
          // Menü çubuğu aktif değilse uygulama tamamen durmuştur; kısayolları ve oturum iznini temizle.
          if (!this.deps.host.isMenuBarActive(id)) {
            this.clearShortcutsForApp(id);
            this.sessionGrants.delete(id);
          }
          this.emit({ type: 'stopped', appId: id });
          this.emit({ type: 'changed' });
        },
      });
      if (stamped.permissions.menuBar && stamped.window.startInMenuBar) {
        await this.enableMenuBarInternal(stamped, {});
      }
      this.emit({ type: 'launched', appId: id });
      this.emit({ type: 'changed' });
      return ok(this.toInfo(stamped));
    } catch (error) {
      return err({
        code: 'launch-failed',
        message: `Uygulama penceresi açılamadı: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  async stop(id: string): Promise<Result<DesktopAppInfo, DesktopAppError>> {
    await this.ensureInitialized();
    const record = this.records.get(id);
    if (!record) return err({ code: 'not-found', message: 'Kurulu uygulama bulunamadı.' });

    this.clearShortcutsForApp(id);
    this.sessionGrants.delete(id);
    await this.deps.host.disableMenuBar(id).catch(() => undefined);
    await this.deps.host.closeWindow(id).catch(() => undefined);

    this.emit({ type: 'stopped', appId: id });
    this.emit({ type: 'changed' });
    return ok(this.toInfo(record));
  }

  async uninstall(id: string): Promise<Result<{ removed: true }, DesktopAppError>> {
    await this.ensureInitialized();
    const record = this.records.get(id);
    if (!record) return err({ code: 'not-found', message: 'Kurulu uygulama bulunamadı.' });

    this.detachSourceWatcher(id);
    this.clearShortcutsForApp(id);
    this.sessionGrants.delete(id);
    await this.deps.host.disableMenuBar(id).catch(() => undefined);
    await this.deps.host.closeWindow(id).catch(() => undefined);
    await uninstallOsAppBundle(record.osBundlePath, {
      platform: this.deps.platform,
      appsRootDir: this.deps.appsRootDir,
    });
    await this.store.deleteAppDir(id);

    this.records.delete(id);
    await this.persist();
    this.emit({ type: 'changed' });
    return ok({ removed: true });
  }

  async revealBundle(id: string): Promise<Result<{ path: string }, DesktopAppError>> {
    await this.ensureInitialized();
    const record = this.records.get(id);
    if (!record) return err({ code: 'not-found', message: 'Kurulu uygulama bulunamadı.' });
    const targetPath = record.osBundlePath ?? this.store.appDir(id);
    this.deps.host.revealPathInFolder(targetPath);
    return ok({ path: targetPath });
  }

  /** `desktop-app://<appId>/index.html` protokol işleyicisi için çalışma zamanı HTML belgesini döner. */
  async renderAppDocument(appId: string): Promise<{ html: string; title: string } | null> {
    await this.ensureInitialized();
    const record = this.records.get(appId);
    if (!record) return null;
    const rawHtml = await this.store.readHtml(appId);
    if (rawHtml === null) return null;
    const html = buildDesktopAppDocument({
      appId: record.id,
      title: record.name,
      rawHtml,
      permissions: record.permissions,
    });
    return { html, title: record.name };
  }

  // ── İzin Kapısı ve Runtime Köprüsü (`window.sovra.use('desktop')` / `window.claude.use('desktop')`) ──

  private isPermissionGranted(
    record: StoredDesktopAppRecord,
    perm: DesktopAppPermissionKey
  ): boolean {
    const needsReapproval =
      record.codeHash !== record.approvedCodeHash && hasElevatedPermissions(record.permissions);
    if (needsReapproval) {
      return this.sessionGrants.get(record.id)?.has(perm) === true;
    }
    if (record.permissions[perm]) return true;
    return this.sessionGrants.get(record.id)?.has(perm) === true;
  }

  async ensurePermission(
    appId: string,
    permission: DesktopAppPermissionKey,
    reason?: string
  ): Promise<boolean> {
    const record = this.records.get(appId);
    if (!record) return false;
    if (this.isPermissionGranted(record, permission)) return true;

    const isCodeUpdateReapproval =
      record.codeHash !== record.approvedCodeHash && record.permissions[permission];
    const outcome = await this.deps.host.promptPermission({
      appId: record.id,
      appName: record.name,
      permission,
      reason,
      isCodeUpdateReapproval,
    });

    if (outcome === 'deny') return false;

    if (outcome === 'allow-always') {
      const nextPermissions = normalizeDesktopAppPermissions({
        ...record.permissions,
        [permission]: true,
      });
      const updated: StoredDesktopAppRecord = {
        ...record,
        permissions: nextPermissions,
        approvedCodeHash: record.codeHash,
        updatedAt: this.now(),
      };
      this.records.set(record.id, updated);
      await this.persist();
      this.emit({ type: 'changed' });
      return true;
    }

    let grants = this.sessionGrants.get(record.id);
    if (!grants) {
      grants = new Set();
      this.sessionGrants.set(record.id, grants);
    }
    grants.add(permission);
    return true;
  }

  private async requirePermission(
    appId: string,
    permission: DesktopAppPermissionKey,
    reason: string
  ): Promise<void> {
    const allowed = await this.ensurePermission(appId, permission, reason);
    if (!allowed) {
      throw new Error(`İzin reddedildi (${permission}): ${reason}`);
    }
  }

  /**
   * Kurulu bir uygulamanın preload köprüsünden gelen IPC çağrısını yürütür.
   * `appId` asla renderer parametresinden değil, ana süreç WebContents eşlemesinden gelir.
   */
  async invokeBridge(
    appId: string,
    method: string,
    args: Record<string, unknown> = {}
  ): Promise<unknown> {
    await this.ensureInitialized();
    const record = this.records.get(appId);
    if (!record) throw new Error('Uygulama kaydı bulunamadı.');

    switch (method) {
      // ── App kontrolü ──
      case 'app.getInfo': {
        const info = this.toInfo(record);
        return {
          id: info.id,
          name: info.name,
          description: info.description,
          permissions: info.permissions,
          pendingReapproval: info.pendingReapproval,
          aiRequestCount: info.aiRequestCount,
          isMenuBarActive: info.isMenuBarActive,
          platform: this.deps.platform ?? process.platform,
        };
      }
      case 'app.getPermissions':
        return { ...record.permissions };
      case 'app.requestPermission': {
        const perm = String(args.permission ?? '') as DesktopAppPermissionKey;
        const allowedKeys: readonly string[] = [
          'notifications',
          'menuBar',
          'globalShortcuts',
          'alwaysOnTop',
          'aiAndConnectors',
          'fullComputerAccess',
        ];
        if (!allowedKeys.includes(perm)) {
          throw new Error(`Geçersiz izin adı: ${perm}`);
        }
        const granted = await this.ensurePermission(
          appId,
          perm,
          typeof args.reason === 'string' ? args.reason : undefined
        );
        return { granted };
      }
      case 'app.show':
        await this.deps.host.showWindow(appId);
        return { ok: true };
      case 'app.hide':
        await this.deps.host.hideWindow(appId);
        return { ok: true };
      case 'app.quit':
        await this.stop(appId);
        return { ok: true };
      case 'app.setAlwaysOnTop': {
        const enabled = Boolean(args.enabled);
        if (enabled) {
          await this.requirePermission(
            appId,
            'alwaysOnTop',
            'Pencereyi diğer pencerelerin üstünde sabitlemek istiyor.'
          );
        }
        await this.deps.host.setAlwaysOnTop(appId, enabled);
        return { ok: true, enabled };
      }
      case 'app.setBadge': {
        const text = String(args.text ?? '').slice(0, 12);
        await this.deps.host.setBadge(appId, text);
        return { ok: true };
      }

      // ── Kalıcı uygulama içi depolama (Varsayılan izinle her zaman açık) ──
      case 'storage.get': {
        const key = String(args.key ?? '');
        if (!key) return null;
        const data = await this.store.readAppStorage(appId);
        return key in data ? data[key] : null;
      }
      case 'storage.set': {
        const key = String(args.key ?? '');
        if (!key) throw new Error('Depolama anahtarı boş olamaz.');
        const data = await this.store.readAppStorage(appId);
        data[key] = args.value;
        await this.store.writeAppStorage(appId, data);
        return { ok: true };
      }
      case 'storage.remove': {
        const key = String(args.key ?? '');
        const data = await this.store.readAppStorage(appId);
        delete data[key];
        await this.store.writeAppStorage(appId, data);
        return { ok: true };
      }
      case 'storage.keys': {
        const data = await this.store.readAppStorage(appId);
        return Object.keys(data);
      }
      case 'storage.clear': {
        await this.store.writeAppStorage(appId, {});
        return { ok: true };
      }

      // ── Masaüstü bildirimleri ──
      case 'notifications.send': {
        const title = String(args.title ?? record.name).slice(0, 120);
        const body = String(args.body ?? '').slice(0, 500);
        const silent = Boolean(args.silent);
        const tag = typeof args.tag === 'string' ? args.tag : undefined;
        await this.requirePermission(
          appId,
          'notifications',
          'Masaüstü bildirimi göndermek istiyor.'
        );
        await this.deps.host.sendNotification({
          appId,
          appName: record.name,
          title,
          body,
          silent,
          iconPngPath: this.store.iconPngPath(appId),
          onClick: () => {
            void this.deps.host.showWindow(appId);
            this.deps.host.emitToApp(appId, {
              type: 'notification-click',
              payload: { title, body, tag },
            });
          },
        });
        return { ok: true };
      }

      // ── Menü çubuğu / Sistem tepsisi ──
      case 'menuBar.enable': {
        await this.requirePermission(
          appId,
          'menuBar',
          'Menü çubuğuna / sistem tepsisine simge eklemek istiyor.'
        );
        await this.enableMenuBarInternal(record, {
          title: typeof args.title === 'string' ? args.title : undefined,
          tooltip: typeof args.tooltip === 'string' ? args.tooltip : undefined,
          items: Array.isArray(args.items) ? (args.items as DesktopAppMenuItemInput[]) : undefined,
        });
        this.emit({ type: 'changed' });
        return { ok: true };
      }
      case 'menuBar.setTitle': {
        await this.requirePermission(appId, 'menuBar', 'Menü çubuğu metnini güncellemek istiyor.');
        const title = String(args.title ?? '').slice(0, 32);
        if (!this.deps.host.isMenuBarActive(appId)) {
          await this.enableMenuBarInternal(record, { title });
        } else {
          await this.deps.host.updateMenuBarTitle(appId, title);
        }
        return { ok: true };
      }
      case 'menuBar.setTooltip': {
        await this.requirePermission(appId, 'menuBar', 'Menü çubuğu ipucunu güncellemek istiyor.');
        await this.deps.host.updateMenuBarTooltip(appId, String(args.tooltip ?? record.name));
        return { ok: true };
      }
      case 'menuBar.setMenu': {
        await this.requirePermission(
          appId,
          'menuBar',
          'Menü çubuğu öğelerini güncellemek istiyor.'
        );
        const items = Array.isArray(args.items) ? (args.items as DesktopAppMenuItemInput[]) : [];
        if (!this.deps.host.isMenuBarActive(appId)) {
          await this.enableMenuBarInternal(record, { items });
        } else {
          await this.deps.host.updateMenuBarItems(appId, items, {
            onShowWindow: () => void this.deps.host.showWindow(appId),
            onQuitApp: () => void this.stop(appId),
            onItemClick: (itemId) =>
              this.deps.host.emitToApp(appId, {
                type: 'menubar-item-click',
                payload: { id: itemId },
              }),
          });
        }
        return { ok: true };
      }
      case 'menuBar.disable': {
        await this.deps.host.disableMenuBar(appId);
        this.emit({ type: 'changed' });
        return { ok: true };
      }

      // ── Global kısayollar ──
      case 'shortcuts.register': {
        const accelerator = String(args.accelerator ?? '').trim();
        const shortcutId = String(args.id ?? accelerator).trim();
        if (!accelerator) throw new Error('Kısayol tuş bileşimi boş olamaz.');
        await this.requirePermission(
          appId,
          'globalShortcuts',
          `Sistem geneli kısayol kaydetmek istiyor (${accelerator}).`
        );
        let map = this.shortcutMap.get(appId);
        if (!map) {
          map = new Map();
          this.shortcutMap.set(appId, map);
        }
        if (map.has(accelerator)) {
          this.deps.host.unregisterShortcut(appId, accelerator);
        }
        const registered = this.deps.host.registerShortcut(appId, accelerator, () => {
          this.deps.host.emitToApp(appId, {
            type: 'shortcut-trigger',
            payload: { id: shortcutId, accelerator },
          });
        });
        if (registered) map.set(accelerator, shortcutId);
        return { registered, accelerator, id: shortcutId };
      }
      case 'shortcuts.unregister': {
        const accelerator = String(args.accelerator ?? '').trim();
        if (accelerator) {
          this.deps.host.unregisterShortcut(appId, accelerator);
          this.shortcutMap.get(appId)?.delete(accelerator);
        }
        return { ok: true };
      }
      case 'shortcuts.unregisterAll': {
        this.clearShortcutsForApp(appId);
        return { ok: true };
      }

      // ── Sovra AI (mevcut oturum / abonelik üzerinden) ──
      case 'ai.complete': {
        const prompt = String(args.prompt ?? '').trim();
        if (!prompt) throw new Error('AI istemi (prompt) boş olamaz.');
        await this.requirePermission(
          appId,
          'aiAndConnectors',
          'Mevcut Sovra hesabınız üzerinden yapay zekâ isteği göndermek istiyor.'
        );
        if (!this.deps.ai) {
          throw new Error('Bu ortamda AI servisi yapılandırılmadı.');
        }
        const result = await this.deps.ai.complete({
          prompt,
          systemPrompt: typeof args.systemPrompt === 'string' ? args.systemPrompt : undefined,
          maxTokens: typeof args.maxTokens === 'number' ? args.maxTokens : undefined,
          temperature: typeof args.temperature === 'number' ? args.temperature : undefined,
        });
        if (!result.success) {
          throw new Error(result.error.message);
        }
        const current = this.records.get(appId);
        if (current) {
          this.records.set(appId, {
            ...current,
            aiRequestCount: current.aiRequestCount + 1,
          });
          await this.persist().catch(() => undefined);
          this.emit({ type: 'changed' });
        }
        return result.data;
      }

      // ── Bağlayıcılar (MCP sunucuları) ──
      case 'connectors.list': {
        await this.requirePermission(
          appId,
          'aiAndConnectors',
          'Bağlı MCP servislerini listelemek istiyor.'
        );
        if (!this.deps.connectors) return [];
        return this.deps.connectors.listServers();
      }
      case 'connectors.listTools': {
        const serverName = String(args.server ?? '').trim();
        if (!serverName) throw new Error('Bağlayıcı adı gerekli.');
        await this.requirePermission(
          appId,
          'aiAndConnectors',
          `"${serverName}" bağlayıcısının araçlarını okumak istiyor.`
        );
        if (!this.deps.connectors) return [];
        return this.deps.connectors.listTools(serverName);
      }
      case 'connectors.callTool': {
        const serverName = String(args.server ?? '').trim();
        const toolName = String(args.tool ?? '').trim();
        const toolArgs = isObjectRecord(args.arguments) ? args.arguments : {};
        if (!serverName || !toolName) throw new Error('Bağlayıcı ve araç adı gerekli.');
        await this.requirePermission(
          appId,
          'aiAndConnectors',
          `"${serverName}" bağlayıcısında "${toolName}" aracını çalıştırmak istiyor.`
        );
        if (!this.deps.connectors) {
          throw new Error('Bağlayıcı servisi kullanılamıyor.');
        }
        return this.deps.connectors.callTool(serverName, toolName, toolArgs);
      }

      // ── Tam Bilgisayar Erişimi: Dosya Sistemi ──
      case 'fs.readText': {
        const target = expandUserPath(String(args.path ?? ''));
        await this.requirePermission(
          appId,
          'fullComputerAccess',
          `Bilgisayarınızdaki dosyayı okumak istiyor: ${target}`
        );
        const st = await stat(target);
        if (st.size > MAX_FS_READ_BYTES) {
          throw new Error('Dosya 8 MB okuma sınırını aşıyor.');
        }
        return readFile(target, 'utf8');
      }
      case 'fs.writeText': {
        const target = expandUserPath(String(args.path ?? ''));
        const content = String(args.content ?? '');
        await this.requirePermission(
          appId,
          'fullComputerAccess',
          `Bilgisayarınıza dosya yazmak istiyor: ${target}`
        );
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content, 'utf8');
        return { ok: true, path: target };
      }
      case 'fs.readdir': {
        const target = expandUserPath(String(args.path ?? '~'));
        await this.requirePermission(
          appId,
          'fullComputerAccess',
          `Bilgisayarınızdaki klasör içeriğini listelemek istiyor: ${target}`
        );
        const entries = await readdir(target, { withFileTypes: true });
        return entries.map((entry) => ({
          name: entry.name,
          isDirectory: entry.isDirectory(),
          isFile: entry.isFile(),
        }));
      }
      case 'fs.stat': {
        const target = expandUserPath(String(args.path ?? ''));
        await this.requirePermission(
          appId,
          'fullComputerAccess',
          `Dosya bilgisi okumak istiyor: ${target}`
        );
        const st = await stat(target);
        return {
          size: st.size,
          isDirectory: st.isDirectory(),
          isFile: st.isFile(),
          mtimeMs: st.mtimeMs,
        };
      }
      case 'fs.exists': {
        const target = expandUserPath(String(args.path ?? ''));
        await this.requirePermission(
          appId,
          'fullComputerAccess',
          `Dosya varlığını kontrol etmek istiyor: ${target}`
        );
        try {
          await access(target);
          return true;
        } catch {
          return false;
        }
      }
      case 'fs.mkdir': {
        const target = expandUserPath(String(args.path ?? ''));
        await this.requirePermission(
          appId,
          'fullComputerAccess',
          `Klasör oluşturmak istiyor: ${target}`
        );
        await mkdir(target, { recursive: true });
        return { ok: true, path: target };
      }
      case 'fs.remove': {
        const target = expandUserPath(String(args.path ?? ''));
        await this.requirePermission(
          appId,
          'fullComputerAccess',
          `Bilgisayarınızdan dosya/klasör silmek istiyor: ${target}`
        );
        await rm(target, { recursive: Boolean(args.recursive), force: false });
        return { ok: true };
      }

      // ── Tam Bilgisayar Erişimi: Yerel Program / Komut Çalıştırma ──
      case 'childProcess.exec': {
        const command = String(args.command ?? '').trim();
        const cmdArgs = Array.isArray(args.args) ? args.args.map((item) => String(item)) : [];
        const cwd =
          typeof args.cwd === 'string' && args.cwd.trim() ? expandUserPath(args.cwd) : undefined;
        const timeoutMs = Math.min(
          MAX_EXEC_TIMEOUT_MS,
          Math.max(500, typeof args.timeoutMs === 'number' ? args.timeoutMs : 15_000)
        );
        if (!command) throw new Error('Komut boş olamaz.');
        await this.requirePermission(
          appId,
          'fullComputerAccess',
          `Bilgisayarınızda yerel komut çalıştırmak istiyor: ${[command, ...cmdArgs].join(' ')}`
        );
        return this.runLocalProcess(command, cmdArgs, cwd, timeoutMs);
      }

      // ── Pano ve Harici Bağlantı ──
      case 'clipboard.writeText': {
        this.deps.host.writeClipboardText(String(args.text ?? ''));
        return { ok: true };
      }
      case 'clipboard.readText': {
        await this.requirePermission(
          appId,
          'fullComputerAccess',
          'Sistem panosundaki metni okumak istiyor.'
        );
        return this.deps.host.readClipboardText();
      }
      case 'shell.openExternal': {
        const rawUrl = String(args.url ?? '').trim();
        let parsed: URL;
        try {
          parsed = new URL(rawUrl);
        } catch {
          throw new Error('Geçersiz URL.');
        }
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          throw new Error('Yalnızca http:// ve https:// bağlantıları açılabilir.');
        }
        await this.deps.host.openExternalUrl(parsed.toString());
        return { ok: true };
      }

      default:
        throw new Error(`Bilinmeyen masaüstü köprü komutu: ${method}`);
    }
  }

  private async enableMenuBarInternal(
    record: StoredDesktopAppRecord,
    opts: {
      title?: string;
      tooltip?: string;
      items?: readonly DesktopAppMenuItemInput[];
    }
  ): Promise<void> {
    await this.deps.host.enableMenuBar({
      appId: record.id,
      appName: record.name,
      iconPngPath: this.store.iconPngPath(record.id),
      title: opts.title,
      tooltip: opts.tooltip ?? record.name,
      items: opts.items,
      onShowWindow: () => void this.deps.host.showWindow(record.id),
      onQuitApp: () => void this.stop(record.id),
      onItemClick: (itemId) =>
        this.deps.host.emitToApp(record.id, {
          type: 'menubar-item-click',
          payload: { id: itemId },
        }),
      onTrayClick: () =>
        this.deps.host.emitToApp(record.id, {
          type: 'menubar-click',
        }),
    });
  }

  private clearShortcutsForApp(appId: string): void {
    this.shortcutMap.delete(appId);
    this.deps.host.unregisterAllShortcuts(appId);
  }

  private runLocalProcess(
    command: string,
    args: string[],
    cwd: string | undefined,
    timeoutMs: number
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(command, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        child.kill('SIGTERM');
      }, timeoutMs);
      timer.unref?.();

      child.stdout?.on('data', (chunk: Buffer | string) => {
        if (stdout.length < MAX_EXEC_OUTPUT_BYTES) {
          stdout += chunk.toString();
        }
      });
      child.stderr?.on('data', (chunk: Buffer | string) => {
        if (stderr.length < MAX_EXEC_OUTPUT_BYTES) {
          stderr += chunk.toString();
        }
      });
      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectPromise(error);
      });
      child.on('close', (exitCode) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise({ exitCode, stdout, stderr, timedOut });
      });
    });
  }

  private attachSourceWatcher(record: StoredDesktopAppRecord): void {
    this.detachSourceWatcher(record.id);
    if (this.disposed || record.source.kind !== 'file') return;
    const filePath = record.source.filePath;
    try {
      const watcher = watch(filePath, { persistent: false }, () => {
        const entry = this.fileWatchers.get(record.id);
        if (!entry) return;
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          void this.syncFromSource(record.id).catch(() => undefined);
        }, 350);
        entry.timer.unref?.();
      });
      watcher.on('error', () => {
        this.detachSourceWatcher(record.id);
      });
      this.fileWatchers.set(record.id, { watcher });
    } catch {
      // Dosya şu an mevcut değilse launch sırasında tekrar kontrol edilir.
    }
  }

  private detachSourceWatcher(appId: string): void {
    const entry = this.fileWatchers.get(appId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    try {
      entry.watcher.close();
    } catch {
      // Kapanmış watcher hatasını yok say.
    }
    this.fileWatchers.delete(appId);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const id of [...this.fileWatchers.keys()]) {
      this.detachSourceWatcher(id);
    }
    for (const id of [...this.records.keys()]) {
      this.clearShortcutsForApp(id);
      await this.deps.host.disableMenuBar(id).catch(() => undefined);
      await this.deps.host.closeWindow(id).catch(() => undefined);
    }
    this.sessionGrants.clear();
    this.listeners.clear();
  }
}
