import '@orkestra/ui/style.css';
import { useMemo } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import { createChatSelectionHandlers, findWordBounds } from './chat-text-selection';
import { extractLinkHref, useSelectionContextMenu } from './selection-context-menu';

vi.mock('@core/features/settings/api/browser/use-app-settings-key', () => ({
  useAppSettingsKey: () => ({ value: { redactTranscriptSecrets: false } }),
}));

describe('extractLinkHref', () => {
  it('returns the href when right-clicking directly on or inside an anchor', () => {
    const anchor = document.createElement('a');
    anchor.setAttribute('href', 'https://github.com/can890/orkestra/releases');
    const span = document.createElement('span');
    span.textContent = 'Releases';
    anchor.appendChild(span);

    expect(extractLinkHref(anchor)).toBe('https://github.com/can890/orkestra/releases');
    expect(extractLinkHref(span)).toBe('https://github.com/can890/orkestra/releases');
    expect(extractLinkHref(span.firstChild)).toBe('https://github.com/can890/orkestra/releases');
  });

  it('preserves file:// links verbatim and returns empty string outside links', () => {
    const fileAnchor = document.createElement('a');
    fileAnchor.setAttribute('href', 'file:///Users/selim/test.ts#L10');
    const plain = document.createElement('p');
    plain.textContent = 'Düz metin';

    expect(extractLinkHref(fileAnchor)).toBe('file:///Users/selim/test.ts#L10');
    expect(extractLinkHref(plain)).toBe('');
    expect(extractLinkHref(null)).toBe('');
  });
});

describe('findWordBounds', () => {
  it('Türkçe kelimeleri, kesme işaretli ekleri ve sayıları tek kelime olarak seçer', () => {
    const line = "GitHub'dan 7–8 milisaniyelik 150.000 TL";
    const slice = (idx: number) => {
      const bounds = findWordBounds(line, idx);
      return bounds ? line.slice(bounds[0], bounds[1]) : '';
    };
    expect(slice(2)).toBe("GitHub'dan");
    expect(slice(12)).toBe('7–8');
    expect(slice(18)).toBe('milisaniyelik');
    expect(slice(32)).toBe('150.000');
  });
});

function ChatMessageSelectionHarness({ onAddToDraft }: { onAddToDraft: (text: string) => void }) {
  const handlers = useMemo(() => createChatSelectionHandlers(), []);
  const menu = useSelectionContextMenu({ onAddToDraft });

  return (
    <div
      data-chat-surface=""
      className="dark emdark bg-background p-6 text-foreground"
      onMouseDown={handlers.onMouseDown}
      onCopy={handlers.onCopy}
      onContextMenu={menu.onContextMenu}
    >
      <div className="relative">
        <div style={{ userSelect: 'none' }} data-testid="sr-only-copy">
          Gizli kopya metni
        </div>
        <div data-chat-message-body="assistant">
          <div data-selectable-block="prose" data-testid="para-1">
            <span aria-hidden="true" style={{ userSelect: 'none' }}>
              •
            </span>
            <div data-selectable-line="">
              <span data-testid="word-target">Konuşurken anlık yazma: </span>
              <span>Mikrofona basıp</span>
            </div>
            <div data-selectable-line="">
              <span>konuşmaya başladığın anda</span>
            </div>
            <div data-selectable-line="">
              <span>kelimeler doğrudan akıyor.</span>
            </div>
          </div>
          <div data-selectable-block="prose" data-testid="para-2">
            <div data-selectable-line="">
              <span>İkinci paragraf burada yer alıyor.</span>
            </div>
          </div>
        </div>
        <div style={{ userSelect: 'none' }} data-testid="footer-meta">
          23 dk 46 sn çalıştı · 23:26
        </div>
      </div>
      {menu.element}
    </div>
  );
}

describe('Sohbet mesajlarında 2 / 3 / 4 tıkla metin seçimi ve sağ tık menüsü', () => {
  it('2 tıkla kelimeyi, 3 tıkla tüm paragrafı, 4 tıkla tüm mesajı seçer ve sağ tıkta seçimi korur', async () => {
    const added: string[] = [];
    const screen = await render(
      <ChatMessageSelectionHarness onAddToDraft={(t) => added.push(t)} />
    );
    const wordSpan = screen.container.querySelector('[data-testid="word-target"]') as HTMLElement;
    const rect = wordSpan.getBoundingClientRect();
    const cx = Math.round(rect.left + 12);
    const cy = Math.round(rect.top + rect.height / 2);

    const fireLeftDown = (detail: number) =>
      wordSpan.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          detail,
          clientX: cx,
          clientY: cy,
        })
      );

    // 1. tık -> ardından 2. tık: tek Türkçe kelimeyi ("Konuşurken") seçer
    fireLeftDown(1);
    fireLeftDown(2);
    expect(window.getSelection()?.toString().trim()).toBe('Konuşurken');

    // 3. tık: 3 satırlık tüm 1. paragrafı (bullet hariç) seçer
    fireLeftDown(3);
    const tripleText = window.getSelection()?.toString().replace(/\s+/g, ' ').trim();
    expect(tripleText).toBe(
      'Konuşurken anlık yazma: Mikrofona basıp konuşmaya başladığın anda kelimeler doğrudan akıyor.'
    );
    expect(tripleText).not.toContain('İkinci paragraf');
    expect(tripleText).not.toContain('•');

    // 4. tık: tüm mesaj gövdesini seçer; gizli srOnly ve footer saat bilgisini dışlar
    fireLeftDown(4);
    const quadText = window.getSelection()?.toString().replace(/\s+/g, ' ').trim();
    expect(quadText).toContain('Konuşurken anlık yazma:');
    expect(quadText).toContain('İkinci paragraf burada yer alıyor.');
    expect(quadText).not.toContain('Gizli kopya metni');
    expect(quadText).not.toContain('23 dk 46 sn');

    // Sağ tık: mevcut seçimi bozmaz ve menüyü açar
    const rightDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      button: 2,
      clientX: cx,
      clientY: cy,
    });
    wordSpan.dispatchEvent(rightDown);
    expect(rightDown.defaultPrevented).toBe(true);

    wordSpan.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: cx,
        clientY: cy,
      })
    );

    await vi.waitFor(() => {
      const menuEl = document.body.querySelector('[role="menu"]');
      expect(menuEl).toBeTruthy();
      expect(menuEl?.textContent).toContain('Kopyala');
      expect(menuEl?.textContent).toContain('Paragrafı seç');
      expect(menuEl?.textContent).toContain('Tüm mesajı seç');
    });

    // Seçimi bağlam olarak ekle -> kırık satır sonu olmadan temiz metin aktarır
    const addContextBtn = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find(
      (btn) => btn.textContent?.includes('Seçimi bağlam olarak ekle')
    ) as HTMLButtonElement;
    expect(addContextBtn.disabled).toBe(false);
    addContextBtn.click();

    expect(added).toHaveLength(1);
    expect(added[0]).toContain(
      '> Konuşurken anlık yazma: Mikrofona basıp konuşmaya başladığın anda kelimeler doğrudan akıyor.'
    );
    expect(added[0]).toContain('> İkinci paragraf burada yer alıyor.');

    await screen.unmount();
  });
});
