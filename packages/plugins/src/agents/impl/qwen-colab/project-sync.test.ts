import './test-home';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildRemoteListCommand,
  buildStreamExtractCommand,
  COLAB_PROJECTS_DIR,
  invalidateProjectSyncSession,
  normalizeProjectRelativePath,
  parseRemoteFileList,
  resetProjectSyncState,
  resolveColabProjectDir,
  SYNC_TOKEN_FRESH_MS,
  SYNC_TOKEN_MISMATCH_EXIT_CODE,
  syncProjectToColab,
  type ColabRemoteProjectHost,
  type UploadFilesOptions,
} from './project-sync';
import { notifyColabSshMasterExitForTests } from './ssh';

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

    const files = [
      'src/app.ts',
      '.env',
      'config/.env.local',
      'auth.json',
      'personal/credentials.json',
      'id_ed25519',
    ].map((rel) => ({ rel, sig: '100:1700', size: 100 }));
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

    // Aynı taze pencerede dosya değişirse iyimser tek turda (ek readRemoteToken SSH'sız) gönderir.
    clock += 500;
    files[0] = { rel: 'src/app.ts', sig: '120:1705', size: 120 };
    const r5 = await syncProjectToColab({ localDir: '/repo/demo', deps });
    expect(r5.fullSync).toBe(false);
    expect(r5.uploadedFiles).toBe(1);
    expect(uploadCalls).toHaveBeenCalledTimes(2);
    expect(runSsh).toHaveBeenCalledTimes(2);
    expect(uploadCalls).toHaveBeenLastCalledWith(
      'colab',
      'sovra-is',
      expect.anything(),
      ['src/app.ts'],
      { expectedToken: remoteToken }
    );
  });

  it('uses a 45s token freshness window and falls back to fullSync cleanly when optimistic upload exits 86', async () => {
    expect(SYNC_TOKEN_FRESH_MS).toBe(45_000);
    let clock = 1_700_000_000_000;
    const files = [
      { rel: 'src/a.ts', sig: '10:1', size: 10 },
      { rel: 'src/b.ts', sig: '20:1', size: 20 },
    ];
    let remoteToken = '';
    const uploadCalls = vi.fn(
      async (
        _bin: string,
        _session: string,
        _source: unknown,
        _files: string[],
        opts?: UploadFilesOptions
      ) => {
        if (opts?.expectedToken && opts.expectedToken !== remoteToken) {
          return { code: SYNC_TOKEN_MISMATCH_EXIT_CODE, stderr: '' };
        }
        return { code: 0, stderr: '' };
      }
    );
    const runSsh = vi.fn(
      async (_bin: string, _session: string, args: string[], opts?: { input?: string }) => {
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
        list: async () => [...files],
        openTar: async () => {
          throw new Error('not used');
        },
      }),
    };

    const first = await syncProjectToColab({ localDir: '/repo/demo', deps });
    expect(first.fullSync).toBe(true);
    expect(first.uploadedFiles).toBe(2);
    const firstToken = remoteToken;
    expect(firstToken).toBeTruthy();

    // 30 sn sonra (45 sn pencere içinde) değişiklik yoksa 0 ek SSH.
    clock += 30_000;
    const noDiff = await syncProjectToColab({ localDir: '/repo/demo', deps });
    expect(noDiff.fullSync).toBe(false);
    expect(noDiff.uploadedFiles).toBe(0);
    expect(runSsh).toHaveBeenCalledTimes(2);

    // VM sıfırlandı (uzak belirteç silindi) ve yerelde tek dosya değişti:
    // iyimser yükleme 86 döner, ardından otomatik tam eşitleme tüm dosyaları yükler.
    remoteToken = '';
    clock += 1_000;
    files[0] = { rel: 'src/a.ts', sig: '15:2', size: 15 };
    const recovered = await syncProjectToColab({ localDir: '/repo/demo', deps });
    expect(recovered.fullSync).toBe(true);
    expect(recovered.uploadedFiles).toBe(2);
    expect(uploadCalls).toHaveBeenCalledTimes(3);
    expect(uploadCalls.mock.calls[1]?.[3]).toEqual(['src/a.ts']);
    expect(uploadCalls.mock.calls[1]?.[4]).toEqual({ expectedToken: firstToken });
    expect(uploadCalls.mock.calls[2]?.[3]).toEqual(['src/a.ts', 'src/b.ts']);
    expect(uploadCalls.mock.calls[2]?.[4]).toBeUndefined();
    expect(remoteToken).toBeTruthy();
    expect(remoteToken).not.toBe(firstToken);

    // Tar çıkarma komutunun belirteç kontrolünü ve çıkış kodu 86'yı ürettiğini doğrula.
    const guardedCmd = buildStreamExtractCommand('/content/projects/demo', 'tok123');
    expect(guardedCmd).toContain('.sovra-sync-token');
    expect(guardedCmd).toContain('tok123');
    expect(guardedCmd).toContain('tar --warning=no-unknown-keyword -xzf - -C');
    expect(guardedCmd).toContain(`exit ${SYNC_TOKEN_MISMATCH_EXIT_CODE}`);
    const unguardedCmd = buildStreamExtractCommand('/content/projects/demo');
    expect(unguardedCmd).toContain('mkdir -p');
    expect(unguardedCmd).not.toContain(`exit ${SYNC_TOKEN_MISMATCH_EXIT_CODE}`);
  });

  it('invalidates cached sync state automatically when an SSH master exits or invalidateProjectSyncSession is called', async () => {
    let clock = 1_700_000_000_000;
    const tokensBySession = new Map<string, string>();
    const runSsh = vi.fn(
      async (_bin: string, session: string, args: string[], opts?: { input?: string }) => {
        if (args[0] === 'bash' && opts?.input) {
          const match = /printf '%s' '([^']+)' > \.sovra-sync-token/.exec(opts.input);
          if (match?.[1]) tokensBySession.set(session, match[1]);
          return { stdout: '', stderr: '', code: 0 };
        }
        return { stdout: tokensBySession.get(session) ?? '', stderr: '', code: 0 };
      }
    );
    const deps = {
      now: () => clock,
      runSsh,
      uploadFiles: vi.fn(async () => ({ code: 0, stderr: '' })),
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

    await syncProjectToColab({ localDir: '/repo/demo', session: 'sovra-is', deps });
    await syncProjectToColab({ localDir: '/repo/demo', session: 'sovra-is-2', deps });
    runSsh.mockClear();

    // SSH ana bağlantısı koptuğunda yalnız o oturumun önbelleği silinir.
    clock += 1_000;
    notifyColabSshMasterExitForTests('sovra-is');

    // sovra-is-2 hâlâ taze önbellekten 0 SSH ile geçer.
    const r2 = await syncProjectToColab({ localDir: '/repo/demo', session: 'sovra-is-2', deps });
    expect(r2.fullSync).toBe(false);
    expect(runSsh).not.toHaveBeenCalled();

    // sovra-is önbelleği temizlendiği için tekrar tam doğrulama/eşitleme yapar.
    const r1 = await syncProjectToColab({ localDir: '/repo/demo', session: 'sovra-is', deps });
    expect(r1.fullSync).toBe(true);
    expect(runSsh).toHaveBeenCalled();

    // Manuel invalidateProjectSyncSession tüm oturumları da temizleyebilir.
    runSsh.mockClear();
    invalidateProjectSyncSession();
    const r2Again = await syncProjectToColab({ localDir: '/repo/demo', session: 'sovra-is-2', deps });
    expect(r2Again.fullSync).toBe(true);
    expect(runSsh).toHaveBeenCalled();
  });

  it('lists remote Huawei host projects in a single SSH roundtrip without redundant test -d and reports missing dirs cleanly', async () => {
    const exec = vi
      .fn<ColabRemoteProjectHost['exec']>()
      .mockResolvedValueOnce({ code: 0, stdout: '12:1700\tsrc/main.ts\0', stderr: '' })
      .mockResolvedValueOnce({ code: 3, stdout: '', stderr: '' });
    const host: ColabRemoteProjectHost = {
      id: 'ssh:huawei',
      label: 'Huawei',
      exec,
      spawn: async () => {
        throw new Error('not used');
      },
    };
    let remoteToken = '';
    const deps = {
      runSsh: vi.fn(
        async (_bin: string, _session: string, args: string[], opts?: { input?: string }) => {
          if (args[0] === 'bash' && opts?.input) {
            const match = /printf '%s' '([^']+)' > \.sovra-sync-token/.exec(opts.input);
            if (match?.[1]) remoteToken = match[1];
            return { stdout: '', stderr: '', code: 0 };
          }
          return { stdout: remoteToken, stderr: '', code: 0 };
        }
      ),
      uploadFiles: vi.fn(async () => ({ code: 0, stderr: '' })),
      resolveTarget: () => ({ colabBin: 'colab', session: 'sovra-is' }),
    };

    const res = await syncProjectToColab({ localDir: '/home/selim/projects/demo', host, deps });
    expect(res.fullSync).toBe(true);
    expect(res.uploadedFiles).toBe(1);
    expect(res.host).toBe('Huawei');
    // `test -d` için ekstra SSH turu yapılmaz; tek `host.exec` ile listeleme tamamlanır.
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0]?.[0]).not.toContain('test -d');

    await expect(
      syncProjectToColab({ localDir: '/home/selim/projects/missing', host, deps })
    ).rejects.toThrow('Klasör Huawei makinesinde bulunamadı: /home/selim/projects/missing');
  });

  it('lists local project files asynchronously without blocking', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sovra-async-lstat-'));
    try {
      mkdirSync(join(root, 'src'), { recursive: true });
      writeFileSync(join(root, 'src', 'one.ts'), 'export const a = 1;\n');
      writeFileSync(join(root, 'src', 'two.ts'), 'export const b = 2;\n');
      let remoteToken = '';
      const uploaded: string[][] = [];
      const res = await syncProjectToColab({
        localDir: root,
        deps: {
          runSsh: vi.fn(
            async (_bin: string, _session: string, args: string[], opts?: { input?: string }) => {
              if (args[0] === 'bash' && opts?.input) {
                const match = /printf '%s' '([^']+)' > \.sovra-sync-token/.exec(opts.input);
                if (match?.[1]) remoteToken = match[1];
                return { stdout: '', stderr: '', code: 0 };
              }
              return { stdout: remoteToken, stderr: '', code: 0 };
            }
          ),
          uploadFiles: vi.fn(async (_bin, _session, _source, files) => {
            uploaded.push([...files].sort((a, b) => a.localeCompare(b)));
            return { code: 0, stderr: '' };
          }),
          resolveTarget: () => ({ colabBin: 'colab', session: 'sovra-is' }),
        },
      });
      expect(res.fullSync).toBe(true);
      expect(res.uploadedFiles).toBe(2);
      expect(uploaded).toEqual([['src/one.ts', 'src/two.ts']]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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
