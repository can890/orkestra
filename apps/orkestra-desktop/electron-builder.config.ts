import type { Configuration } from 'electron-builder';
import { googleOAuthResource } from './scripts/google-oauth-resource.ts';
import { resolveLocalMacSigningIdentity } from './scripts/local-mac-signing.ts';
import {
  APP_ID,
  ARTIFACT_PREFIX,
  DEEP_LINK_SCHEME,
  LINUX_DESKTOP_ID,
  PRODUCT_NAME,
} from './src/core/primitives/app-identity/api/app-identity.ts';

const localMacIdentity = resolveLocalMacSigningIdentity(process.env);

const config: Configuration = {
  appId: APP_ID,
  productName: PRODUCT_NAME,
  executableName: PRODUCT_NAME,
  extraMetadata: { desktopName: `${LINUX_DESKTOP_ID}.desktop` },
  directories: { output: 'release' },
  // Derin bağlantı (yalnızca gezinme). Canary ayrı şema kullanır; iki kurulum birbirinin bağlantısını çalmaz.
  protocols: { name: PRODUCT_NAME, schemes: [DEEP_LINK_SCHEME] },
  artifactName: `${ARTIFACT_PREFIX}-\${arch}.\${ext}`,
  publish: null,
  generateUpdatesFilesForAllChannels: false,
  files: ['out/**/*', 'node_modules/**/*', 'drizzle/**/*'],
  extraResources: [
    ...googleOAuthResource(process.env),
    // Paketlenmemiş Chrome uzantısı: Ayarlar > Chrome sayfası bu klasörü gösterir.
    {
      from: '../chrome-extension',
      to: 'chrome-extension',
      filter: ['**/*', '!**/*.d.ts', '!README.md'],
    },
    // Gömülü yerel Türkçe seslendirme işçisi (Pocket TTS Türkçe).
    {
      from: 'resources/pocket-tts',
      to: 'pocket-tts',
      filter: ['**/*'],
    },
    // Gömülü anlık Türkçe ses tanıma işçisi (sherpa-onnx + mihuai/turkish-stt-66m-v2).
    {
      from: 'resources/streaming-stt',
      to: 'streaming-stt',
      filter: ['**/*'],
    },
    // Hey Sovra macOS arka plan uyandırma servisi (AVFoundation + Sherpa-ONNX).
    {
      from: 'resources/hey-sovra',
      to: 'hey-sovra',
      filter: ['**/*'],
    },
    // Gömülü Cinetic v3 Hareket Tasarımı Stüdyosu yeteneği ve araçları.
    {
      from: 'resources/cinetic-studio',
      to: 'cinetic-studio',
      filter: ['**/*', '!**/__pycache__/**', '!**/*.pyc'],
    },
  ],
  asarUnpack: [
    'out/main/adapters/**',
    'node_modules/better-sqlite3/**',
    'node_modules/node-pty/**',
    'node_modules/@parcel/watcher/**',
    '**/*.node',
  ],
  mac: {
    ...(localMacIdentity ? { identity: localMacIdentity } : {}),
    category: 'public.app-category.developer-tools',
    hardenedRuntime: true,
    entitlements: 'build/entitlements.mac.plist',
    entitlementsInherit: 'build/entitlements.mac.plist',
    extendInfo: {
      NSMicrophoneUsageDescription:
        'Sovra, sesli dikte ve ses modu ozellikleri icin mikrofon erisimine ihtiyac duyar.',
      NSLocalNetworkUsageDescription:
        'Sovra, agmizdaki SSH sunucularina baglanmak icin yerel ag erisimine ihtiyac duyar.',
      NSScreenCaptureUsageDescription:
        'Sovra, bilgisayar kullanimi ve ekran goruntusu ozellikleri icin ekran kaydi erisimine ihtiyac duyar.',
    },
    target: [
      { target: 'dmg', arch: ['arm64'] },
      { target: 'zip', arch: ['arm64'] },
    ],
    icon: 'src/assets/images/orkestra/orkestra.icns',
    notarize: false,
  },
  dmg: {
    icon: 'src/assets/images/orkestra/orkestra.icns',
    window: { width: 530, height: 319 },
    contents: [
      { x: 132, y: 150, type: 'file' },
      { x: 398, y: 150, type: 'link', path: '/Applications' },
    ],
  },
  linux: {
    category: 'Development',
    icon: 'src/assets/images/orkestra/orkestra.png',
    syncDesktopName: true,
    desktop: {
      entry: { StartupWMClass: PRODUCT_NAME },
    },
    target: [
      { target: 'AppImage', arch: ['x64'] },
      { target: 'deb', arch: ['x64'] },
      { target: 'rpm', arch: ['x64'] },
    ],
  },
  win: {
    icon: 'src/assets/images/orkestra/orkestra.png',
    target: [
      { target: 'nsis', arch: ['x64'] },
      { target: 'msi', arch: ['x64'] },
    ],
  },
  msi: {
    oneClick: false,
    perMachine: false,
  },
  nsis: {
    differentialPackage: true,
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    perMachine: false,
  },
  npmRebuild: false,
  // Encrypt Chromium's on-disk cookie store (in-app browser logins) with OS-level
  // keys, like Chrome does. One-way: never disable once shipped or existing
  // cookie stores become unreadable.
  electronFuses: {
    enableCookieEncryption: true,
  },
};

export default config;
