import { describe, expect, it } from 'vitest';
import { buildCloneArgs, isValidGitRef, normalizeGitSourceUrl } from './git-clone';

describe('buildCloneArgs', () => {
  it('URL ve hedefi "--" sonrasına koyar ve https dışı protokolleri kapatır', () => {
    const args = buildCloneArgs('https://github.com/a/b.git', '/tmp/hedef');
    const dash = args.indexOf('--');
    expect(args.slice(dash)).toEqual(['--', 'https://github.com/a/b.git', '/tmp/hedef']);
    expect(args).toContain('protocol.allow=never');
    expect(args).toContain('protocol.https.allow=always');
    expect(args).toContain('--no-recurse-submodules');
    expect(args).toContain('--template=');
    expect(args).toContain('--depth');
  });

  it('ref verildiğinde "--branch <ref>" ekler ve "--" öncesinde tutar', () => {
    const args = buildCloneArgs('https://github.com/google/skills.git', '/tmp/hedef', {
      ref: 'release/v1.2.3',
    });
    const branchIdx = args.indexOf('--branch');
    const dashIdx = args.indexOf('--');
    expect(branchIdx).toBeGreaterThan(-1);
    expect(args[branchIdx + 1]).toBe('release/v1.2.3');
    expect(branchIdx).toBeLessThan(dashIdx);
  });

  it('geçersiz veya tehlikeli ref değerlerinde hata fırlatır', () => {
    for (const badRef of ['-evil', '--upload-pack=x', '../main', 'a b', 'main;rm', '']) {
      expect(() =>
        buildCloneArgs('https://github.com/google/skills.git', '/tmp/hedef', { ref: badRef })
      ).toThrow();
    }
  });
});

describe('isValidGitRef', () => {
  it('geçerli branch, tag ve commit SHA değerlerini kabul eder', () => {
    expect(isValidGitRef('main')).toBe(true);
    expect(isValidGitRef('v1.2.3')).toBe(true);
    expect(isValidGitRef('release/2026.12')).toBe(true);
    expect(isValidGitRef('0123456789abcdef0123456789abcdef01234567')).toBe(true);
  });

  it('argüman enjeksiyonu veya yol geçişi içeren ref değerlerini reddeder', () => {
    expect(isValidGitRef('-flag')).toBe(false);
    expect(isValidGitRef('a..b')).toBe(false);
    expect(isValidGitRef('/abs')).toBe(false);
    expect(isValidGitRef('a//b')).toBe(false);
    expect(isValidGitRef('ref with space')).toBe(false);
  });
});

describe('normalizeGitSourceUrl', () => {
  it('owner/repo biçimini GitHub https URL adresine çevirir', () => {
    expect(normalizeGitSourceUrl('google/skills')).toEqual({
      success: true,
      data: 'https://github.com/google/skills.git',
    });
  });

  it('https URL adresini doğrular ve ssh/file protokollerini reddeder', () => {
    expect(normalizeGitSourceUrl('https://github.com/google/skills.git')).toEqual({
      success: true,
      data: 'https://github.com/google/skills.git',
    });
    expect(normalizeGitSourceUrl('ssh://git@github.com/google/skills.git').success).toBe(false);
    expect(normalizeGitSourceUrl('file:///etc/passwd').success).toBe(false);
    expect(normalizeGitSourceUrl('git://github.com/google/skills.git').success).toBe(false);
    expect(normalizeGitSourceUrl('http://github.com/google/skills.git').success).toBe(false);
  });
});
