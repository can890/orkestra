import { describe, expect, it } from 'vitest';
import {
  createLeakedSystemMessageFilter,
  stripLeakedSystemMessages,
} from './leaked-system-message';

const REAL_LEAK_BLOCK = [
  'user',
  'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.',
  '',
  '<SYSTEM_MESSAGE>',
  '[Message] timestamp=2026-12-04T19:06:12Z sender=f3554457-eb4f-48a9-9bf4-a8c7a0914dc5/task-228 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 150s: export PATH="$HOME/.local/bin:$PATH"',
  'uv run --with aardwolf python3 - <<\'PY\'',
  '    factory = RDPConnectionFactory.from_url(url, ios)',
  '    conn = factory.get_connection(ios)',
  'PY',
  '</SYSTEM_MESSAGE>',
].join('\n');

function runStreamByStep(text: string, chunkSize: number): { chunks: string[]; full: string } {
  const filter = createLeakedSystemMessageFilter();
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    const out = filter.push(text.slice(i, i + chunkSize));
    if (out) chunks.push(out);
  }
  const tail = filter.flush();
  if (tail) chunks.push(tail);
  return { chunks, full: chunks.join('') };
}

describe('stripLeakedSystemMessages', () => {
  it('strips leaked background-task SYSTEM_MESSAGE after normal assistant prose', () => {
    const input =
      'Bağlandım; ağ, DNS, IPv6 ayarlarını okuyor ve İstanbul saat dilimiyle eBay giriş isteğini test ediyorum.\n' +
      REAL_LEAK_BLOCK;
    expect(stripLeakedSystemMessages(input)).toBe(
      'Bağlandım; ağ, DNS, IPv6 ayarlarını okuyor ve İstanbul saat dilimiyle eBay giriş isteğini test ediyorum.'
    );
  });

  it('strips leaked block cleanly regardless of streaming chunk size (1, 2, 3, 7, 19 chars)', () => {
    const input = 'Test ediyorum.\n' + REAL_LEAK_BLOCK;
    for (const size of [1, 2, 3, 7, 19]) {
      const { chunks, full } = runStreamByStep(input, size);
      expect(full).toBe('Test ediyorum.');
      for (const piece of chunks) {
        expect(piece).not.toContain('SYSTEM_MESSAGE');
        expect(piece).not.toContain('RDPConnectionFactory');
        expect(piece).not.toContain('Background command');
      }
    }
  });

  it('strips multiple consecutive leaked blocks and preserves prose before and after', () => {
    const input =
      'İlk bildirim.\n' +
      REAL_LEAK_BLOCK +
      '\n\n' +
      REAL_LEAK_BLOCK +
      '\nmodel\nSonuç hazır, sorun IP kaynaklı.';
    expect(stripLeakedSystemMessages(input)).toBe(
      'İlk bildirim.\n\nSonuç hazır, sorun IP kaynaklı.'
    );
    expect(runStreamByStep(input, 3).full).toBe('İlk bildirim.\n\nSonuç hazır, sorun IP kaynaklı.');
  });

  it('strips a message that consists solely of a leaked system block', () => {
    expect(stripLeakedSystemMessages(REAL_LEAK_BLOCK)).toBe('');
    expect(runStreamByStep(REAL_LEAK_BLOCK, 5).full).toBe('');
  });

  it('strips direct <SYSTEM_MESSAGE> blocks without the preamble sentence', () => {
    const input =
      'Hazırlıyorum.\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T19:00:00Z sender=sys content=done\n</SYSTEM_MESSAGE>';
    expect(stripLeakedSystemMessages(input)).toBe('Hazırlıyorum.');
    expect(runStreamByStep(input, 2).full).toBe('Hazırlıyorum.');
  });

  it('strips hook-injected <SYSTEM_MESSAGE> blocks', () => {
    const input =
      'Bitti.\n<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\nAtlas hatırlatması\n</SYSTEM_MESSAGE>';
    expect(stripLeakedSystemMessages(input)).toBe('Bitti.');
  });

  it('strips an unterminated leaked block when stream is cut short', () => {
    const input =
      'Bekliyorum.\nuser\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T19:06:12Z content=long code...';
    expect(stripLeakedSystemMessages(input)).toBe('Bekliyorum.');
    expect(runStreamByStep(input, 4).full).toBe('Bekliyorum.');
  });

  it('hides an incomplete leaked prefix while streaming=true and restores harmless trailing text when settled', () => {
    const partialLeak = 'Bekliyorum.\nuser\nThe following is a <SYS';
    expect(stripLeakedSystemMessages(partialLeak, { streaming: true })).toBe('Bekliyorum.');

    const harmless = 'Seçenekler:\nuser';
    expect(stripLeakedSystemMessages(harmless, { streaming: false })).toBe('Seçenekler:\nuser');
  });

  it('preserves normal prose mentioning <SYSTEM_MESSAGE> inline or standalone user lines', () => {
    const inlineMention =
      'Kök sebebi buldum: arka plan bildirimleri (`<SYSTEM_MESSAGE>`) filtrelenmeden sızıyor.\nuser: selim\nsystem: macOS';
    expect(stripLeakedSystemMessages(inlineMention)).toBe(inlineMention);
    expect(runStreamByStep(inlineMention, 3).full).toBe(inlineMention);
  });

  it('preserves documentation examples inside fenced code blocks', () => {
    const fenced = [
      'Örnek format:',
      '```text',
      'user',
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user.',
      '<SYSTEM_MESSAGE>',
      '[Message] timestamp=2026-12-04T19:00:00Z sender=a content=b',
      '</SYSTEM_MESSAGE>',
      '```',
      'Bu sadece örnektir.',
    ].join('\n');
    expect(stripLeakedSystemMessages(fenced)).toBe(fenced);
    expect(runStreamByStep(fenced, 2).full).toBe(fenced);
  });

  it('still strips a leak that appears after a closed fenced code block', () => {
    const input = ['```js', 'console.log("ok");', '```', REAL_LEAK_BLOCK].join('\n');
    expect(stripLeakedSystemMessages(input)).toBe('```js\nconsole.log("ok");\n```');
    expect(runStreamByStep(input, 3).full).toBe('```js\nconsole.log("ok");\n```');
  });

  it('handles CRLF line endings cleanly', () => {
    const crlf = ('Devam ediyorum.\n' + REAL_LEAK_BLOCK).replace(/\n/g, '\r\n');
    expect(stripLeakedSystemMessages(crlf)).toBe('Devam ediyorum.');
    expect(runStreamByStep(crlf, 4).full).toBe('Devam ediyorum.');
  });

  it('streams inline-code lines immediately without waiting for a newline', () => {
    const filter = createLeakedSystemMessageFilter();
    expect(filter.push('`nic-336516` hesabını kontrol ediyorum.')).toBe(
      '`nic-336516` hesabını kontrol ediyorum.'
    );
    expect(filter.flush()).toBe('');
  });
});
