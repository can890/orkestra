import './test-home';
import { describe, expect, it } from 'vitest';
import {
  COLAB_PROJECTS_DIR,
  normalizeProjectRelativePath,
  resolveColabProjectDir,
} from './project-sync';

describe('Colab project sync helpers', () => {
  it('maps a local project folder to a stable, safe folder on Colab', () => {
    const a = resolveColabProjectDir('/Users/selim/My Project (v2)');
    expect(a.startsWith(`${COLAB_PROJECTS_DIR}/My_Project__v2_-`)).toBe(true);
    expect(resolveColabProjectDir('/Users/selim/My Project (v2)/')).toBe(a);
    expect(resolveColabProjectDir('/Users/selim/other/My Project (v2)')).not.toBe(a);
  });

  it('only allows download paths inside the project', () => {
    expect(normalizeProjectRelativePath('dist/report.html')).toBe('dist/report.html');
    expect(normalizeProjectRelativePath('./out')).toBe('out');
    expect(() => normalizeProjectRelativePath('../secret')).toThrow();
    expect(() => normalizeProjectRelativePath('a/../../b')).toThrow();
    expect(() => normalizeProjectRelativePath('/etc/passwd')).toThrow();
    expect(() => normalizeProjectRelativePath('  ')).toThrow();
  });
});
