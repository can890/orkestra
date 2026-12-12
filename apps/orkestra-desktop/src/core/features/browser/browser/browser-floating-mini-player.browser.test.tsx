import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browserMiniPlayerStore } from '@core/features/browser/api/browser/browser-mini-player-store';
import { browserWebviewHost } from '@core/features/browser/api/browser/browser-webview-host';
import { BrowserFloatingMiniPlayer } from './browser-floating-mini-player';

vi.mock('@core/features/browser/api/browser/browser-session-store', () => ({
  browserSessionStore: { getSession: () => ({ title: 'Test' }) },
}));
vi.mock('@core/features/browser/api/browser/browser-right-panel-store', () => ({
  browserRightPanelStore: { isOpen: () => false },
}));
vi.mock('@core/primitives/view-scopes/react', () => ({
  useViewScopeInstance: () => ({ id: 'scope' }),
}));

describe('BrowserFloatingMiniPlayer', () => {
  let container: HTMLDivElement;
  let root: Root;
  const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = env.IS_REACT_ACT_ENVIRONMENT;
  const placement = () => browserWebviewHost.placement('session');
  const nextFrame = () => new Promise<void>((done) => requestAnimationFrame(() => done()));

  beforeEach(async () => {
    env.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    container.style.cssText = 'position:fixed;left:0;top:0;width:1000px;height:800px';
    document.body.append(container);
    root = createRoot(container);
    browserMiniPlayerStore.openFloating('project', 'task', 'session');
    browserMiniPlayerStore.resize('project', 'task', 320, 320, { x: 100, y: 100 });
    await act(async () => {
      root.render(
        <BrowserFloatingMiniPlayer
          projectId="project"
          taskId="task"
          containerRef={{ current: container }}
        />
      );
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    browserMiniPlayerStore.clear();
    browserWebviewHost.forget('session');
    container.remove();
    vi.restoreAllMocks();
    env.IS_REACT_ACT_ENVIRONMENT = previous;
  });

  function send(target: Element, type: string, x: number, y: number) {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        pointerId: 4,
        pointerType: 'mouse',
        buttons: type === 'pointerup' ? 0 : 1,
        clientX: x,
        clientY: y,
      })
    );
  }

  it('moves the live webview with its frame and saves once on release', async () => {
    const handle = document.querySelector('[data-browser-mini-player-handle]')!;
    const save = vi.spyOn(browserMiniPlayerStore, 'move');
    act(() => send(handle, 'pointerdown', 400, 110));
    await act(async () => {
      for (let i = 1; i <= 60; i++) send(handle, 'pointermove', 400 + i, 110 + i);
      await nextFrame();
    });
    expect(placement().rect).toEqual({ left: 160, top: 160, width: 320, height: 320 });
    expect(placement().interactive).toBe(false);
    expect(save).not.toHaveBeenCalled();
    await act(async () => {
      send(handle, 'pointermove', 450, 80);
      send(handle, 'pointerup', 450, 80);
      await nextFrame();
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect(placement().rect).toMatchObject({ left: 150, top: 70 });
    expect(placement().interactive).toBe(true);
  });

  it('keeps the last pending corner resize when pointer capture is lost', async () => {
    const corner = document.querySelector('[data-browser-mini-player-resize="se"]')!;
    const save = vi.spyOn(browserMiniPlayerStore, 'resize');
    act(() => send(corner, 'pointerdown', 420, 420));
    await act(async () => {
      send(corner, 'pointermove', 510, 470);
      send(corner, 'lostpointercapture', 510, 470);
      await nextFrame();
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect(placement().rect).toEqual({ left: 100, top: 100, width: 410, height: 370 });
    expect(placement().interactive).toBe(true);
  });
});
