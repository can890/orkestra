import { describe, expect, it } from 'vitest';
import { isInlineableTextResource } from './html-inline-policy';

describe('isInlineableTextResource', () => {
  it('follows real stylesheet and script references', () => {
    expect(isInlineableTextResource('/ws/site/style.css', 'stylesheet')).toBe(true);
    expect(isInlineableTextResource('/ws/site/assets/App.CSS', 'stylesheet')).toBe(true);
    expect(isInlineableTextResource('/ws/site/app.js', 'script')).toBe(true);
    expect(isInlineableTextResource('/ws/site/lib/mod.mjs', 'script')).toBe(true);
    expect(isInlineableTextResource('C:\\ws\\site\\app.js', 'script')).toBe(true);
  });

  it('never inlines secrets or arbitrary files as a stylesheet or script', () => {
    for (const path of [
      '/ws/.env',
      '/ws/.env.local',
      '/ws/config/secrets.json',
      '/ws/id_rsa',
      '/ws/.ssh/config.css',
      '/ws/.git/hooks/x.js',
      '/ws/notes.txt',
      '/ws/data.csv',
      '/ws/app.js.map',
      '/ws/',
      '',
    ]) {
      expect(isInlineableTextResource(path, 'stylesheet'), path).toBe(false);
      expect(isInlineableTextResource(path, 'script'), path).toBe(false);
    }
    // Tür karışmaz: betik olarak stil, stil olarak betik gömülmez.
    expect(isInlineableTextResource('/ws/app.js', 'stylesheet')).toBe(false);
    expect(isInlineableTextResource('/ws/style.css', 'script')).toBe(false);
  });
});
