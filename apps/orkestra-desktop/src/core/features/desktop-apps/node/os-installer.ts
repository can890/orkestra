import { execFile } from 'node:child_process';
import { chmod, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { DEEP_LINK_SCHEME } from '@core/primitives/app-identity/api/app-identity';
import { buildIcnsFromPng, buildIcoFromPng } from './icon-generator';

const execFileAsync = promisify(execFile);

export interface OsInstallOptions {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly pngIcon: Buffer;
  readonly deepLinkScheme?: string;
  readonly platform?: NodeJS.Platform;
  /** Testlerde ~/Applications yerine geçici kök dizin vermek için kullanılır. */
  readonly appsRootDir?: string;
}

export interface OsInstallResult {
  readonly bundlePath: string;
  readonly deepLinkUrl: string;
}

export function sanitizeAppFileName(name: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
  return cleaned || 'Sovra Uygulaması';
}

export function resolveAppsRootDir(
  platform: NodeJS.Platform = process.platform,
  override?: string
): string {
  if (override) return resolve(override);
  if (platform === 'darwin') {
    return join(homedir(), 'Applications', 'Sovra Apps');
  }
  if (platform === 'win32') {
    const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    return join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Sovra Apps');
  }
  return join(homedir(), '.local', 'share', 'applications');
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function buildMacInfoPlist(input: { id: string; name: string; bundleId: string }): string {
  const safeName = escapeXml(input.name);
  const safeBundleId = escapeXml(input.bundleId);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleDevelopmentRegion</key>',
    '  <string>tr</string>',
    '  <key>CFBundleDisplayName</key>',
    `  <string>${safeName}</string>`,
    '  <key>CFBundleExecutable</key>',
    '  <string>launcher</string>',
    '  <key>CFBundleIconFile</key>',
    '  <string>AppIcon</string>',
    '  <key>CFBundleIdentifier</key>',
    `  <string>${safeBundleId}</string>`,
    '  <key>CFBundleInfoDictionaryVersion</key>',
    '  <string>6.0</string>',
    '  <key>CFBundleName</key>',
    `  <string>${safeName}</string>`,
    '  <key>CFBundlePackageType</key>',
    '  <string>APPL</string>',
    '  <key>CFBundleShortVersionString</key>',
    '  <string>1.0.0</string>',
    '  <key>CFBundleVersion</key>',
    '  <string>1</string>',
    '  <key>NSHighResolutionCapable</key>',
    '  <true/>',
    '  <key>SovraDesktopAppId</key>',
    `  <string>${escapeXml(input.id)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function buildMacLauncherScript(deepLinkUrl: string): string {
  // Tek tırnak kaçışı: URL alfanümerik/tire/altçizgi içerir ama yine de güvenli kaçış uygula.
  const quoted = `'${deepLinkUrl.replaceAll("'", "'\\''")}'`;
  return [
    '#!/bin/sh',
    '# Sovra Masaüstü Uygulaması başlatıcısı',
    `URL=${quoted}`,
    'if [ -d "/Applications/Sovra.app" ]; then',
    '  exec /usr/bin/open -a "/Applications/Sovra.app" "$URL"',
    'elif [ -d "/Applications/Orkestra.app" ]; then',
    '  exec /usr/bin/open -a "/Applications/Orkestra.app" "$URL"',
    'else',
    '  exec /usr/bin/open "$URL"',
    'fi',
    '',
  ].join('\n');
}

/**
 * Kurulu masaüstü uygulaması için yerel işletim sistemi başlatıcısı oluşturur:
 * - macOS: `~/Applications/Sovra Apps/<Ad>.app` (Dock, Spotlight, Launchpad, kendi `.icns` simgesi)
 * - Windows: Start Menu `Sovra Apps\<Ad>.lnk` + `.ico` simgesi
 * - Linux: `~/.local/share/applications/sovra-app-<id>.desktop` + `.png` simgesi
 */
export async function installOsAppBundle(options: OsInstallOptions): Promise<OsInstallResult> {
  const platform = options.platform ?? process.platform;
  const scheme = options.deepLinkScheme ?? DEEP_LINK_SCHEME;
  const deepLinkUrl = `${scheme}://desktop-app/${options.id}`;
  const appsRoot = resolveAppsRootDir(platform, options.appsRootDir);
  await mkdir(appsRoot, { recursive: true });

  const safeName = sanitizeAppFileName(options.name);

  if (platform === 'darwin') {
    const bundlePath = join(appsRoot, `${safeName}.app`);
    const contentsDir = join(bundlePath, 'Contents');
    const macOsDir = join(contentsDir, 'MacOS');
    const resourcesDir = join(contentsDir, 'Resources');

    await mkdir(macOsDir, { recursive: true });
    await mkdir(resourcesDir, { recursive: true });

    const safeBundleId = `com.sovra.app.${options.slug.replace(/[^a-z0-9-]/gi, '').slice(0, 32) || options.id.slice(0, 12)}`;
    await writeFile(
      join(contentsDir, 'Info.plist'),
      buildMacInfoPlist({ id: options.id, name: options.name, bundleId: safeBundleId }),
      'utf8'
    );

    const icns = buildIcnsFromPng(options.pngIcon, 'ic09');
    await writeFile(join(resourcesDir, 'AppIcon.icns'), icns);

    const launcherPath = join(macOsDir, 'launcher');
    await writeFile(launcherPath, buildMacLauncherScript(deepLinkUrl), 'utf8');
    await chmod(launcherPath, 0o755);

    // Finder ve Spotlight'ın güncellenen ikonu hemen fark etmesi için paket zaman damgasını yenile.
    const now = new Date();
    await utimes(bundlePath, now, now).catch(() => undefined);

    return { bundlePath, deepLinkUrl };
  }

  if (platform === 'win32') {
    const iconDir = join(appsRoot, '.icons');
    await mkdir(iconDir, { recursive: true });
    const icoPath = join(iconDir, `${options.id}.ico`);
    await writeFile(icoPath, buildIcoFromPng(options.pngIcon, 256));

    const lnkPath = join(appsRoot, `${safeName}.lnk`);
    const psScript = [
      '$WshShell = New-Object -ComObject WScript.Shell',
      `$Shortcut = $WshShell.CreateShortcut(${JSON.stringify(lnkPath)})`,
      `$Shortcut.TargetPath = ${JSON.stringify(deepLinkUrl)}`,
      `$Shortcut.IconLocation = ${JSON.stringify(icoPath)}`,
      `$Shortcut.Description = ${JSON.stringify(`Sovra Masaüstü Uygulaması: ${options.name}`)}`,
      '$Shortcut.Save()',
    ].join('; ');
    try {
      await execFileAsync('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        psScript,
      ]);
      return { bundlePath: lnkPath, deepLinkUrl };
    } catch {
      // PowerShell engellenirse standart `.url` kısayolu oluştur.
      const urlPath = join(appsRoot, `${safeName}.url`);
      const content = [
        '[InternetShortcut]',
        `URL=${deepLinkUrl}`,
        `IconFile=${icoPath}`,
        'IconIndex=0',
        '',
      ].join('\r\n');
      await writeFile(urlPath, content, 'utf8');
      return { bundlePath: urlPath, deepLinkUrl };
    }
  }

  // Linux XDG `.desktop` kaydı
  const iconDir = join(homedir(), '.local', 'share', 'icons', 'sovra-apps');
  await mkdir(iconDir, { recursive: true });
  const iconPath = join(iconDir, `${options.id}.png`);
  await writeFile(iconPath, options.pngIcon);

  const desktopPath = join(appsRoot, `sovra-app-${options.id}.desktop`);
  const desktopEntry = [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${options.name.replace(/[\r\n]/g, ' ')}`,
    `Exec=xdg-open ${deepLinkUrl}`,
    `Icon=${iconPath}`,
    'Terminal=false',
    'Categories=Utility;',
    '',
  ].join('\n');
  await writeFile(desktopPath, desktopEntry, 'utf8');
  await chmod(desktopPath, 0o755);
  return { bundlePath: desktopPath, deepLinkUrl };
}

/**
 * Yalnızca `Sovra Apps` / bilinen uygulama dizini içindeki kurulu OS paketini güvenle kaldırır.
 */
export async function uninstallOsAppBundle(
  bundlePath: string | null | undefined,
  options?: { platform?: NodeJS.Platform; appsRootDir?: string }
): Promise<void> {
  if (!bundlePath) return;
  const platform = options?.platform ?? process.platform;
  const appsRoot = resolveAppsRootDir(platform, options?.appsRootDir);
  const resolvedBundle = resolve(bundlePath);
  const resolvedRoot = resolve(appsRoot);

  // Güvenlik: asla Sovra Apps kökü dışındaki bir yolu silme.
  if (!resolvedBundle.startsWith(resolvedRoot + sep)) return;
  if (platform === 'linux' && !basename(resolvedBundle).startsWith('sovra-app-')) return;

  await rm(resolvedBundle, { recursive: true, force: true }).catch(() => undefined);
}
