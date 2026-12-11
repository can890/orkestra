import './test-home';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildRemoteListCommand,
  COLAB_PROJECTS_DIR,
  normalizeProjectRelativePath,
  parseRemoteFileList,
  resetProjectSyncState,
  resolveColabProjectDir,
  syncProjectToColab,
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

describe('syncProjectToColab concurrency and workspace isolation', () => {
  afterEach(() => {
    resetProjectSyncState();
  });

  it('coalesces parallel sync requests on the same workspace and skips redundant SSH when files are unchanged', async () => {
    let clock = 1_700_000_000_000;
    let releaseFirstUpload!: () => void;
    const firstUploadGate = new Promise<void>((resolve) => {
      releaseFirstUpload = resolve;
    });

    const files = [{ rel: 'src/app.ts', sig: '100:1700', size: 100 }];
    let remoteToken = '';
    const sshCalls: string[] = [];
    const listCalls = vi.fn(async () => files);
    const uploadCalls = vi.fn(async () => {
      await firstUploadGate;
      return { code: 0, stderr: '' };
    });
    const runSsh = vi.fn(
      async (_bin: string, _session: string, args: string[], opts?: { input?: string }) => {
        sshCalls.push(args.join(' '));
        if (args[0] === 'bash' && opts?.input) {
          const match = /printf '%s' '([^']+)' > \.sovra-sync-token/.exec(opts.input);
          if (match?.[1]) remoteToken = match[1];
          return { stdout: '', stderr: '', code: 0 };
        }
        return { stdout: remoteToken, stderr: '', code: 0 };
      }
    );

    const deps = {
      now: () => clock,
      runSsh,
      uploadFiles: uploadCalls,
      resolveTarget: () => ({ colabBin: 'colab', session: 'sovra-is' }),
      resolveSource: async (dir: string) => ({
        key: dir,
        dir,
        remoteDir: '/content/projects/demo-12345678',
        list: listCalls,
        openTar: async () => {
          throw new Error('not used');
        },
      }),
    };

    // 4 eşzamanlı çağrı: 1. çağrı yüklemeyi yapar; 2, 3 ve 4 tek ortak doğrulamada birleşir.
    const p1 = syncProjectToColab({ localDir: '/repo/demo', deps });
    await new Promise((r) => setTimeout(r, 10));
    const p2 = syncProjectToColab({ localDir: '/repo/demo', deps });
    const p3 = syncProjectToColab({ localDir: '/repo/demo', deps });
    const p4 = syncProjectToColab({ localDir: '/repo/demo', deps });
    releaseFirstUpload();

    const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);
    expect(r1.fullSync).toBe(true);
    expect(r1.uploadedFiles).toBe(1);
    expect([r2.uploadedFiles, r3.uploadedFiles, r4.uploadedFiles]).toEqual([0, 0, 0]);
    // 4 ayrı sıralı eşitleme yerine toplamda yalnız 2 yerel tarama (1 ilk + 1 birleşik takipçi).
    expect(listCalls).toHaveBeenCalledTimes(2);
    expect(uploadCalls).toHaveBeenCalledTimes(1);
    // Takipçi çağrısı taze belirteç penceresinde değişim görmediği için ek SSH yapmadı.
    expect(runSsh).toHaveBeenCalledTimes(2);

    // Aynı taze pencerede (3 sn içinde) dosya değişirse değişikliği hemen yakalar ve gönderir.
    clock += 500;
    files[0] = { rel: 'src/app.ts', sig: '120:1705', size: 120 };
    const r5 = await syncProjectToColab({ localDir: '/repo/demo', deps });
    expect(r5.fullSync).toBe(false);
    expect(r5.uploadedFiles).toBe(1);
    expect(uploadCalls).toHaveBeenCalledTimes(2);
  });

  it('syncs the same project to different Colab workspaces concurrently without blocking or clobbering tokens', async () => {
    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });
    const gateB = new Promise<void>((r) => {
      releaseB = r;
    });
    const startedSessions: string[] = [];
    const tokensBySession = new Map<string, string>();

    const deps = {
      runSsh: vi.fn(
        async (_bin: string, session: string, args: string[], opts?: { input?: string }) => {
          if (args[0] === 'bash' && opts?.input) {
            const match = /printf '%s' '([^']+)' > \.sovra-sync-token/.exec(opts.input);
            if (match?.[1]) tokensBySession.set(session, match[1]);
            return { stdout: '', stderr: '', code: 0 };
          }
          return { stdout: tokensBySession.get(session) ?? '', stderr: '', code: 0 };
        }
      ),
      uploadFiles: vi.fn(async (_bin: string, session: string) => {
        startedSessions.push(session);
        if (session === 'sovra-is') await gateA;
        else await gateB;
        return { code: 0, stderr: '' };
      }),
      resolveTarget: (session?: string) => ({ colabBin: 'colab', session: session ?? 'sovra-is' }),
      resolveSource: async (dir: string) => ({
        key: dir,
        dir,
        remoteDir: '/content/projects/demo-12345678',
        list: async () => [{ rel: 'index.ts', sig: '10:1', size: 10 }],
        openTar: async () => {
          throw new Error('not used');
        },
      }),
    };

    const pA = syncProjectToColab({ localDir: '/repo/demo', session: 'sovra-is', deps });
    const pB = syncProjectToColab({ localDir: '/repo/demo', session: 'sovra-is-2', deps });

    // İki farklı makine eşzamanlı olarak yüklemeye başlamalı (biri diğerini beklememeli).
    await new Promise((r) => setTimeout(r, 15));
    expect(startedSessions.sort()).toEqual(['sovra-is', 'sovra-is-2']);

    releaseA();
    releaseB();
    const [rA, rB] = await Promise.all([pA, pB]);
    expect(rA.fullSync).toBe(true);
    expect(rB.fullSync).toBe(true);
    expect(tokensBySession.get('sovra-is')).not.toBe(tokensBySession.get('sovra-is-2'));

    // Sonraki eşitlemelerde iki makinenin belirteçleri birbirini bozmaz (artımlı kalır).
    const rA2 = await syncProjectToColab({ localDir: '/repo/demo', session: 'sovra-is', deps });
    const rB2 = await syncProjectToColab({ localDir: '/repo/demo', session: 'sovra-is-2', deps });
    expect(rA2.fullSync).toBe(false);
    expect(rB2.fullSync).toBe(false);
  });
});
