import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertPhoneReadablePath, readSafeMediaPreview } from './wire-controller';

describe('assertPhoneReadablePath', () => {
  it('refuses credential stores and key material wherever they live', () => {
    for (const path of [
      '/Users/a/.ssh/id_ed25519',
      '/Users/a/.claude/.credentials.json',
      '/Users/a/.config/gcloud/application_default_credentials.json',
      '/Users/a/.git-credentials',
      '/Users/a/.gemini/oauth_creds.json',
      '/Users/a/Library/Keychains/login.keychain-db',
      '/Users/a/.kube/config',
      '/Users/a/.docker/config.json',
      '/Users/a/.zsh_history',
      '/Users/a/Library/Application Support/Google/Chrome/Default/Cookies',
      '/Users/a/Library/Application Support/Google/Chrome/Default/Login Data',
      '/Users/a/proj/.env.local',
      '/Users/a/proj/server.pem',
      '/etc/passwd',
      '/private/etc/master.passwd',
    ]) {
      expect(() => assertPhoneReadablePath(path), path).toThrow();
    }
  });

  it('allows ordinary artifacts', () => {
    for (const path of [
      '/Users/a/proj/out/render.mp4',
      '/Users/a/proj/docs/report.pdf',
      '/Users/a/proj/src/cookies.ts',
      '/Users/a/proj/src/token-list.tsx',
    ]) {
      expect(() => assertPhoneReadablePath(path), path).not.toThrow();
    }
  });
});

describe('readSafeMediaPreview', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function workspace(): Promise<string> {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'orkestra-media-')));
    dirs.push(dir);
    return dir;
  }

  it('reads a bounded range of a workspace file', async () => {
    const dir = await workspace();
    await writeFile(join(dir, 'note.txt'), 'merhaba dünya');
    const result = await readSafeMediaPreview({
      uri: 'note.txt',
      workspacePath: dir,
      offset: 0,
      maxBytes: 1024,
    });
    expect(Buffer.from(result.base64, 'base64').toString('utf8')).toBe('merhaba dünya');
    expect(result.eof).toBe(true);
  });

  it('refuses an innocently named symlink that resolves to a sensitive path', async () => {
    const dir = await workspace();
    await mkdir(join(dir, '.ssh'));
    await writeFile(join(dir, '.ssh', 'id_ed25519'), 'PRIVATE KEY');
    await symlink(join(dir, '.ssh', 'id_ed25519'), join(dir, 'photo.png'));
    await expect(
      readSafeMediaPreview({ uri: 'photo.png', workspacePath: dir, offset: 0, maxBytes: 1024 })
    ).rejects.toThrow('uzak erişimle okuma izni yok');
  });

  it('still follows a symlink to an ordinary file', async () => {
    const dir = await workspace();
    await writeFile(join(dir, 'real.txt'), 'içerik');
    await symlink(join(dir, 'real.txt'), join(dir, 'link.txt'));
    const result = await readSafeMediaPreview({
      uri: 'link.txt',
      workspacePath: dir,
      offset: 0,
      maxBytes: 1024,
    });
    expect(Buffer.from(result.base64, 'base64').toString('utf8')).toBe('içerik');
  });
});
