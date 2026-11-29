import { describe, expect, it } from 'vitest';
import { PEER_MESSAGE_HEADER_HEIGHT, parsePeerChatMessage } from './peer-chat-message';
import { pinnedPromptLine } from './pinned-prompt-line';

describe('parsePeerChatMessage', () => {
  it('parses a peer message with provider', () => {
    expect(
      parsePeerChatMessage('«Backend API» sohbetinden mesaj (Claude):\nEndpoint hazır, test edebilirsin.')
    ).toEqual({
      senderTitle: 'Backend API',
      senderProvider: 'Claude',
      body: 'Endpoint hazır, test edebilirsin.',
    });
  });

  it('parses a peer message without provider', () => {
    expect(parsePeerChatMessage('«Tasarım» sohbetinden mesaj:\nYeni renk paleti eklendi.')).toEqual({
      senderTitle: 'Tasarım',
      body: 'Yeni renk paleti eklendi.',
    });
  });

  it('handles multiline body and CRLF line endings', () => {
    expect(
      parsePeerChatMessage(
        '«Veritabanı» sohbetinden mesaj (Codex):\r\n  İlk satır\n\n- madde 1\n- madde 2  '
      )
    ).toEqual({
      senderTitle: 'Veritabanı',
      senderProvider: 'Codex',
      body: 'İlk satır\n\n- madde 1\n- madde 2',
    });
  });

  it('returns null for normal user messages or empty bodies', () => {
    expect(parsePeerChatMessage('Normal bir kullanıcı mesajı')).toBeNull();
    expect(parsePeerChatMessage('«Backend» sohbetinden mesaj (Claude):\n   \n  ')).toBeNull();
    expect(parsePeerChatMessage('«» sohbetinden mesaj:\nMerhaba')).toBeNull();
    expect(parsePeerChatMessage('Ön yazı «Backend» sohbetinden mesaj:\nMerhaba')).toBeNull();
  });

  it('exports the expected header height constant', () => {
    expect(PEER_MESSAGE_HEADER_HEIGHT).toBe(24);
  });
});

describe('pinnedPromptLine with peer chat messages', () => {
  it('formats incoming peer messages as a single-line summary', () => {
    expect(
      pinnedPromptLine(
        '«Backend API» sohbetinden mesaj (Antigravity):\n## **Migration** tamamlandı\nİkinci satır'
      )
    ).toBe('«Backend API» → Migration tamamlandı');
  });

  it('keeps normal user messages unchanged', () => {
    expect(pinnedPromptLine('## **Plan**\nDetay')).toBe('Plan');
  });
});
