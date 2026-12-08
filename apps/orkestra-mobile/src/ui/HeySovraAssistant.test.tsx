import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MOBILE_DOCK_POSITION,
  HEY_SOVRA_MOBILE_DOCK_STORAGE_KEY,
  HEY_SOVRA_MOBILE_ORB_SIZE,
  HEY_SOVRA_MOBILE_REVEAL_GAP,
  HeySovraOrb,
  loadMobileDockPosition,
  resolveMobileOrbCoords,
  saveMobileDockPosition,
  snapMobileOrbToNearestEdge,
} from './HeySovraAssistant';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('HeySovraOrb mobile edge dock and logo', () => {
  it('renders the real Sovra logo in peek state by default and keeps it visible with active ring', () => {
    const idleHtml = renderToStaticMarkup(
      <HeySovraOrb
        inChat={false}
        listening={false}
        thinking={false}
        speaking={false}
        wakeArmed
        offline={false}
        onOpen={() => undefined}
      />
    );
    expect(idleHtml).toContain('data-dock-edge="right"');
    expect(idleHtml).toContain('data-peek-state="peek"');
    expect(idleHtml).toContain('class="hey-sovra-orb-logo"');
    expect(idleHtml).toContain('<img ');
    expect(idleHtml).not.toContain('hey-sovra-orb-ring');
    expect(idleHtml).toContain('hey-sovra-orb-dot');

    const activeHtml = renderToStaticMarkup(
      <HeySovraOrb
        inChat={false}
        listening
        thinking={false}
        speaking={false}
        wakeArmed
        offline={false}
        onOpen={() => undefined}
      />
    );
    expect(activeHtml).toContain('data-peek-state="expanded"');
    expect(activeHtml).toContain('hey-sovra-orb-ring');
    expect(activeHtml).toContain('class="hey-sovra-orb-logo"');
  });

  it('tucks ~42% into the docked edge when idle and springs fully inside when revealed', () => {
    const viewport = { width: 390, height: 844 };

    const rightPeek = resolveMobileOrbCoords({
      position: { edge: 'right', ratioY: 0.72 },
      viewport,
      inChat: false,
      revealed: false,
    });
    expect(rightPeek.x).toBe(390 - HEY_SOVRA_MOBILE_ORB_SIZE + 20);

    const rightExpanded = resolveMobileOrbCoords({
      position: { edge: 'right', ratioY: 0.72 },
      viewport,
      inChat: false,
      revealed: true,
    });
    expect(rightExpanded.x).toBe(390 - HEY_SOVRA_MOBILE_ORB_SIZE - HEY_SOVRA_MOBILE_REVEAL_GAP);

    const leftPeek = resolveMobileOrbCoords({
      position: { edge: 'left', ratioY: 0.5 },
      viewport,
      inChat: false,
      revealed: false,
    });
    expect(leftPeek.x).toBe(-20);

    const leftExpanded = resolveMobileOrbCoords({
      position: { edge: 'left', ratioY: 0.5 },
      viewport,
      inChat: false,
      revealed: true,
    });
    expect(leftExpanded.x).toBe(HEY_SOVRA_MOBILE_REVEAL_GAP);

    // Aktif sohbette en alt konum klavye ve gönder alanının üstünde güvenli kalır.
    const inChatBottom = resolveMobileOrbCoords({
      position: { edge: 'right', ratioY: 0.99 },
      viewport,
      inChat: true,
      revealed: false,
    });
    expect(inChatBottom.y).toBeLessThanOrEqual(844 - 132 - HEY_SOVRA_MOBILE_ORB_SIZE);
  });

  it('snaps to the nearest horizontal edge when released after drag', () => {
    const viewport = { width: 400, height: 800 };

    const leftSnap = snapMobileOrbToNearestEdge({
      centerX: 110,
      centerY: 320,
      viewport,
      inChat: false,
    });
    expect(leftSnap.edge).toBe('left');
    expect(leftSnap.ratioY).toBeCloseTo(0.4, 2);

    const rightSnap = snapMobileOrbToNearestEdge({
      centerX: 290,
      centerY: 600,
      viewport,
      inChat: false,
    });
    expect(rightSnap.edge).toBe('right');
    expect(rightSnap.ratioY).toBeCloseTo(0.75, 2);
  });

  it('persists dock position safely in localStorage under hey-sovra-mobile-dock-v2', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
      },
    });

    expect(loadMobileDockPosition()).toEqual(DEFAULT_MOBILE_DOCK_POSITION);

    saveMobileDockPosition({ edge: 'left', ratioY: 0.35 });
    expect(store.has(HEY_SOVRA_MOBILE_DOCK_STORAGE_KEY)).toBe(true);
    expect(loadMobileDockPosition()).toEqual({ edge: 'left', ratioY: 0.35 });

    // Bozuk JSON güvenli biçimde varsayılana düşer.
    store.set(HEY_SOVRA_MOBILE_DOCK_STORAGE_KEY, '{bad-json');
    expect(loadMobileDockPosition()).toEqual(DEFAULT_MOBILE_DOCK_POSITION);
  });
});
