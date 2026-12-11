import './test-home';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildRemoteListCommand,
  COLAB_PROJECTS_DIR,
  normalizeProjectRelativePath,
  parseRemoteFileList,
  resolveColabProjectDir,
} from './project-sync';

describe('Colab project sync helpers', () => {
  it('maps a local project folder to a stable, safe folder on Colab', () => {
    const a = resolveColabProjectDir('/Users/selim/My Project (v2)');
    expect(a.startsWith(`${COLAB_PROJECTS_DIR}/My_Project__v2_-`)).toBe(true);
    expect(resolveColabProjectDir('/Users/selim/My Project (v2)/')).toBe(a);
    expect(resolveColabProjectDir('/Users/selim/other/My Project (v2)')).not.toBe(a);
  });

  it('keeps projects of other machines apart from same-path Mac projects', () => {
    const mac = resolveColabProjectDir('/home/selim/projects/app');
    const huawei = resolveColabProjectDir('/home/selim/projects/app', 'ssh:huawei');
    expect(huawei).not.toBe(mac);
    expect(huawei.startsWith(`${COLAB_PROJECTS_DIR}/app-`)).toBe(true);
    expect(resolveColabProjectDir('/home/selim/projects/app/', 'ssh:huawei')).toBe(huawei);
    expect(resolveColabProjectDir('/home/selim/projects/app', 'ssh:other')).not.toBe(huawei);
  });

  it('only allows download paths inside the project', () => {
    expect(normalizeProjectRelativePath('dist/report.html')).toBe('dist/report.html');
    expect(normalizeProjectRelativePath('./out')).toBe('out');
    expect(() => normalizeProjectRelativePath('../secret')).toThrow();
    expect(() => normalizeProjectRelativePath('a/../../b')).toThrow();
    expect(() => normalizeProjectRelativePath('/etc/passwd')).toThrow();
    expect(() => normalizeProjectRelativePath('  ')).toThrow();
  });

  it('parses the remote listing and ignores malformed or duplicate records', () => {
    const out = parseRemoteFileList(
      [
        '12:1700\tsrc/a.ts',
        '0:1701\tempty file.txt',
        'garbage',
        '12:1700\tsrc/a.ts',
        'x:1\tbad',
        '',
      ].join('\0')
    );
    expect(out).toEqual([
      { rel: 'src/a.ts', sig: '12:1700', size: 12 },
      { rel: 'empty file.txt', sig: '0:1701', size: 0 },
    ]);
  });

  it.skipIf(process.platform === 'win32')(
    'lists files on a remote machine the same way: git-visible files, or everything but dependency folders',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'sovra-remote-list-'));
      try {
        const run = (dir: string) => {
          const res = spawnSync('bash', ['-c', buildRemoteListCommand(dir)], { encoding: 'utf8' });
          expect(res.status, res.stderr).toBe(0);
          return parseRemoteFileList(res.stdout)
            .map((f) => f.rel)
            .sort();
        };

        // Git deposu olmayan klasör: bağımlılık klasörleri dışarıda kalır.
        const plain = join(root, 'plain dir');
        mkdirSync(join(plain, 'node_modules', 'x'), { recursive: true });
        mkdirSync(join(plain, 'src'), { recursive: true });
        writeFileSync(join(plain, 'src', 'a b.ts'), 'a');
        writeFileSync(join(plain, 'node_modules', 'x', 'i.js'), 'x');
        writeFileSync(join(plain, 'README.md'), 'r');
        // Mac tarafındaki gibi git'siz klasörde yalnızca düz dosyalar gönderilir.
        symlinkSync('README.md', join(plain, 'link.md'));
        expect(run(plain)).toEqual(['README.md', 'src/a b.ts']);

        // Git deposu: yok sayılan dosyalar gönderilmez; izlenmeyenler ve bağlantılar gönderilir.
        const repo = join(root, 'repo');
        mkdirSync(join(repo, 'dist'), { recursive: true });
        expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
        writeFileSync(join(repo, '.gitignore'), 'dist/\n');
        writeFileSync(join(repo, 'dist', 'out.js'), 'o');
        writeFileSync(join(repo, 'main.ts'), 'm');
        symlinkSync('main.ts', join(repo, 'alias.ts'));
        expect(run(repo)).toEqual(['.gitignore', 'alias.ts', 'main.ts']);

        const missing = spawnSync('bash', ['-c', buildRemoteListCommand(join(root, 'nope'))]);
        expect(missing.status).toBe(3);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );
});
