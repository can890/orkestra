import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  extraDirDisplayName,
  formatExtraDirsContext,
  normalizeExtraDirPath,
  parseAddDirSlashCommand,
  parseExtraDirsEnv,
} from './extra-dirs';
import { ConversationExtraDirsStore } from '../node/extra-dirs-store';

describe('extra-dirs helpers', () => {
  it('normalizes absolute and home-relative paths and rejects invalid ones', () => {
    expect(normalizeExtraDirPath(' /Users/selim/proj/// ')).toBe('/Users/selim/proj');
    expect(normalizeExtraDirPath('~/Atlas/', '/Users/selim')).toBe('/Users/selim/Atlas');
    expect(normalizeExtraDirPath('relative/path')).toBeNull();
    expect(normalizeExtraDirPath('   ')).toBeNull();
    expect(normalizeExtraDirPath('/bad\0path')).toBeNull();
  });

  it('parses ORKESTRA_EXTRA_DIRS safely and deduplicates', () => {
    expect(
      parseExtraDirsEnv(JSON.stringify(['/Users/selim/a/', '/Users/selim/a', 'relative', '/tmp/b']))
    ).toEqual(['/Users/selim/a', '/tmp/b']);
    expect(parseExtraDirsEnv('not-json')).toEqual([]);
  });

  it('formats hidden context omitting the primary workspace path', () => {
    const block = formatExtraDirsContext(['/repo/main', '/repo/mobile'], '/repo/main');
    expect(block).toContain('<extra_directories>');
    expect(block).toContain('/repo/mobile');
    expect(block).not.toContain('- /repo/main');
    expect(formatExtraDirsContext(['/repo/main'], '/repo/main')).toBeUndefined();
  });

  it('extracts display name and parses /add-dir slash commands', () => {
    expect(extraDirDisplayName('/Users/selim/Atlas/')).toBe('Atlas');
    expect(parseAddDirSlashCommand('/add-dir')).toEqual({ kind: 'open-picker' });
    expect(parseAddDirSlashCommand('/klasor-ekle')).toEqual({ kind: 'open-picker' });
    expect(parseAddDirSlashCommand('/add-dir "/Users/selim/Atlas"')).toEqual({
      kind: 'add',
      path: '/Users/selim/Atlas',
    });
    expect(parseAddDirSlashCommand('/compact')).toBeNull();
  });
});

describe('ConversationExtraDirsStore', () => {
  it('persists, lists, removes, and cleans up extra dirs on disk', () => {
    const root = mkdtempSync(join(tmpdir(), 'orkestra-extra-dirs-'));
    try {
      const dirA = join(root, 'alpha');
      const dirB = join(root, 'beta');
      mkdirSync(dirA);
      mkdirSync(dirB);

      const store = new ConversationExtraDirsStore({ dataDirectory: root });
      expect(store.add('conv-1', dirA)).toEqual({ dirs: [dirA], added: true });
      expect(store.add('conv-1', dirA)).toEqual({ dirs: [dirA], added: false });
      expect(store.add('conv-1', join(root, 'missing')).added).toBe(false);
      expect(store.add('conv-1', dirB)).toEqual({ dirs: [dirA, dirB], added: true });

      // Reload from disk to verify persistence.
      const reloaded = new ConversationExtraDirsStore({ dataDirectory: root });
      expect(reloaded.list('conv-1')).toEqual([dirA, dirB]);

      expect(reloaded.remove('conv-1', dirA)).toEqual([dirB]);
      reloaded.deleteConversation('conv-1');
      expect(reloaded.list('conv-1')).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
