import { describe, expect, it } from 'vitest';
import { isTrustedWireSender, type WireSenderFacts } from './wire-sender-policy';

const trusted: WireSenderFacts = {
  senderId: 1,
  mainWindowId: 1,
  isMainFrame: true,
  frameUrl: 'app://orkestra/index.html#/tasks',
  rendererUrl: 'app://orkestra/index.html',
};

describe('isTrustedWireSender', () => {
  it('accepts the main window renderer (packaged and dev server)', () => {
    expect(isTrustedWireSender(trusted)).toBe(true);
    expect(
      isTrustedWireSender({
        ...trusted,
        frameUrl: 'http://localhost:5173/',
        rendererUrl: 'http://localhost:5173/index.html',
      })
    ).toBe(true);
  });

  it('accepts the Hey Sovra floating overlay window renderer on the same internal origin', () => {
    expect(
      isTrustedWireSender({
        ...trusted,
        senderId: 42,
        overlayWindowId: 42,
        frameUrl: 'app://orkestra/index.html?surface=hey-sovra-overlay',
      })
    ).toBe(true);
    expect(
      isTrustedWireSender({
        ...trusted,
        senderId: 42,
        mainWindowId: null,
        overlayWindowId: 42,
        frameUrl: 'http://localhost:5173/?surface=hey-sovra-overlay',
        rendererUrl: 'http://localhost:5173/index.html',
      })
    ).toBe(true);
    expect(
      isTrustedWireSender({
        ...trusted,
        senderId: 42,
        overlayWindowId: 42,
        isMainFrame: false,
        frameUrl: 'app://orkestra/index.html?surface=hey-sovra-overlay',
      })
    ).toBe(false);
    expect(
      isTrustedWireSender({
        ...trusted,
        senderId: 42,
        overlayWindowId: 42,
        frameUrl: 'https://evil.example/index.html?surface=hey-sovra-overlay',
      })
    ).toBe(false);
  });

  it('refuses every other sender', () => {
    // Başka bir pencere / misafir içerik
    expect(isTrustedWireSender({ ...trusted, senderId: 7 })).toBe(false);
    // Ana pencere yok
    expect(isTrustedWireSender({ ...trusted, mainWindowId: null })).toBe(false);
    // Ana penceredeki bir iframe
    expect(isTrustedWireSender({ ...trusted, isMainFrame: false })).toBe(false);
    // Ana pencere başka bir kökene gitmiş
    for (const frameUrl of [
      'https://evil.example/index.html',
      'about:blank',
      'file:///tmp/x.html',
      'app://other/index.html',
      '',
    ]) {
      expect(isTrustedWireSender({ ...trusted, frameUrl }), frameUrl).toBe(false);
    }
  });
});
