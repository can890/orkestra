import type { DesktopAppIconSpec } from '../api';

export const DEFAULT_DESKTOP_APP_ICON: DesktopAppIconSpec = {
  emoji: '⚡',
  accentColor: '#ea580c',
  backgroundColor: '#1f2328',
};

export const DESKTOP_APP_ICON_PRESETS: readonly {
  readonly label: string;
  readonly icon: DesktopAppIconSpec;
}[] = [
  { label: 'Turuncu', icon: { emoji: '📋', accentColor: '#ea580c', backgroundColor: '#231814' } },
  { label: 'Zümrüt', icon: { emoji: '⏱️', accentColor: '#10b981', backgroundColor: '#0f241d' } },
  { label: 'Okyanus', icon: { emoji: '🧭', accentColor: '#3b82f6', backgroundColor: '#101d32' } },
  { label: 'Kehribar', icon: { emoji: '📦', accentColor: '#f59e0b', backgroundColor: '#261d0f' } },
  { label: 'Yakut', icon: { emoji: '🔔', accentColor: '#ef4444', backgroundColor: '#281316' } },
  { label: 'Safir', icon: { emoji: '✨', accentColor: '#6366f1', backgroundColor: '#171933' } },
];

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Uygulama için macOS Big Sur / Sequoia squircle oranlarında vektörel SVG simge üretir.
 */
export function buildDesktopAppIconSvg(icon: DesktopAppIconSpec, size = 512): string {
  if (icon.customSvg && /^\s*<svg[\s>]/i.test(icon.customSvg)) {
    return icon.customSvg;
  }
  const safeEmoji = escapeXml(icon.emoji.trim().slice(0, 8) || '⚡');
  const bg = escapeXml(icon.backgroundColor);
  const accent = escapeXml(icon.accentColor);
  const pad = Math.round(size * 0.08);
  const inner = size - pad * 2;
  const radius = Math.round(inner * 0.24);
  const fontSize = Math.round(size * 0.42);
  const textY = Math.round(size * 0.56);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">`,
    '<defs>',
    `<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">`,
    `<stop offset="0%" stop-color="${bg}"/>`,
    `<stop offset="100%" stop-color="#0d1016"/>`,
    '</linearGradient>',
    `<linearGradient id="ring" x1="0" y1="0" x2="0" y2="1">`,
    `<stop offset="0%" stop-color="${accent}" stop-opacity="0.95"/>`,
    `<stop offset="100%" stop-color="${accent}" stop-opacity="0.45"/>`,
    '</linearGradient>',
    '</defs>',
    `<rect x="${pad}" y="${pad}" width="${inner}" height="${inner}" rx="${radius}" fill="url(#bg)" stroke="url(#ring)" stroke-width="${Math.max(4, Math.round(size * 0.025))}"/>`,
    `<rect x="${pad + Math.round(size * 0.05)}" y="${pad + Math.round(size * 0.05)}" width="${inner - Math.round(size * 0.1)}" height="${Math.round(inner * 0.14)}" rx="${Math.round(size * 0.04)}" fill="${accent}" fill-opacity="0.88"/>`,
    `<text x="50%" y="${textY}" text-anchor="middle" dominant-baseline="central" font-size="${fontSize}" font-family="-apple-system, BlinkMacSystemFont, 'Apple Color Emoji', 'Segoe UI Emoji', sans-serif">${safeEmoji}</text>`,
    '</svg>',
  ].join('');
}

/**
 * PNG baytlarından doğrudan geçerli bir Apple ICNS konteyneri oluşturur (`ic09` 512px / `ic08` 256px).
 * Harici `iconutil` çağrısına gerek kalmadan macOS Finder, Dock ve Spotlight'ta çalışır.
 */
export function buildIcnsFromPng(
  pngBytes: Buffer,
  iconType: 'ic08' | 'ic09' | 'ic10' = 'ic09'
): Buffer {
  const entryLength = 8 + pngBytes.length;
  const totalLength = 8 + entryLength;
  const out = Buffer.alloc(totalLength);
  out.write('icns', 0, 4, 'ascii');
  out.writeUInt32BE(totalLength, 4);
  out.write(iconType, 8, 4, 'ascii');
  out.writeUInt32BE(entryLength, 12);
  pngBytes.copy(out, 16);
  return out;
}

/**
 * PNG baytlarından tek kareli Windows `.ico` dosyası üretir (Vista+ PNG-in-ICO standardı).
 */
export function buildIcoFromPng(pngBytes: Buffer, dimension = 256): Buffer {
  const headerSize = 6 + 16;
  const out = Buffer.alloc(headerSize + pngBytes.length);
  // ICONDIR
  out.writeUInt16LE(0, 0); // reserved
  out.writeUInt16LE(1, 2); // type: 1 = ICO
  out.writeUInt16LE(1, 4); // count: 1 image
  // ICONDIRENTRY
  const sizeByte = dimension >= 256 ? 0 : Math.max(16, dimension);
  out.writeUInt8(sizeByte, 6);
  out.writeUInt8(sizeByte, 7);
  out.writeUInt8(0, 8); // color palette
  out.writeUInt8(0, 9); // reserved
  out.writeUInt16LE(1, 10); // color planes
  out.writeUInt16LE(32, 12); // bits per pixel
  out.writeUInt32LE(pngBytes.length, 14);
  out.writeUInt32LE(headerSize, 18);
  pngBytes.copy(out, headerSize);
  return out;
}

/**
 * Harici rasterizer yoksa fallback olarak sağlam bir 1x1 veya renkli kare PNG üretir (CRC32 + Zlib).
 * Gerçek Electron çalışma zamanında `rasterizeSvgToPng` (Chromium / nativeImage) tercih edilir.
 */
export function buildSolidFallbackPng(hexColor: string): Buffer {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hexColor.trim());
  const r = match ? Number.parseInt(match[1]!, 16) : 0xea;
  const g = match ? Number.parseInt(match[2]!, 16) : 0x58;
  const b = match ? Number.parseInt(match[3]!, 16) : 0x0c;

  // 16x16 RGBA ham piksel satırları (her satır başında filter=0 baytı)
  const size = 16;
  const raw = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      const border = x === 0 || y === 0 || x === size - 1 || y === size - 1;
      raw[px] = border ? 255 : r;
      raw[px + 1] = border ? 255 : g;
      raw[px + 2] = border ? 255 : b;
      raw[px + 3] = 255;
    }
  }
  return encodeUncompressedRgbaPng(size, size, raw);
}

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]!;
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Buffer): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]!) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodeUncompressedRgbaPng(width: number, height: number, scanlines: Buffer): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  // Zlib store block (sıkıştırmasız, max 65535 bayt — 16x16 için ~1 KB)
  const blockLen = scanlines.length;
  const zlib = Buffer.alloc(2 + 5 + blockLen + 4);
  zlib[0] = 0x78;
  zlib[1] = 0x01;
  zlib[2] = 0x01; // final stored block
  zlib.writeUInt16LE(blockLen, 3);
  zlib.writeUInt16LE(blockLen ^ 0xffff, 5);
  scanlines.copy(zlib, 7);
  zlib.writeUInt32BE(adler32(scanlines), 7 + blockLen);

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
