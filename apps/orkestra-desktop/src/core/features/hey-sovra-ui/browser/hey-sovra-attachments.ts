import type { HeySovraAttachment } from './types';

const CLIPBOARD_PREVIEW_MAX_CHARS = 28;

export function formatAttachmentChip(attachment: HeySovraAttachment): {
  title: string;
  preview?: string;
} {
  if (attachment.kind === 'clipboard') {
    const raw = (attachment.text ?? attachment.label ?? '').replace(/\s+/g, ' ').trim();
    if (!raw || raw.toLowerCase() === 'pano') {
      return { title: 'Pano' };
    }
    const preview =
      raw.length > CLIPBOARD_PREVIEW_MAX_CHARS
        ? `${raw.slice(0, CLIPBOARD_PREVIEW_MAX_CHARS).trimEnd()}…`
        : raw;
    return { title: 'Pano', preview };
  }

  const label = attachment.label?.trim();
  return {
    title: label && label.length > 0 ? label : 'Ekran görüntüsü',
  };
}

export function upsertContextAttachment(
  list: readonly HeySovraAttachment[],
  incoming: HeySovraAttachment
): HeySovraAttachment[] {
  if (incoming.kind === 'screenshot' || incoming.kind === 'clipboard') {
    const filtered = list.filter((item) => item.kind !== incoming.kind);
    return [...filtered, incoming];
  }
  return [...list, incoming];
}

export function buildDefaultPromptForAttachments(attachments: readonly HeySovraAttachment[]): string {
  const hasScreen = attachments.some((item) => item.kind === 'screenshot' || item.kind === 'image');
  const hasClipboard = attachments.some((item) => item.kind === 'clipboard');
  if (hasScreen && hasClipboard) {
    return 'Eklenen ekran görüntüsü ve panoya bak';
  }
  if (hasScreen) {
    return 'Ekranıma bak';
  }
  return 'Panodaki içeriğe bak';
}
