import { describe, expect, it } from 'vitest';
import { classifyColabCommand } from './compute-routing';

describe('classifyColabCommand', () => {
  it('always keeps device-local commands local across every offload mode and load level', () => {
    const deviceLocalCommands = [
      'codesign --verify --deep /Applications/Orkestra.app',
      'productbuild --package app.pkg out.pkg',
      'pkgbuild --root payload out.pkg',
      'hdiutil attach app.dmg',
      'security find-generic-password -s foo',
      'osascript -e \'display notification "done"\'',
      'open -a Finder /tmp',
      'adb devices',
      'launchctl list',
      'plutil -lint Info.plist',
      '/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" Info.plist',
      'xcrun notarytool history',
      'diskutil list',
      'pmset -g batt',
    ];

    for (const cmd of deviceLocalCommands) {
      for (const offloadMode of ['hybrid', 'colab_all', 'off'] as const) {
        const res = classifyColabCommand(cmd, { offloadMode, hostLoadLevel: 'stressed' });
        expect(res.category, cmd).toBe('device_local');
        expect(res.target, `${cmd} (${offloadMode})`).toBe('local');
        expect(res.heavy, cmd).toBe(false);
      }
    }
  });

  it('classifies GPU and media workloads as heavy Colab commands', () => {
    const gpuCommands = [
      'nvidia-smi',
      'comfyui --listen',
      'llama-server -m model.gguf',
      'faster-whisper audio.wav',
      'whisper audio.mp3 --model large',
      'python3 train.py --epochs 3',
      'python infer_model.py',
      'python3 scripts/transcribe.py input.wav',
      'python3 run_diffusion.py',
      'python3 -m torch.distributed.run main.py',
      'CUDA_VISIBLE_DEVICES=0 python3 run.py',
    ];
    for (const cmd of gpuCommands) {
      const res = classifyColabCommand(cmd);
      expect(res.category, cmd).toBe('colab_gpu');
      expect(res.target, cmd).toBe('colab');
      expect(res.heavy, cmd).toBe(true);
    }

    const mediaCommands = [
      'ffmpeg -i in.mp4 -c:v libx264 out.mp4',
      'ffprobe -v quiet -show_streams in.mp4',
      'melt project.mlt -consumer avformat:out.mp4',
      'blender -b scene.blend -f 1',
      'auto-editor raw.mp4',
      'python3 scripts/render_clip.py',
      'python3 encode_video.py',
    ];
    for (const cmd of mediaCommands) {
      const res = classifyColabCommand(cmd);
      expect(res.category, cmd).toBe('colab_media');
      expect(res.target, cmd).toBe('colab');
      expect(res.heavy, cmd).toBe(true);
    }
  });

  it('classifies build, test, lint, and package manager commands as heavy Colab commands', () => {
    const heavyCommands = [
      'pnpm test',
      'npm run build',
      'npx tsc --noEmit',
      'yarn lint',
      'bun test',
      'nx build @orkestra/plugins',
      'vitest run src/',
      'jest --watchAll=false',
      'mocha tests/',
      'pytest -q',
      'mypy src/',
      'pyright',
      'ruff check .',
      'biome check .',
      'cargo test',
      'rustc main.rs',
      'gradle assembleDebug',
      './gradlew test',
      'mvn package',
      'flutter test',
      'dart analyze',
      'tsc --noEmit',
      'tsgo --noEmit',
      'vite build',
      'webpack --mode production',
      'esbuild src/index.ts',
      'tsdown',
      'rollup -c',
      'oxlint packages/',
      'eslint src/',
      'prettier --check .',
      'oxfmt --check',
      'playwright test',
      'electron-builder --mac',
      'docker build .',
      'pip install -r requirements.txt',
      'uv run pytest',
      'poetry install',
      'make -j8',
      'cmake --build build',
      'go test ./...',
      'go build ./cmd/app',
      'swift build',
      'xcodebuild -scheme App',
      'NODE_ENV=test /usr/local/bin/pnpm exec vitest run',
    ];

    for (const cmd of heavyCommands) {
      const res = classifyColabCommand(cmd);
      expect(res.category, cmd).toBe('colab_heavy');
      expect(res.target, cmd).toBe('colab');
      expect(res.heavy, cmd).toBe(true);
    }
  });

  it('keeps lightweight git and inspection commands local in hybrid mode (healthy and elevated)', () => {
    const fastCommands = [
      'git status',
      'git -C /repo diff --stat',
      'git --no-pager log -n 5',
      'git branch -a',
      'git show HEAD',
      'git rev-parse --abbrev-ref HEAD',
      'git ls-files',
      'git fetch origin',
      'rg -n "foo" packages/',
      'grep -rn "bar" src/',
      'fd ".ts$" packages/',
      'find src -name "*.ts"',
      'ls -la',
      'stat package.json',
      'cat package.json',
      'head -n 20 README.md',
      'tail -n 50 app.log',
      'wc -l src/index.ts',
      'jq ".name" package.json',
      'sed -n "1,10p" file.txt',
      'awk "{print $1}" file.txt',
      'which node',
      'command -v pnpm',
      'pwd',
      'echo "hello"',
      'date',
      'uname -a',
      'realpath .',
      'node -v',
      'node --version',
      'node --check script.mjs',
      'python3 --version',
      'python3 -m py_compile app.py',
    ];

    for (const cmd of fastCommands) {
      for (const hostLoadLevel of ['healthy', 'elevated'] as const) {
        const res = classifyColabCommand(cmd, { offloadMode: 'hybrid', hostLoadLevel });
        expect(res.category, cmd).toBe('local_fast');
        expect(res.target, `${cmd} (${hostLoadLevel})`).toBe('local');
        expect(res.heavy, cmd).toBe(false);
      }
    }
  });

  it('evaluates compound commands so the heaviest segment wins and respects quotes', () => {
    const gitAndTest = classifyColabCommand('git status && pnpm test');
    expect(gitAndTest.category).toBe('colab_heavy');
    expect(gitAndTest.target).toBe('colab');
    expect(gitAndTest.heavy).toBe(true);

    const lsAndFfmpeg = classifyColabCommand('ls -la | grep mp4; ffmpeg -i a.mp4 b.mp4');
    expect(lsAndFfmpeg.category).toBe('colab_media');
    expect(lsAndFfmpeg.target).toBe('colab');
    expect(lsAndFfmpeg.heavy).toBe(true);

    const fastChain = classifyColabCommand('cd /repo && git status && rg -n foo src/ | head -n 20');
    expect(fastChain.category).toBe('local_fast');
    expect(fastChain.target).toBe('local');
    expect(fastChain.heavy).toBe(false);

    // Tırnak içindeki heavy kelimeleri komut olarak yanlış sınıflandırmaz.
    const quotedEcho = classifyColabCommand('echo "pnpm test && ffmpeg -i a.mp4 b.mp4"');
    expect(quotedEcho.category).toBe('local_fast');
    expect(quotedEcho.target).toBe('local');
    expect(quotedEcho.heavy).toBe(false);

    // `bash -c` içindeki gerçek komutu çözümler.
    const bashWrapped = classifyColabCommand('bash -c "git status && vitest run"');
    expect(bashWrapped.category).toBe('colab_heavy');
    expect(bashWrapped.target).toBe('colab');
    expect(bashWrapped.heavy).toBe(true);

    // Cihaza özgü komut içeren bileşik komut Colab'a gönderilmez ama ağırlığı doğru bildirilir.
    const buildAndSign = classifyColabCommand('pnpm build && codesign -s - App.app', {
      offloadMode: 'colab_all',
    });
    expect(buildAndSign.category).toBe('device_local');
    expect(buildAndSign.target).toBe('local');
    expect(buildAndSign.heavy).toBe(true);
  });

  it('handles offloadMode off, colab_all, hostLoadLevel stressed, unknown commands, and remoteHost', () => {
    // `off`: tüm komutlar yerel ama `heavy` bilgisi korunur.
    const offHeavy = classifyColabCommand('pnpm test', { offloadMode: 'off' });
    expect(offHeavy.target).toBe('local');
    expect(offHeavy.category).toBe('colab_heavy');
    expect(offHeavy.heavy).toBe(true);

    // `colab_all`: hızlı komutlar bile Colab'a gider (device_local hariç).
    const allFast = classifyColabCommand('git status', { offloadMode: 'colab_all' });
    expect(allFast.target).toBe('colab');
    expect(allFast.category).toBe('local_fast');
    expect(allFast.heavy).toBe(false);

    // `stressed`: yalnız temel dosya/git/rg/fd yerelde kalır; diğerleri ve bilinmeyenler Colab'a gider.
    expect(classifyColabCommand('git status', { hostLoadLevel: 'stressed' }).target).toBe('local');
    expect(classifyColabCommand('rg -n foo src/', { hostLoadLevel: 'stressed' }).target).toBe('local');
    expect(classifyColabCommand('fd ".ts$" src/', { hostLoadLevel: 'stressed' }).target).toBe('local');
    expect(classifyColabCommand('cat package.json', { hostLoadLevel: 'stressed' }).target).toBe('local');
    expect(classifyColabCommand('awk "{print $1}" big.log', { hostLoadLevel: 'stressed' }).target).toBe('colab');
    expect(classifyColabCommand('./scripts/custom.sh', { hostLoadLevel: 'stressed' }).target).toBe('colab');

    // `hybrid` güvenli varsayılan: bilinmeyen betikler ve ağır olabilecek git alt komutları Colab'a gider.
    expect(classifyColabCommand('./scripts/custom.sh').target).toBe('colab');
    expect(classifyColabCommand('./scripts/custom.sh').heavy).toBe(false);
    expect(classifyColabCommand('git clone https://example.com/repo.git').target).toBe('colab');
    expect(classifyColabCommand('git gc --aggressive').target).toBe('colab');

    // Uzak makinede çok adımlı kabuk akışı Colab'a gider.
    const remoteMulti = classifyColabCommand(
      'cd /repo && git status && ls -la && cat README.md',
      { remoteHost: true }
    );
    expect(remoteMulti.target).toBe('colab');

    // Boş komut güvenli yerel döner.
    expect(classifyColabCommand(undefined)).toMatchObject({
      target: 'local',
      category: 'local_fast',
      heavy: false,
    });
  });
});
