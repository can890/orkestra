import '@orkestra/ui/style.css';
import { ChatComposer } from '@orkestra/ui/react/components';
import { Button } from '@orkestra/ui/react/primitives';
import { Bookmark, ChevronDown, FolderPlus, Minimize2, Repeat, Terminal } from 'lucide-react';
import { describe, expect, it } from 'vitest';
import { render } from 'vitest-browser-react';

const MOCK_MCP_SERVERS = Array.from({ length: 16 }, (_, idx) => ({
  name: `server-${idx + 1}`,
  transport: 'stdio',
}));

function rectsOverlap(a: DOMRect, b: DOMRect, tolerance = 1): boolean {
  return !(
    a.right <= b.left + tolerance ||
    b.right <= a.left + tolerance ||
    a.bottom <= b.top + tolerance ||
    b.bottom <= a.top + tolerance
  );
}

function ComposerHarness({ width }: { width: number }) {
  return (
    <div
      className="dark emdark bg-background p-3 text-foreground"
      style={{ width: `${width + 24}px`, boxSizing: 'border-box' }}
    >
      <div style={{ width: `${width}px` }} data-testid="composer-frame">
        <ChatComposer
          onSubmit={() => {}}
          onAttach={() => {}}
          placeholder="kod incelemesi için tam senaryo..."
          mcpServers={MOCK_MCP_SERVERS}
          modelOptions={{
            'gemini-4-neon-xhigh': { name: 'Gemini 4 Neon (Çok Yüksek)' },
            'claude-opus-5-5': { name: 'Claude Opus 5.5' },
          }}
          selectedModel="gemini-4-neon-xhigh"
          onModelChange={() => {}}
          collaborationModeOptions={{
            default: { name: 'Standart' },
            plan: { name: 'Plan' },
          }}
          selectedCollaborationMode="default"
          onCollaborationModeChange={() => {}}
          permissionModeOptions={{
            auto: { name: 'Otomatik onay' },
            bypass: { name: 'İzinleri atla' },
          }}
          selectedPermissionMode="auto"
          onPermissionModeChange={() => {}}
          contextUsage={{ used: 44_000, size: 200_000 }}
          onCompact={() => {}}
          toolbarAccessory={
            <div style={{ display: 'contents' }}>
              <button
                type="button"
                aria-label="Sağ panel terminalini aç/kapat"
                style={{
                  width: 24,
                  height: 24,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Terminal width={14} height={14} />
              </button>
              <Button type="button" variant="ghost" size="xs" icon aria-label="Ek klasör bağla">
                <FolderPlus width={14} height={14} />
              </Button>
              <Button type="button" variant="ghost" size="xs" icon aria-label="Zamanlayıcı">
                <Repeat width={14} height={14} />
              </Button>
              <Button type="button" variant="ghost" size="xs" icon aria-label="İstem zulası">
                <Bookmark width={14} height={14} />
              </Button>
              <Button type="button" variant="ghost" size="xs" aria-label="Bağlam dökümü">
                <Minimize2 width={14} height={14} />
                <span data-composer-compact-label="true" style={{ fontSize: 10.5 }}>
                  %22
                </span>
              </Button>
              <button
                type="button"
                aria-label="Mesaj kutusunu daralt"
                style={{
                  width: 24,
                  height: 24,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <ChevronDown width={14} height={14} />
              </button>
            </div>
          }
          statusAccessory={
            <button
              type="button"
              aria-label="Sağlayıcı kullanım limiti"
              style={{
                width: 24,
                height: 24,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <span
                style={{
                  width: 14,
                  height: 14,
                  borderRadius: '9999px',
                  border: '2px solid #3b82f6',
                }}
              />
            </button>
          }
        />
      </div>
    </div>
  );
}

describe('ChatComposer footer responsive layout', () => {
  it('stays single-row on wide desktop chat (672px) with zero overlap', async () => {
    const screen = await render(<ComposerHarness width={672} />);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

    const frame = screen.container.querySelector<HTMLElement>('[data-testid="composer-frame"]')!;
    const metaLeft = screen.container.querySelector<HTMLElement>('[data-composer-meta-left="true"]')!;
    const selectors = screen.container.querySelector<HTMLElement>(
      '[data-composer-meta-selectors="true"]'
    )!;
    const metaRight = screen.container.querySelector<HTMLElement>(
      '[data-composer-meta-right="true"]'
    )!;

    const frameRect = frame.getBoundingClientRect();
    const leftRect = metaLeft.getBoundingClientRect();
    const selectorsRect = selectors.getBoundingClientRect();
    const rightRect = metaRight.getBoundingClientRect();

    // Tek satır: tüm blokların dikey merkezi hizalı.
    expect(Math.abs(leftRect.top - selectorsRect.top)).toBeLessThan(6);
    expect(Math.abs(selectorsRect.top - rightRect.top)).toBeLessThan(6);
    expect(rectsOverlap(leftRect, selectorsRect)).toBe(false);
    expect(rectsOverlap(selectorsRect, rightRect)).toBe(false);
    expect(rightRect.right).toBeLessThanOrEqual(frameRect.right + 1);

    await screen.unmount();
  });

  for (const width of [560, 420, 375, 315, 298]) {
    it(`stays strictly two rows at Board width ${width}px without squishing labels`, async () => {
      const screen = await render(<ComposerHarness width={width} />);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

      const frame = screen.container.querySelector<HTMLElement>('[data-testid="composer-frame"]')!;
      const metaBar = screen.container.querySelector<HTMLElement>(
        '[data-composer-meta-bar="true"]'
      )!;
      const metaLeft = screen.container.querySelector<HTMLElement>(
        '[data-composer-meta-left="true"]'
      )!;
      const selectors = screen.container.querySelector<HTMLElement>(
        '[data-composer-meta-selectors="true"]'
      )!;
      const metaRight = screen.container.querySelector<HTMLElement>(
        '[data-composer-meta-right="true"]'
      )!;
      const modelTrigger = screen.container.querySelector<HTMLElement>(
        '[data-slot="combobox-trigger"]'
      )!;
      const collabTrigger = screen.container.querySelector<HTMLElement>(
        '[aria-label="Çalışma kipi"]'
      )!;
      const permTrigger = screen.container.querySelector<HTMLElement>('[aria-label="İzin kipi"]')!;
      const mcpTrigger = screen.container.querySelector<HTMLElement>(
        '[aria-label="16 MCP sunucusu"]'
      )!;

      const frameRect = frame.getBoundingClientRect();
      const metaBarRect = metaBar.getBoundingClientRect();
      const leftRect = metaLeft.getBoundingClientRect();
      const selectorsRect = selectors.getBoundingClientRect();
      const rightRect = metaRight.getBoundingClientRect();
      const modelRect = modelTrigger.getBoundingClientRect();
      const collabRect = collabTrigger.getBoundingClientRect();
      const permRect = permTrigger.getBoundingClientRect();
      const mcpRect = mcpTrigger.getBoundingClientRect();

      // Üst satır: model + çalışma kipi + izin aynı tek satırda (asla 3. sıraya inmez).
      expect(Math.abs(modelRect.top - collabRect.top)).toBeLessThan(6);
      expect(Math.abs(modelRect.top - permRect.top)).toBeLessThan(6);
      // Alt satır: sol araçlar + sağ halkalar tek satırda.
      expect(leftRect.top).toBeGreaterThanOrEqual(selectorsRect.bottom - 1);
      expect(rightRect.top).toBeGreaterThanOrEqual(selectorsRect.bottom - 1);
      expect(Math.abs(leftRect.top - rightRect.top)).toBeLessThan(6);
      // Toplam yükseklik en fazla 2 satır yüksekliğinde kalır.
      expect(metaBarRect.height).toBeLessThanOrEqual(66);

      // Hiçbir öğe taşmaz veya üst üste binmez.
      expect(rectsOverlap(modelRect, collabRect)).toBe(false);
      expect(rectsOverlap(collabRect, permRect)).toBe(false);
      expect(rectsOverlap(leftRect, rightRect)).toBe(false);
      expect(permRect.right).toBeLessThanOrEqual(frameRect.right + 1);
      expect(rightRect.right).toBeLessThanOrEqual(frameRect.right + 1);

      // Model, Standart ve izin etiketi tek harfe ezilmez.
      expect(modelRect.width).toBeGreaterThanOrEqual(110);
      expect(collabRect.width).toBeGreaterThanOrEqual(46);
      expect(permRect.width).toBeGreaterThanOrEqual(65);
      // MCP tetikleyicisi dar pano kartında görünür kalır.
      expect(mcpRect.width).toBeGreaterThan(24);

      await screen.unmount();
    });
  }

  it('still stays strictly two rows at ultra-narrow width (260px) with zero overlap', async () => {
    const screen = await render(<ComposerHarness width={260} />);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

    const frame = screen.container.querySelector<HTMLElement>('[data-testid="composer-frame"]')!;
    const metaBar = screen.container.querySelector<HTMLElement>('[data-composer-meta-bar="true"]')!;
    const metaLeft = screen.container.querySelector<HTMLElement>('[data-composer-meta-left="true"]')!;
    const selectors = screen.container.querySelector<HTMLElement>(
      '[data-composer-meta-selectors="true"]'
    )!;
    const metaRight = screen.container.querySelector<HTMLElement>(
      '[data-composer-meta-right="true"]'
    )!;
    const modelTrigger = screen.container.querySelector<HTMLElement>(
      '[data-slot="combobox-trigger"]'
    )!;
    const collabTrigger = screen.container.querySelector<HTMLElement>(
      '[aria-label="Çalışma kipi"]'
    )!;
    const permTrigger = screen.container.querySelector<HTMLElement>('[aria-label="İzin kipi"]')!;
    const compactPercent = screen.container.querySelector<HTMLElement>(
      '[data-composer-compact-label="true"]'
    )!;

    const frameRect = frame.getBoundingClientRect();
    const metaBarRect = metaBar.getBoundingClientRect();
    const leftRect = metaLeft.getBoundingClientRect();
    const selectorsRect = selectors.getBoundingClientRect();
    const rightRect = metaRight.getBoundingClientRect();
    const modelRect = modelTrigger.getBoundingClientRect();
    const collabRect = collabTrigger.getBoundingClientRect();
    const permRect = permTrigger.getBoundingClientRect();

    // Ultra dar kartta bile 3. sıraya gitmez: üstte seçiciler, altta araçlar + halkalar.
    expect(Math.abs(modelRect.top - collabRect.top)).toBeLessThan(6);
    expect(Math.abs(modelRect.top - permRect.top)).toBeLessThan(6);
    expect(leftRect.top).toBeGreaterThanOrEqual(selectorsRect.bottom - 1);
    expect(Math.abs(leftRect.top - rightRect.top)).toBeLessThan(6);
    expect(metaBarRect.height).toBeLessThanOrEqual(66);

    expect(rectsOverlap(modelRect, collabRect)).toBe(false);
    expect(rectsOverlap(collabRect, permRect)).toBe(false);
    expect(rectsOverlap(leftRect, rightRect)).toBe(false);
    expect(modelRect.right).toBeLessThanOrEqual(frameRect.right + 1);
    expect(permRect.right).toBeLessThanOrEqual(frameRect.right + 1);
    expect(rightRect.right).toBeLessThanOrEqual(frameRect.right + 1);
    expect(modelRect.width).toBeGreaterThanOrEqual(95);
    expect(collabRect.width).toBeGreaterThanOrEqual(44);
    expect(permRect.width).toBeGreaterThanOrEqual(52);
    // Ultra dar kartta %22 ikincil etiketi gizlenip alandan tasarruf sağlar.
    expect(getComputedStyle(compactPercent).display).toBe('none');

    await screen.unmount();
  });
});
