import '@orkestra/ui/style.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import type { OrchestraWorkerAgent } from '@core/features/orchestra/api/orchestra';
import { AgentTeamIcon, AgentTeamPickerPanel } from './agent-team-picker-panel';

function renderWithQuery(ui: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const MOCK_CANDIDATES: OrchestraWorkerAgent[] = [
  {
    providerId: 'claude',
    name: 'Claude',
    models: [
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
    ],
  },
  {
    providerId: 'codex',
    name: 'Codex',
    models: [{ id: 'gpt-6-2-sol', name: 'GPT-6.2 Sol' }],
  },
  {
    providerId: 'antigravity',
    name: 'Antigravity',
    models: [
      { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (Yüksek)' },
      { id: 'gemini-4-carbon-xhigh', name: 'Gemini 4 Carbon (Çok Yüksek)' },
      { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Düşük)' },
      { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Orta)' },
      { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (Yüksek)' },
      { id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (Çok Yüksek)' },
      { id: 'gemini-4-argon-medium', name: 'Gemini 4 Argon (Orta)' },
      { id: 'gemini-4-argon-high', name: 'Gemini 4 Argon (Yüksek)' },
    ],
  },
];

describe('AgentTeamPickerPanel (sadeleştirilmiş tasarım)', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('renkli şerit, nokta ve ağır mavi vurgular olmadan normal seçici dilinde render edilir', async () => {
    const onActivateTeam = vi.fn(async () => {});
    const onClose = vi.fn();

    const screen = await renderWithQuery(
      <div
        className="dark emdark surface-elevated"
        style={{ width: '38.5rem', height: '23.5rem', display: 'flex', flexDirection: 'column' }}
      >
        <AgentTeamPickerPanel
          candidates={MOCK_CANDIDATES}
          activeBlueprint={null}
          onActivateTeam={onActivateTeam}
          onClose={onClose}
        />
      </div>
    );

    const panel = screen.container.querySelector<HTMLElement>('[data-agent-team-panel="true"]')!;
    expect(panel).toBeTruthy();

    // Üstte gökkuşağı şerit veya renkli tasarruf rozeti olmamalı
    expect(panel.innerHTML).not.toContain('linear-gradient');
    expect(panel.innerHTML).not.toMatch(
      /\b(?:bg|border|ring|text)-(?:blue|emerald|rose|amber|sky)-(?:300|400|500|600)\b/
    );

    // 4 rol + Koruma & Ayarlar sol sütunda görünür olmalı
    const tablist = panel.querySelector<HTMLElement>('[aria-label="Takım rolleri"]')!;
    const guardTab = Array.from(tablist.querySelectorAll<HTMLElement>('[role="tab"]')).find((el) =>
      el.textContent?.includes('Koruma & Ayarlar')
    )!;
    expect(guardTab).toBeTruthy();
    const listRect = tablist.getBoundingClientRect();
    const guardRect = guardTab.getBoundingClientRect();
    expect(guardRect.bottom).toBeLessThanOrEqual(listRect.bottom + 2);
  });

  it('Ajan Takımı ikonu tek renkli (currentColor) çizilir', async () => {
    const screen = await render(<AgentTeamIcon size={16} />);
    const svg = screen.container.querySelector('svg')!;
    expect(svg).toBeTruthy();
    expect(svg.innerHTML).not.toContain('#3b82f6');
    expect(svg.innerHTML).not.toContain('#10b981');
    expect(svg.innerHTML).not.toContain('#ef4444');
  });

  it('rol, model, düşünme seviyesi, koruma ayarları ve Takımı Başlat akışı eksiksiz çalışır', async () => {
    const onActivateTeam = vi.fn(async () => {});
    const onClose = vi.fn();

    const screen = await renderWithQuery(
      <div
        className="dark emdark surface-elevated"
        style={{ width: '38.5rem', height: '23.5rem', display: 'flex', flexDirection: 'column' }}
      >
        <AgentTeamPickerPanel
          candidates={MOCK_CANDIDATES}
          activeBlueprint={null}
          onActivateTeam={onActivateTeam}
          onClose={onClose}
        />
      </div>
    );

    const panel = screen.container.querySelector<HTMLElement>('[data-agent-team-panel="true"]')!;

    // Şablon değiştir
    const karmaBtn = Array.from(panel.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Karma'
    )!;
    karmaBtn.click();

    // Koruma & Ayarlar sekmesine geç ve renkli vurgu olmadığını doğrula
    const guardTab = Array.from(panel.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (btn) => btn.textContent?.includes('Koruma & Ayarlar')
    )!;
    guardTab.click();
    await vi.waitFor(() => {
      expect(panel.textContent).toContain('Koruma duvarı ve kota kalkanı');
    });
    expect(panel.innerHTML).not.toMatch(
      /\b(?:bg|border|ring|text)-(?:blue|emerald|rose|amber|sky)-(?:300|400|500|600)\b/
    );

    // Takımı Başlat onayı çalışmalı
    const activateBtn = panel.querySelector<HTMLButtonElement>(
      '[data-agent-team-activate="true"]'
    )!;
    activateBtn.click();
    await vi.waitFor(() => {
      expect(onActivateTeam).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });
});
