export interface ParsedPeerChatMessage {
  senderTitle: string;
  senderProvider?: string;
  body: string;
}

export const PEER_MESSAGE_HEADER_HEIGHT = 24;

const PEER_CHAT_MESSAGE_RE = /^«([^»\n]+)» sohbetinden mesaj(?: \(([^)\n]+)\))?:\r?\n([\s\S]+)$/;

export function parsePeerChatMessage(text: string): ParsedPeerChatMessage | null {
  const match = PEER_CHAT_MESSAGE_RE.exec(text);
  if (!match) return null;

  const senderTitle = match[1]?.trim() ?? '';
  const senderProvider = match[2]?.trim() || undefined;
  const body = match[3]?.trim() ?? '';

  if (!senderTitle || !body) return null;

  return {
    senderTitle,
    ...(senderProvider ? { senderProvider } : {}),
    body,
  };
}
