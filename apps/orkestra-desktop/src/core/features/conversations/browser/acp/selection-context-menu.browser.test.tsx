import '@orkestra/ui/style.css';
import { useEffect, useRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import {
  attachChatSelectionListeners,
  extractCleanSelectionText,
  findSentenceBounds,
  findWordBounds,
} from './chat-text-selection';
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

describe('findWordBounds ve findSentenceBounds', () => {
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

  it('3 tık cümle sınırını saat, sürüm, sayı, sıra numarası ve kısaltmaları bölmeden en son noktaya kadar bulur', () => {
    const para =
      "1. İlk cümle burada bitti. İkinci cümle saat 14.30'da v1.2.138 ile Dr. Ahmet geldi! Üçüncü cümle mi? Son cümle.";
    const sent = (needle: string) => {
      const idx = para.indexOf(needle) + 2;
      const bounds = findSentenceBounds(para, idx);
      return bounds ? para.slice(bounds[0], bounds[1]) : '';
    };

    expect(sent('burada')).toBe('1. İlk cümle burada bitti.');
    expect(sent('14.30')).toBe("İkinci cümle saat 14.30'da v1.2.138 ile Dr. Ahmet geldi!");
    expect(sent('Ahmet')).toBe("İkinci cümle saat 14.30'da v1.2.138 ile Dr. Ahmet geldi!");
    expect(sent('Üçüncü')).toBe('Üçüncü cümle mi?');
    expect(sent('Son cümle')).toBe('Son cümle.');
  });
});

/**
 * Gerçek chat-ui Prose ve Code bileşenlerindeki `position: absolute` + `display: inline-block` +
 * `transform: translateY(-50%)` + `gapBefore` düzenini birebir taklit eder ve
 * native capture listener'ı gerçek DOM kökü üzerine bağlar.
 */
function RealProseSelectionHarness({ onAddToDraft }: { onAddToDraft: (text: string) => void }) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const menu = useSelectionContextMenu({ onAddToDraft });

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    return attachChatSelectionListeners(el);
  }, []);

  const lineStyle = (top: number): React.CSSProperties => ({
    position: 'absolute',
    top: `${top}px`,
    left: '16px',
    height: '22px',
    display: 'flex',
    alignItems: 'baseline',
    userSelect: 'text',
  });

  const fragStyle = (left: number, bold = false): React.CSSProperties => ({
    position: 'absolute',
    left: `${left}px`,
    top: '50%',
    transform: 'translateY(-50%)',
    display: 'inline-block',
    whiteSpace: 'pre',
    lineHeight: 1,
    fontSize: '14px',
    fontWeight: bold ? 600 : 400,
    userSelect: 'text',
  });

  return (
    <div
      ref={rootRef}
      data-chat-surface=""
      className="dark emdark bg-background p-6 text-foreground"
      onContextMenu={menu.onContextMenu}
    >
      <div style={{ position: 'relative', width: '560px', height: '280px' }}>
        <div
          style={{
            position: 'absolute',
            width: '1px',
            height: '1px',
            overflow: 'hidden',
            clip: 'rect(0, 0, 0, 0)',
            userSelect: 'none',
          }}
        >
          Gizli ekran okuyucu kopyası
        </div>
        <div
          data-chat-message-body="assistant"
          style={{ position: 'relative', width: '560px', height: '186px' }}
        >
          {/* 1. Paragraf: 3 satır, cümleler satır aşıyor, bold/normal gapBefore geçişli */}
          <div
            data-selectable-block="prose"
            data-testid="para-1"
            style={{
              position: 'absolute',
              top: '0px',
              left: '0px',
              width: '560px',
              height: '72px',
            }}
          >
            <span
              aria-hidden="true"
              style={{ position: 'absolute', left: '4px', top: '11px', userSelect: 'none' }}
            >
              •
            </span>
            <div data-selectable-line="" style={lineStyle(0)}>
              <span data-testid="bold-frag" style={fragStyle(0, true)}>
                Anlık yazma:
              </span>
              <span data-testid="sentence1-part1" style={fragStyle(96)}>
                Konuşmaya başlayınca metin
              </span>
            </div>
            <div data-selectable-line="" style={lineStyle(24)}>
              <span data-testid="sentence1-part2" style={fragStyle(0)}>
                hemen akar. İkinci cümle burada başlar
              </span>
            </div>
            <div data-selectable-line="" style={lineStyle(48)}>
              <span data-testid="sentence2-part2" style={fragStyle(0)}>
                ve üçüncü satırda biter.
              </span>
            </div>
          </div>

          {/* 2. Paragraf: inline-code çipi + hemen ardından gelen nokta */}
          <div
            data-selectable-block="prose"
            data-testid="para-2"
            style={{
              position: 'absolute',
              top: '96px',
              left: '0px',
              width: '560px',
              height: '24px',
            }}
          >
            <div data-selectable-line="" style={lineStyle(0)}>
              <span data-testid="para2-span" style={fragStyle(0)}>
                İkinci paragraf{' '}
              </span>
              <span
                data-testid="inline-code-span"
                style={{
                  ...fragStyle(102),
                  paddingLeft: '4px',
                  paddingRight: '4px',
                }}
              >
                foo.ts
              </span>
              <span data-testid="para2-tail" style={fragStyle(152)}>
                . Asla 4 tıkta 1. paragrafla birleşmemeli.
              </span>
            </div>
          </div>

          {/* 3. Kod bloğu: Shiki token <span>'ları içeren kod satırları */}
          <div
            data-selectable-block="code"
            data-testid="code-block"
            style={{
              position: 'absolute',
              top: '132px',
              left: '0px',
              width: '560px',
              height: '44px',
            }}
          >
            <button type="button" style={{ position: 'absolute', right: 0, userSelect: 'none' }}>
              Kodu kopyala
            </button>
            <div>
              <div data-testid="code-line-1" style={{ height: '20px', lineHeight: '20px' }}>
                <span data-testid="code-tok-const">const</span>{' '}
                <span data-testid="code-tok-name">sonuc</span> = 42;
              </div>
              <div data-testid="code-line-2" style={{ height: '20px', lineHeight: '20px' }}>
                <span>return</span> <span>sonuc</span>;
              </div>
            </div>
          </div>
        </div>
        {/* Kullanıcı mesaj balonu */}
        <div
          data-chat-message-body="user"
          style={{ position: 'relative', marginTop: '20px', width: '440px', height: '32px' }}
        >
          <div
            data-selectable-block="prose"
            style={{
              position: 'absolute',
              top: '0px',
              left: '0px',
              width: '440px',
              height: '24px',
            }}
          >
            <div data-selectable-line="" style={lineStyle(0)}>
              <span data-testid="user-msg-span" style={fragStyle(0)}>
                Sadece deneme yapıyorum kanka. İkinci cümlem bu.
              </span>
            </div>
          </div>
        </div>
        <div style={{ position: 'absolute', bottom: 0, userSelect: 'none' }}>
          23 dk 46 sn çalıştı · 23:26
        </div>
      </div>
      {menu.element}
    </div>
  );
}

function getWordOffsetInSpan(span: HTMLElement, word: string): { x: number; y: number } {
  const textNode = span.firstChild as Text;
  const wordPos = textNode.nodeValue!.indexOf(word) + Math.floor(word.length / 2);
  const charRange = document.createRange();
  charRange.setStart(textNode, wordPos);
  charRange.setEnd(textNode, wordPos + 1);
  const charRect = charRange.getBoundingClientRect();
  const spanRect = span.getBoundingClientRect();
  return {
    x: Math.round(charRect.left - spanRect.left + charRect.width / 2),
    y: Math.round(charRect.top - spanRect.top + charRect.height / 2),
  };
}

describe('Gerçek Chromium fare tıklamalarıyla 2 / 3 / 4 tık metin seçimi', () => {
  it('gerçek Prose satır aşan cümlede: 2 tık kelime, 3 tık noktaya kadar cümle, 4 tık paragraf seçer ve asla tüm sayfayı seçmez', async () => {
    const added: string[] = [];
    const screen = await render(<RealProseSelectionHarness onAddToDraft={(t) => added.push(t)} />);
    const s1Span = screen.container.querySelector('[data-testid="sentence1-part1"]') as HTMLElement;
    const s1Loc = page.elementLocator(s1Span);
    const pos = getWordOffsetInSpan(s1Span, 'başlayınca');

    // Not: Vitest PlaywrightLocator `processPlaywrightPosition` verilen position nesnesini
    // yerinde çarparak bozar; bu yüzden her çağrıda `{ ...pos }` kopyası verilir.

    // 2 gerçek tık → yalnızca "başlayınca"
    await s1Loc.dblClick({ position: { ...pos } });
    await new Promise((r) => setTimeout(r, 60));
    expect(extractCleanSelectionText(window.getSelection()).trim()).toBe('başlayınca');

    // 600 ms bekle -> 3 gerçek tık → 1. satırdan 2. satırdaki noktaya kadar 1. cümle!
    await new Promise((r) => setTimeout(r, 600));
    await s1Loc.tripleClick({ position: { ...pos } });
    await new Promise((r) => setTimeout(r, 60));
    const afterTriple = extractCleanSelectionText(window.getSelection()).trim();
    expect(afterTriple).toBe('Anlık yazma: Konuşmaya başlayınca metin hemen akar.');
    expect(afterTriple).not.toContain('İkinci cümle');

    // 4. gerçek tık (aynı noktaya, 550ms içinde) → tüm 1. paragraf (3 satır), 2. paragrafa TAŞMAZ!
    await s1Loc.click({ position: { ...pos } });
    await new Promise((r) => setTimeout(r, 60));
    const afterQuad = extractCleanSelectionText(window.getSelection()).trim();
    expect(afterQuad).toBe(
      'Anlık yazma: Konuşmaya başlayınca metin hemen akar. İkinci cümle burada başlar ve üçüncü satırda biter.'
    );
    expect(afterQuad).not.toContain('İkinci paragraf');
    expect(afterQuad).not.toContain('Gizli ekran okuyucu');
    expect(afterQuad).not.toContain('23 dk 46 sn');

    // 5. hızlı tık gelse bile paragrafta kalır, asla tüm sayfayı seçmez!
    await s1Loc.click({ position: { ...pos } });
    await new Promise((r) => setTimeout(r, 60));
    expect(extractCleanSelectionText(window.getSelection()).trim()).toBe(afterQuad);

    // Cmd+C / copy olayı document.body odaklıyken bile Prose satırlarını temiz tek boşlukla kopyalar
    const dt = new DataTransfer();
    const copyEv = new ClipboardEvent('copy', {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    document.body.dispatchEvent(copyEv);
    expect(copyEv.defaultPrevented).toBe(true);
    expect(dt.getData('text/plain')).toBe(afterQuad);

    // Sağ tık: seçimi bozmaz, menüyü açar ve seçilen metni aktarır
    await s1Loc.click({ button: 'right', position: { ...pos } });
    await vi.waitFor(() => {
      const menuEl = document.body.querySelector('[role="menu"]');
      expect(menuEl).toBeTruthy();
      expect(menuEl?.textContent).toContain('Kopyala');
      expect(menuEl?.textContent).toContain('Paragrafı seç');
      expect(menuEl?.textContent).not.toContain('Tüm mesajı seç');
    });

    const addContextBtn = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find(
      (btn) => btn.textContent?.includes('Seçimi bağlam olarak ekle')
    ) as HTMLButtonElement;
    expect(addContextBtn.disabled).toBe(false);
    addContextBtn.click();
    expect(added).toEqual([`> ${afterQuad}`]);

    await screen.unmount();
  });

  it('satır aşan 2. cümlede, blok üst boşluğunda, inline-code çipinde, kod bloğunda ve kullanıcı balonunda 2 / 3 / 4 tık kusursuz çalışır', async () => {
    const screen = await render(<RealProseSelectionHarness onAddToDraft={() => {}} />);

    // 2. satırdaki 2. cümle ("İkinci cümle burada başlar" -> 3. satır "ve üçüncü satırda biter.")
    const s2Span = screen.container.querySelector('[data-testid="sentence1-part2"]') as HTMLElement;
    const s2Loc = page.elementLocator(s2Span);
    const pos2 = getWordOffsetInSpan(s2Span, 'burada');

    await s2Loc.dblClick({ position: { ...pos2 } });
    await new Promise((r) => setTimeout(r, 60));
    expect(extractCleanSelectionText(window.getSelection()).trim()).toBe('burada');

    // İnsan hızında (80 ms sonra) 3. tık -> sadece 2. cümle (2. satır ortasından 3. satır sonundaki noktaya!)
    await new Promise((r) => setTimeout(r, 80));
    await s2Loc.click({ position: { ...pos2 } });
    await new Promise((r) => setTimeout(r, 60));
    expect(extractCleanSelectionText(window.getSelection()).trim()).toBe(
      'İkinci cümle burada başlar ve üçüncü satırda biter.'
    );

    // 80 ms sonra 4. tık -> sadece 1. paragraf!
    await new Promise((r) => setTimeout(r, 80));
    await s2Loc.click({ position: { ...pos2 } });
    await new Promise((r) => setTimeout(r, 60));
    const quad = extractCleanSelectionText(window.getSelection()).trim();
    expect(quad).toContain('Anlık yazma:');
    expect(quad).toContain('ve üçüncü satırda biter.');
    expect(quad).not.toContain('İkinci paragraf');

    // 600 ms sonra 1. satırın 2px ÜSTÜNE (blok boşluğuna) 2 tık -> satır sonuna zıplamaz, tam alttaki kelimeyi seçer!
    await new Promise((r) => setTimeout(r, 600));
    const para1El = screen.container.querySelector('[data-testid="para-1"]') as HTMLElement;
    const s1Span = screen.container.querySelector('[data-testid="sentence1-part1"]') as HTMLElement;
    const s1WordPos = getWordOffsetInSpan(s1Span, 'başlayınca');
    const para1Rect = para1El.getBoundingClientRect();
    const s1Rect = s1Span.getBoundingClientRect();
    const aboveWordPos = {
      x: Math.round(s1Rect.left - para1Rect.left + s1WordPos.x),
      y: Math.max(1, Math.round(s1Rect.top - para1Rect.top - 2)),
    };
    await page.elementLocator(para1El).dblClick({ position: { ...aboveWordPos } });
    await new Promise((r) => setTimeout(r, 60));
    expect(extractCleanSelectionText(window.getSelection()).trim()).toBe('başlayınca');

    // 600 ms sonra inline-code çipi + nokta olan 2. paragrafta 3 tık -> yapay boşluk olmadan cümleyi seçer
    await new Promise((r) => setTimeout(r, 600));
    const inlineCodeEl = screen.container.querySelector(
      '[data-testid="inline-code-span"]'
    ) as HTMLElement;
    await page.elementLocator(inlineCodeEl).tripleClick();
    await new Promise((r) => setTimeout(r, 60));
    expect(extractCleanSelectionText(window.getSelection()).trim()).toBe('İkinci paragraf foo.ts.');

    // 600 ms sonra Shiki token <span> içeren kod bloğunda 3 tık -> tek token değil TÜM satır; 4 tık -> tüm kod bloğu
    await new Promise((r) => setTimeout(r, 600));
    const codeTokEl = screen.container.querySelector(
      '[data-testid="code-tok-name"]'
    ) as HTMLElement;
    const codeTokLoc = page.elementLocator(codeTokEl);
    await codeTokLoc.tripleClick();
    await new Promise((r) => setTimeout(r, 60));
    expect(extractCleanSelectionText(window.getSelection()).trim()).toBe('const sonuc = 42;');

    await new Promise((r) => setTimeout(r, 80));
    await codeTokLoc.click();
    await new Promise((r) => setTimeout(r, 60));
    const codeBlockSel = extractCleanSelectionText(window.getSelection()).trim();
    expect(codeBlockSel).toContain('const sonuc = 42;');
    expect(codeBlockSel).toContain('return sonuc;');
    expect(codeBlockSel).not.toContain('Kodu kopyala');

    // 600 ms sonra kullanıcı mesaj balonuna 2 tık -> kelime, 3 tık -> 1. cümle, 4 tık -> tüm kullanıcı paragrafı
    await new Promise((r) => setTimeout(r, 600));
    const userSpan = screen.container.querySelector('[data-testid="user-msg-span"]') as HTMLElement;
    const userLoc = page.elementLocator(userSpan);
    const userPos = getWordOffsetInSpan(userSpan, 'deneme');

    await userLoc.dblClick({ position: { ...userPos } });
    await new Promise((r) => setTimeout(r, 60));
    expect(extractCleanSelectionText(window.getSelection()).trim()).toBe('deneme');

    await new Promise((r) => setTimeout(r, 70));
    await userLoc.click({ position: { ...userPos } });
    await new Promise((r) => setTimeout(r, 60));
    expect(extractCleanSelectionText(window.getSelection()).trim()).toBe(
      'Sadece deneme yapıyorum kanka.'
    );

    await new Promise((r) => setTimeout(r, 70));
    await userLoc.click({ position: { ...userPos } });
    await new Promise((r) => setTimeout(r, 60));
    expect(extractCleanSelectionText(window.getSelection()).trim()).toBe(
      'Sadece deneme yapıyorum kanka. İkinci cümlem bu.'
    );

    // 600 ms sonra tek tıkla seçim doğal olarak temizlenir
    await new Promise((r) => setTimeout(r, 600));
    await userLoc.click({ position: { ...userPos } });
    expect(window.getSelection()?.isCollapsed).toBe(true);

    await screen.unmount();
  });
});
