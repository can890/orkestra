import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseSecretDialogOutput, purgeLeftoverSecretFiles } from './t3-agent-tools';

describe('parseSecretDialogOutput', () => {
  it('returns the typed value only when the user pressed Gönder', () => {
    expect(parseSecretDialogOutput('button returned:Gönder, text returned:s3cr3t\n')).toBe(
      's3cr3t'
    );
    // Değerin içinde aynı kalıp geçse de bütünüyle korunur.
    expect(
      parseSecretDialogOutput('button returned:Gönder, text returned:a, text returned:b')
    ).toBe('a, text returned:b');
    expect(parseSecretDialogOutput('button returned:Gönder, text returned:')).toBe('');
  });

  it('never delivers what was typed when the dialog was cancelled or the output is unknown', () => {
    expect(parseSecretDialogOutput('button returned:İptal, text returned:s3cr3t\n')).toBeNull();
    expect(parseSecretDialogOutput('text returned:s3cr3t')).toBeNull();
    expect(parseSecretDialogOutput('button returned:Tamam, text returned:s3cr3t')).toBeNull();
    expect(parseSecretDialogOutput('')).toBeNull();
  });
});

describe('purgeLeftoverSecretFiles', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it('removes secret files left by an earlier process and keeps everything else', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orkestra-secrets-'));
    dirs.push(dir);
    const stale = 'secret-11111111-1111-4111-8111-111111111111.tmp';
    const fresh = 'secret-22222222-2222-4222-8222-222222222222.tmp';
    await writeFile(join(dir, stale), 'old');
    await writeFile(join(dir, fresh), 'new');
    await writeFile(join(dir, 'notes.txt'), 'keep');
    const startedAt = Date.now();
    await utimes(join(dir, stale), new Date(startedAt - 60_000), new Date(startedAt - 60_000));
    await utimes(join(dir, fresh), new Date(startedAt + 60_000), new Date(startedAt + 60_000));

    expect(await purgeLeftoverSecretFiles(dir, startedAt)).toBe(1);
    expect((await readdir(dir)).sort()).toEqual(['notes.txt', fresh]);
  });

  it('is a no-op when the directory does not exist', async () => {
    expect(await purgeLeftoverSecretFiles(join(tmpdir(), 'orkestra-no-such-dir'), Date.now())).toBe(
      0
    );
  });
});
