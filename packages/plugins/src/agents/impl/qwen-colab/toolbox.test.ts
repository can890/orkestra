import './test-home';
import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  buildColabToolboxCommand,
  COLAB_TOOLBOX_DIR,
  COLAB_TOOLBOX_ENV_FILE,
  COLAB_TOOLBOX_ENV_SCRIPT,
  COLAB_TOOLBOX_EXTRA_PACKS,
  COLAB_TOOLBOX_EXTRAS_SCRIPT,
  COLAB_TOOLBOX_EXTRAS_VERSION,
  COLAB_TOOLBOX_HELPER_SCRIPT,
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
    // Eşzamanlı çoklu komutlarda MaxSessions 10 tavanına takılmaması için sshd sınırı artırılır.
    expect(COLAB_TOOLBOX_SCRIPT).toContain('MaxSessions 100');
    expect(COLAB_TOOLBOX_SCRIPT).toContain('sshd -t');
    const check = spawnSync('bash', ['-n'], { input: COLAB_TOOLBOX_SCRIPT });
    expect(check.status, check.stderr.toString()).toBe(0);
  });

  it('never changes the versions of Python packages already on the machine', () => {
    // ComfyUI ve Colab'ın torch'u sistem Python'unu paylaşır: kurulu sürümler kısıt olarak verilir.
    expect(COLAB_TOOLBOX_SCRIPT).toContain(
      `pip freeze 2>/dev/null | grep '==' > "$DIR/pip-constraints.txt"`
    );
    expect(COLAB_TOOLBOX_SCRIPT).toContain('pip install -q -c "$DIR/pip-constraints.txt"');
    expect(COLAB_TOOLBOX_SCRIPT).not.toContain('pip install -q -U');
    // Olmazsa CLI'lar ayrı ortama kurulur.
    expect(COLAB_TOOLBOX_SCRIPT).toContain('uv tool install -q "$tool"');
  });

  it('installs the extra packs in the background without holding the connection', () => {
    // Temel kurulum ek paket betiğini, ortam dosyasını ve bekleme komutunu yazar.
    expect(COLAB_TOOLBOX_SCRIPT).toContain(`cat > "$DIR/env.sh" <<'SOVRA_ENV_EOF'`);
    expect(COLAB_TOOLBOX_SCRIPT).toContain(`cat > "$DIR/extras.sh.tmp" <<'SOVRA_EXTRAS_EOF'`);
    expect(COLAB_TOOLBOX_SCRIPT).toContain(`cat > /usr/local/bin/sovra-hazir <<'SOVRA_HELPER_EOF'`);
    // "&" yalnız yönlendirilmiş komutta: aksi hâlde bağlantı ek paketler bitene dek açık kalır.
    expect(COLAB_TOOLBOX_SCRIPT).toContain(
      `[ -f "$DIR/extras.sh" ] || return 0; setsid nohup bash "$DIR/extras.sh" >>"$DIR/extras.log" 2>&1 </dev/null & }`
    );
    expect(COLAB_TOOLBOX_SCRIPT).not.toMatch(/\] && setsid nohup/);
    // Zaten kurulu makinede de ek paketler (gerekirse) yeniden başlatılır.
    expect(COLAB_TOOLBOX_SCRIPT).toContain('[ -f "$DONE" ] && { start_extras; exit 0; }');
  });

  it('ships valid extras, helper and environment scripts covering every pack', () => {
    for (const script of [COLAB_TOOLBOX_EXTRAS_SCRIPT, COLAB_TOOLBOX_HELPER_SCRIPT]) {
      const check = spawnSync('bash', ['-n'], { input: script });
      expect(check.status, check.stderr.toString()).toBe(0);
    }
    for (const pack of COLAB_TOOLBOX_EXTRA_PACKS) {
      expect(COLAB_TOOLBOX_EXTRAS_SCRIPT).toContain(`pack_${pack}() {`);
      expect(COLAB_TOOLBOX_HELPER_SCRIPT).toContain(pack);
    }
    // Arka planda aynı anda tek çalışma; paket başına ayrı kilit ve işaret.
    expect(COLAB_TOOLBOX_EXTRAS_SCRIPT).toContain('flock -n 8 || exit 0');
    expect(COLAB_TOOLBOX_EXTRAS_SCRIPT).toContain(`ek-$name.v$V.done`);
    expect(COLAB_TOOLBOX_EXTRAS_SCRIPT).toContain(`V=${COLAB_TOOLBOX_EXTRAS_VERSION}`);
    // Android'de beta/canary/ext paketleri seçilmez.
    expect(COLAB_TOOLBOX_EXTRAS_SCRIPT).toContain(
      `grep -E '^platforms;android-[0-9]+(\\.[0-9]+)?$'`
    );
    expect(COLAB_TOOLBOX_ENV_SCRIPT).toContain('export ANDROID_HOME=/opt/android-sdk');
    expect(COLAB_TOOLBOX_ENV_SCRIPT).toContain('/opt/flutter/bin');
    expect(COLAB_TOOLBOX_ENV_FILE).toBe(`${COLAB_TOOLBOX_DIR}/env.sh`);
  });

  it('selects only stable Android platform and build-tools packages', () => {
    const list = [
      'platforms;android-37.1',
      'platforms;android-37.2',
      'platforms;android-37.2-ext25',
      'platforms;android-38.0-beta1',
      'platforms;android-CANARY',
      'build-tools;37.0.0',
      'build-tools;38.0.0-rc1',
    ].join('\n');
    const pick = (pattern: string) =>
      spawnSync('bash', ['-c', `grep -E '${pattern}' | sort -uV | tail -1`], {
        input: list,
        encoding: 'utf8',
      }).stdout.trim();
    expect(pick('^platforms;android-[0-9]+(\\.[0-9]+)?$')).toBe('platforms;android-37.2');
    expect(pick('^build-tools;[0-9]+\\.[0-9]+\\.[0-9]+$')).toBe('build-tools;37.0.0');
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
