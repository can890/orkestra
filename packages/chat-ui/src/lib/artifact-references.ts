import type { TranscriptArtifact } from '@orkestra/core/runtimes/acp/api/client';

export type ArtifactKind = 'image' | 'video' | 'audio' | 'pdf' | 'document' | 'file';

/** Belge: masaüstünün dosya bölmesinde okunur biçimde (önizleme) açılabilen metin ve ofis dosyaları. */
const DOCUMENT_EXTENSIONS: Readonly<Record<string, string>> = {
  md: 'Markdown',
  markdown: 'Markdown',
  mdx: 'Markdown',
  txt: 'Metin',
  html: 'HTML',
  htm: 'HTML',
  csv: 'CSV',
  tsv: 'TSV',
  ipynb: 'Notebook',
  docx: 'Word',
  xlsx: 'Excel',
  pptx: 'PowerPoint',
};

const DOCUMENT_MIME_LABELS: Readonly<Record<string, string>> = {
  'text/markdown': 'Markdown',
  'text/plain': 'Metin',
  'text/html': 'HTML',
  'text/csv': 'CSV',
  'text/tab-separated-values': 'TSV',
};

function artifactExtension(uri: string): string {
  const path = uri.split(/[?#]/)[0]!.toLowerCase();
  return /\.([a-z0-9]+)$/.exec(path)?.[1] ?? '';
}

function artifactMime(artifact: TranscriptArtifact): string {
  return artifact.mimeType ?? /^data:([^;,]+)/.exec(artifact.uri)?.[1] ?? '';
}

export function artifactKind(artifact: TranscriptArtifact): ArtifactKind {
  const mime = artifactMime(artifact);
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime === 'application/pdf') return 'pdf';
  if (DOCUMENT_MIME_LABELS[mime]) return 'document';
  const path = artifact.uri.split(/[?#]/)[0].toLowerCase();
  if (/\.(png|jpe?g|gif|webp|avif|svg)$/.test(path)) return 'image';
  if (/\.(mp4|webm|mov|m4v|ogv)$/.test(path)) return 'video';
  if (/\.(mp3|wav|ogg|m4a|aac|flac)$/.test(path)) return 'audio';
  if (/\.pdf$/.test(path)) return 'pdf';
  if (DOCUMENT_EXTENSIONS[artifactExtension(artifact.uri)]) return 'document';
  return 'file';
}

/** Belge kartında adın yanında gösterilen kısa tür etiketi ("Markdown", "Metin"…). */
export function documentTypeLabel(artifact: TranscriptArtifact): string | null {
  return (
    DOCUMENT_MIME_LABELS[artifactMime(artifact)] ??
    DOCUMENT_EXTENSIONS[artifactExtension(artifact.uri)] ??
    null
  );
}

/** Bu makinedeki mutlak bir yol mu (`/a/b.md`, `file:///a/b.md`, `C:\a\b.md`)? */
function isAbsoluteLocalPath(uri: string): boolean {
  if (/^file:/i.test(uri)) return true;
  if (/^[A-Za-z]:[\\/]/.test(uri)) return true;
  return uri.startsWith('/') && !uri.startsWith('//');
}

/** Same file whether written as a plain path or a `file:` URI (`file:///a%20b.mp4` → `/a b.mp4`). */
export function artifactPathKey(uri: string): string {
  if (!/^file:/i.test(uri)) return uri;
  const rest = uri.slice('file:'.length).split(/[?#]/)[0] ?? '';
  const path = rest.startsWith('//') ? rest.replace(/^\/\/(?:localhost)?/i, '') : rest;
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * Card title: the link label, unless it is an address itself (`[file:// link](file:///…)`), in
 * which case the file's own name is shown.
 */
export function artifactDisplayName(uri: string, label?: string): string {
  const trimmed = label?.trim() ?? '';
  const looksLikeAddress =
    /^[A-Za-z][A-Za-z\d+.-]*:\/\//.test(trimmed) || /^file:/i.test(trimmed) || trimmed === uri;
  if (trimmed && !looksLikeAddress) return trimmed;
  return artifactPathKey(uri).split(/[\\/]/).pop() || trimmed || 'Output';
}

/**
 * Yalnızca yapay zekânın kullanıcıya açıkça sunmak için yazdığı Markdown medya gömmelerini çıkarır:
 * - Görseller için yalnızca `![açıklama](yol)`
 * - Video / ses / PDF için açık Markdown bağlantısı `[ad](yol)` veya `![ad](yol)`
 * - Belgeler (Markdown, metin, HTML, CSV, ofis) için mutlak yerel yola verilen açık bağlantı
 *   `[ad](/mutlak/yol.md)`: ajanın teslim ettiği dosya. Göreli bağlantılar (kod açıklamalarındaki
 *   `[README.md](README.md)`) ve web adresleri metin bağlantısı olarak kalır.
 * Backtick veya düz metin içinde rastgele geçen dosya yolları galeriye dökülmez.
 */
export function artifactReferences(text: string): TranscriptArtifact[] {
  const outputs: TranscriptArtifact[] = [];
  const seen = new Set<string>();
  const add = (uri: string, name?: string, isImageSyntax = false) => {
    const item = { uri, name: artifactDisplayName(uri, name) };
    if (/^(?:javascript|data:text|data:application\/html):/i.test(uri)) return;
    const kind = artifactKind(item);
    // Görseller yalnızca açık `![](...)` gömme söz dizimiyle galeri olur;
    // düz `[dosya.png](...)` linkleri metin bağlantısı olarak kalır.
    if (kind === 'image' && !isImageSyntax) return;
    if (kind === 'file' && !isImageSyntax) return;
    if (kind === 'document' && !isImageSyntax && !isAbsoluteLocalPath(uri)) return;
    const key = artifactPathKey(uri);
    if (seen.has(key)) return;
    seen.add(key);
    outputs.push(item);
  };
  for (const match of text.matchAll(
    /(!?)\[([^\]]*)\]\((?:<([^>]+)>|([^\s)]+))(?:\s+"[^"]*")?\)/g
  )) {
    const uri = match[3] ?? match[4];
    if (!uri) continue;
    add(uri, match[2], match[1] === '!');
  }
  return outputs;
}

export function uniqueArtifacts(artifacts: TranscriptArtifact[]): TranscriptArtifact[] {
  const seen = new Set<string>();
  return artifacts.filter((artifact) => {
    const key = artifactPathKey(artifact.uri);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Never use arbitrary provider-supplied schemes as embeddable browser URLs. */
export function safeArtifactUrl(uri: string): string | null {
  if (/^https?:\/\//i.test(uri) || /^blob:/i.test(uri)) return uri;
  if (
    /^data:(?:image\/(?:png|jpeg|gif|webp|avif|svg\+xml)|video\/[\w.+-]+|audio\/[\w.+-]+|application\/pdf);base64,/i.test(
      uri
    )
  )
    return uri;
  return null;
}
