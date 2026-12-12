import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { browserRightPanelStore } from '@core/features/browser/api/browser/browser-right-panel-store';
import { BrowserRightPanelShell } from './browser-right-panel-shell';

vi.mock('@core/primitives/view-scopes/react', () => ({
  useViewScopeInstance: () => undefined,
}));
vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  usePreviewServers: () => ({ urls: [] }),
}));
vi.mock('./browser-right-panel-tabs', () => ({ BrowserRightPanelTabs: () => null }));

it('previews the constrained panel width and persists only the final movement', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = true;
  const startWidth = browserRightPanelStore.panelWidth;
  vi.spyOn(browserRightPanelStore, 'isOpen').mockReturnValue(true);
  const save = vi.spyOn(browserRightPanelStore, 'setPanelWidth');
  try {
    await act(async () => {
      root.render(<BrowserRightPanelShell projectId="p" taskId="t" workspaceId="w" />);
    });
    const panel = container.querySelector<HTMLElement>('[data-browser-right-panel]')!;
    const handle = panel.querySelector('[role="separator"]')!;
    const send = (type: string, clientX: number) =>
      handle.dispatchEvent(new PointerEvent(type, { pointerId: 1, bubbles: true, clientX }));
    act(() => {
      send('pointerdown', 400);
    });
    await act(async () => {
      send('pointermove', 100);
      send('pointermove', 1600);
      await new Promise<void>((done) => requestAnimationFrame(() => done()));
    });
    expect(panel.style.width).toBe('320px');
    expect(save).not.toHaveBeenCalled();
    act(() => {
      send('pointermove', startWidth - 150);
      send('pointerup', startWidth - 150);
    });
    expect(save).toHaveBeenCalledExactlyOnceWith(550);
    expect(panel.style.width).toBe('550px');
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    browserRightPanelStore.setPanelWidth(startWidth);
    env.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
