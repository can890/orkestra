import './test-home';
import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  buildColabToolboxCommand,
  COLAB_TOOLBOX_DIR,
  COLAB_TOOLBOX_SCRIPT,
  COLAB_TOOLBOX_VERSION,
  ensureColabToolbox,
  resetColabToolboxCache,
} from './toolbox';

describe('Colab toolbox', () => {
  beforeEach(() => resetColabToolboxCache());

  it('ships a syntactically valid, idempotent bash script with the expected tools', () => {
    expect(COLAB_TOOLBOX_SCRIPT).toContain(`v${COLAB_TOOLBOX_VERSION}.done`);
    expect(COLAB_TOOLBOX_SCRIPT).toContain('flock 9');
    for (const tool of ['ripgrep', 'ffmpeg', 'melt', 'pnpm', 'faster-whisper', 'auto-editor']) {
      expect(COLAB_TOOLBOX_SCRIPT).toContain(tool);
    }
    // Colab'da güncel pnpm kullanılır; kurulum yine düşerse yeniden denenir.
    expect(COLAB_TOOLBOX_SCRIPT).toContain(
      'export npm_config_manage_package_manager_versions=false'
    );
    expect(COLAB_TOOLBOX_SCRIPT).toContain('install|i|add|update|up)');
    expect(COLAB_TOOLBOX_SCRIPT).toContain(`REAL="$(cat ${COLAB_TOOLBOX_DIR}/pnpm-real)"`);
    expect(COLAB_TOOLBOX_SCRIPT).toContain('case "${1:-}" in');
    const check = spawnSync('bash', ['-n'], { input: COLAB_TOOLBOX_SCRIPT });
    expect(check.status, check.stderr.toString()).toBe(0);
  });

  it('writes the script atomically before running it', () => {
    const command = buildColabToolboxCommand();
    expect(command).toContain(`cat > ${COLAB_TOOLBOX_DIR}/setup.sh.$$`);
    expect(command).toContain(
      `mv -f ${COLAB_TOOLBOX_DIR}/setup.sh.$$ ${COLAB_TOOLBOX_DIR}/setup.sh`
    );
    expect(command.endsWith(`bash ${COLAB_TOOLBOX_DIR}/setup.sh`)).toBe(true);
  });

  it('runs once per machine, retries after a failure and starts over after a reset', async () => {
    const run = vi.fn(async () => ({ stdout: '', stderr: '', code: 0 }));
    expect(await ensureColabToolbox('colab', 'sovra-is', { run })).toBe(true);
    expect(await ensureColabToolbox('colab', 'sovra-is', { run })).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith('colab', 'sovra-is', [buildColabToolboxCommand()], {
      input: COLAB_TOOLBOX_SCRIPT,
      timeoutMs: expect.any(Number),
    });

    // Farklı makine ayrı kurulur.
    await ensureColabToolbox('colab', 'sovra-is-2', { run });
    expect(run).toHaveBeenCalledTimes(2);

    const failing = vi.fn(async () => ({ stdout: '', stderr: 'boom', code: 1 }));
    expect(await ensureColabToolbox('colab', 'qwen4', { run: failing })).toBe(false);
    expect(await ensureColabToolbox('colab', 'qwen4', { run: failing })).toBe(false);
    expect(failing).toHaveBeenCalledTimes(2);

    const throwing = vi.fn(async () => {
      throw new Error('ssh down');
    });
    expect(await ensureColabToolbox('colab', 'x', { run: throwing })).toBe(false);

    await ensureColabToolbox('colab', 'sovra-is', { run, reset: true });
    expect(run).toHaveBeenCalledTimes(3);
  });
});
