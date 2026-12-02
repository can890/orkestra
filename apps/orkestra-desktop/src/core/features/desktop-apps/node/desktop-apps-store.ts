import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  DesktopAppIconSpec,
  DesktopAppPermissions,
  DesktopAppSource,
  DesktopAppWindowOptions,
} from '../api';

export interface StoredDesktopAppRecord {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly description: string;
  readonly icon: DesktopAppIconSpec;
  readonly source: DesktopAppSource;
  readonly permissions: DesktopAppPermissions;
  readonly window: DesktopAppWindowOptions;
  readonly codeHash: string;
  readonly approvedCodeHash: string;
  readonly osBundlePath: string | null;
  readonly aiRequestCount: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastLaunchedAt: number | null;
  readonly codeSizeBytes: number;
}

interface RegistryFileV1 {
  readonly version: 1;
  readonly apps: StoredDesktopAppRecord[];
}

export class DesktopAppsStore {
  private readonly registryPath: string;
  private readonly appsDir: string;

  constructor(private readonly rootDir: string) {
    this.registryPath = join(rootDir, 'registry.json');
    this.appsDir = join(rootDir, 'apps');
  }

  appDir(appId: string): string {
    return join(this.appsDir, appId);
  }

  htmlPath(appId: string): string {
    return join(this.appDir(appId), 'index.html');
  }

  iconPngPath(appId: string): string {
    return join(this.appDir(appId), 'icon.png');
  }

  iconSvgPath(appId: string): string {
    return join(this.appDir(appId), 'icon.svg');
  }

  storagePath(appId: string): string {
    return join(this.appDir(appId), 'storage.json');
  }

  async loadRegistry(): Promise<StoredDesktopAppRecord[]> {
    try {
      const raw = await readFile(this.registryPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<RegistryFileV1>;
      if (parsed && parsed.version === 1 && Array.isArray(parsed.apps)) {
        return parsed.apps;
      }
      return [];
    } catch {
      return [];
    }
  }

  async saveRegistry(apps: readonly StoredDesktopAppRecord[]): Promise<void> {
    await mkdir(this.rootDir, { recursive: true });
    const payload: RegistryFileV1 = { version: 1, apps: [...apps] };
    const tmpPath = `${this.registryPath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
    await rename(tmpPath, this.registryPath);
  }

  async writeAppFiles(input: {
    appId: string;
    html: string;
    iconSvg: string;
    iconPng: Buffer;
  }): Promise<void> {
    const dir = this.appDir(input.appId);
    await mkdir(dir, { recursive: true });
    await Promise.all([
      writeFile(this.htmlPath(input.appId), input.html, 'utf8'),
      writeFile(this.iconSvgPath(input.appId), input.iconSvg, 'utf8'),
      writeFile(this.iconPngPath(input.appId), input.iconPng),
    ]);
  }

  async writeHtml(appId: string, html: string): Promise<void> {
    await mkdir(this.appDir(appId), { recursive: true });
    await writeFile(this.htmlPath(appId), html, 'utf8');
  }

  async readHtml(appId: string): Promise<string | null> {
    try {
      return await readFile(this.htmlPath(appId), 'utf8');
    } catch {
      return null;
    }
  }

  async readIconPng(appId: string): Promise<Buffer | null> {
    try {
      return await readFile(this.iconPngPath(appId));
    } catch {
      return null;
    }
  }

  async writeIcons(appId: string, iconSvg: string, iconPng: Buffer): Promise<void> {
    await mkdir(this.appDir(appId), { recursive: true });
    await Promise.all([
      writeFile(this.iconSvgPath(appId), iconSvg, 'utf8'),
      writeFile(this.iconPngPath(appId), iconPng),
    ]);
  }

  async deleteAppDir(appId: string): Promise<void> {
    await rm(this.appDir(appId), { recursive: true, force: true }).catch(() => undefined);
  }

  async readAppStorage(appId: string): Promise<Record<string, unknown>> {
    try {
      const raw = await readFile(this.storagePath(appId), 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }

  async writeAppStorage(appId: string, data: Record<string, unknown>): Promise<void> {
    const dir = this.appDir(appId);
    await mkdir(dir, { recursive: true });
    const filePath = this.storagePath(appId);
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    await rename(tmpPath, filePath);
  }
}
