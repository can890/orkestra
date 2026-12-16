import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cineticStudioInstructions,
  matchesCineticMotionDesignIntent,
  readCineticPolicyState,
  resetCineticPolicyCacheForTests,
  resolveCineticStateFile,
} from './cinetic-studio-policy';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sovra-cinetic-policy-'));
  tempDirs.push(dir);
  return dir;
}

function writeStateFile(filePath: string, payload: unknown, mtimeMs?: number): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
  if (typeof mtimeMs === 'number') {
    const time = new Date(mtimeMs);
    utimesSync(filePath, time, time);
  }
}

function makeEnabledState(overrides: Record<string, unknown> = {}) {
  return {
    version: '3.0.1',
    enabled: true,
    autoTrigger: true,
    skillDir: '/Users/test/.agents/skills/cinetic-studio',
    scriptsDir: '/Users/test/.agents/skills/cinetic-studio/scripts',
    pythonPath: '/Users/test/.local/share/sovra-cinetic/venv/bin/python',
    ffmpegPath: '/opt/homebrew/bin/ffmpeg',
    ffprobePath: '/opt/homebrew/bin/ffprobe',
    depsReady: true,
    missingPackages: [],
    syncedAgents: ['universal', 'claude', 'codex', 'antigravity'],
    updatedAt: 1_760_000_000_000,
    ...overrides,
  };
}

afterEach(() => {
  resetCineticPolicyCacheForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveCineticStateFile', () => {
  it('prefers explicit file override, then state dir override, then HOME default', () => {
    expect(
      resolveCineticStateFile({
        SOVRA_CINETIC_STATE_FILE: '  /custom/cinetic/state.json  ',
        SOVRA_CINETIC_STATE_DIR: '/ignored/dir',
      })
    ).toBe('/custom/cinetic/state.json');

    expect(
      resolveCineticStateFile({
        SOVRA_CINETIC_STATE_DIR: '  /custom/cinetic-dir  ',
      })
    ).toBe(join('/custom/cinetic-dir', 'state.json'));

    expect(resolveCineticStateFile({ HOME: '/tmp/fake-home' })).toBe(
      join('/tmp/fake-home', '.local', 'share', 'sovra-cinetic', 'state.json')
    );
  });
});

describe('matchesCineticMotionDesignIntent', () => {
  it.each([
    // Explicit mentions
    'Use cinetic to render a 20s launch film',
    'Run $cinetic-studio for this promo',
    'cinetic-studio ile yeni bir sahne yap',
    'Build a remotion video for our release',
    'Remotion klip hazırla',
    // English motion-design / launch / product / kinetic / VFX / pacing
    'Make a launch film for Sovra 2.0',
    'Create a product video highlighting our new workspace tabs',
    'Build a feature demo video for the release notes',
    'Produce a product update video with 60fps UI transitions',
    'Design an explainer video for our distributed cache',
    'Turn this post into a visual article',
    'Craft a sleek motion design opener for the keynote',
    'Generate kinetic typography for the headline reveal',
    'Build an animated UI showcase for the sidebar',
    'Make a VFX video with chromatic bloom',
    'Please do an edit review and pace review on this cut',
    // Turkish launch / product / promo / motion / edit review (with and without diacritics)
    'Uygulamamız için tanıtım videosu yap',
    'Bu özellik için kısa bir lansman videosu çıkar',
    'Arayüzü gösteren animasyonlu bir demo hazırla',
    'Yeni sürüm için lansman filmi ve tanıtım filmi planla',
    'Ürün videosu ve özellik videosu hazırla',
    'Urun filmi icin storyboard yaz',
    'Açıklayıcı video oluştur',
    'Bu yazıyı görsel makale olarak canlandır',
    'Markamız için reklam filmi çıkar',
    'Kodla video oluştur ve demo videosu hazırla',
    'Hareket tasarımı ve hareketli grafik ile kinetik tipografi yap',
    'Animasyonlu arayüz showcase hazırla',
    'Video kurgu incele ve tempo analizi çıkar',
    'Şirketimiz için kısa bir intro animasyonu yap',
    'TANITIM FİLMİ VE LANSMAN VİDEOSU HAZIRLA',
  ])('matches motion-design and film prompt: %s', (prompt) => {
    expect(matchesCineticMotionDesignIntent(prompt)).toBe(true);
  });

  it.each([
    '',
    '   ',
    '/compact',
    '/cinetic launch video',
    '  /plan make a launch video',
    'Add a smooth button animation on click',
    'Fix the css transition timing on the header',
    'Kartlara hover animasyonu ekle',
    'Modal animasyonu çok hızlı kapanıyor, yavaşlat',
    'Fix the <video> HTML tag bug in Safari',
    'HTML video tag autoplay çalışmıyor',
    'Bu youtube indir komutu neden çalışmıyor',
    'YouTube videosunu indir ve mp3 yap',
    'Bu videoyu transkribe et',
    'Video transkribe et ve özet çıkar',
    'Video izle sayfasındaki player hatasını düzelt',
    'Refactor the video player component in React',
    'Fix the video upload feature endpoint',
    'Review the patch and run unit tests',
    'hello',
  ])('does NOT false-trigger on non-motion or slash prompt: %s', (prompt) => {
    expect(matchesCineticMotionDesignIntent(prompt)).toBe(false);
  });
});

describe('readCineticPolicyState and cineticStudioInstructions', () => {
  it('enforces VITEST isolation when no explicit state env override is set', () => {
    const fakeHome = createTempDir();
    const homeStateFile = join(fakeHome, '.local', 'share', 'sovra-cinetic', 'state.json');
    writeStateFile(homeStateFile, makeEnabledState());

    const vitestEnv: NodeJS.ProcessEnv = {
      VITEST: 'true',
      HOME: fakeHome,
    };

    expect(readCineticPolicyState(vitestEnv)).toBeNull();
    expect(cineticStudioInstructions('claude', 'Make a launch video', vitestEnv)).toBeUndefined();

    // Outside VITEST, the same HOME state file is read normally.
    const prodEnv: NodeJS.ProcessEnv = { HOME: fakeHome };
    expect(readCineticPolicyState(prodEnv)?.enabled).toBe(true);
    expect(cineticStudioInstructions('claude', 'Make a launch video', prodEnv)).toContain(
      'Cinetic v3 Studio'
    );
  });

  it('returns null on missing or corrupt JSON state files', () => {
    const dir = createTempDir();
    const missingFile = join(dir, 'missing.json');
    expect(
      readCineticPolicyState({ VITEST: 'true', SOVRA_CINETIC_STATE_FILE: missingFile })
    ).toBeNull();

    const corruptFile = join(dir, 'corrupt.json');
    writeFileSync(corruptFile, '{not-valid-json', 'utf8');
    expect(
      readCineticPolicyState({ VITEST: 'true', SOVRA_CINETIC_STATE_FILE: corruptFile })
    ).toBeNull();

    const emptyObjectFile = join(dir, 'empty.json');
    writeStateFile(emptyObjectFile, {});
    expect(
      readCineticPolicyState({ VITEST: 'true', SOVRA_CINETIC_STATE_FILE: emptyObjectFile })
    ).toBeNull();
  });

  it('suppresses injection when enabled is false or autoTrigger is false', () => {
    const dir = createTempDir();
    const stateFile = join(dir, 'state.json');
    const env: NodeJS.ProcessEnv = { VITEST: 'true', SOVRA_CINETIC_STATE_FILE: stateFile };

    writeStateFile(stateFile, makeEnabledState({ enabled: false }), 1_760_000_001_000);
    expect(cineticStudioInstructions('codex', 'Uygulamamız için tanıtım videosu yap', env)).toBe(
      undefined
    );

    writeStateFile(stateFile, makeEnabledState({ autoTrigger: false }), 1_760_000_005_000);
    expect(cineticStudioInstructions('codex', 'Create a launch film', env)).toBeUndefined();
  });

  it('injects runtime paths, MCP tool workflow, and scripts guidance when enabled', () => {
    const dir = createTempDir();
    const env: NodeJS.ProcessEnv = { VITEST: 'true', SOVRA_CINETIC_STATE_DIR: dir };
    writeStateFile(
      join(dir, 'state.json'),
      makeEnabledState({ depsReady: false, missingPackages: ['pillow', 'scipy'] })
    );

    const guidance = cineticStudioInstructions(
      'antigravity',
      'Bu özellik için kısa bir lansman videosu çıkar',
      env
    );

    expect(guidance).toBeDefined();
    expect(guidance).toContain('Cinetic v3 Studio');
    expect(guidance).toContain('orkestra-cinetic');
    expect(guidance).toContain('cinetic-studio');
    expect(guidance).toContain('skillDir=/Users/test/.agents/skills/cinetic-studio');
    expect(guidance).toContain('scriptsDir=/Users/test/.agents/skills/cinetic-studio/scripts');
    expect(guidance).toContain('pythonPath=/Users/test/.local/share/sovra-cinetic/venv/bin/python');
    expect(guidance).toContain('depsReady=false');
    expect(guidance).toContain('missingPackages=pillow,scipy');
    expect(guidance).toContain('cinetic_status');
    expect(guidance).toContain('cinetic_ensure_ready');
    expect(guidance).toContain('cinetic_load_guide');
    expect(guidance).toContain('cinetic_suggest_sound');
    expect(guidance).toContain('cinetic_run_tool');
    expect(guidance).toContain('stage.py');
    expect(guidance).toContain('review.py');
    expect(guidance).toContain('[filename](<absolute path>)');
  });

  it('falls back to installed SKILL.md outside VITEST when state.json does not exist yet', () => {
    const fakeHome = createTempDir();
    const prodEnv: NodeJS.ProcessEnv = { HOME: fakeHome };

    // Without state.json and without SKILL.md -> undefined.
    expect(cineticStudioInstructions('claude', 'Create a launch video', prodEnv)).toBeUndefined();

    // Once SKILL.md exists -> injects guidance cleanly.
    const skillMd = join(fakeHome, '.agents', 'skills', 'cinetic-studio', 'SKILL.md');
    mkdirSync(dirname(skillMd), { recursive: true });
    writeFileSync(skillMd, '# Cinetic Studio', 'utf8');

    const guidance = cineticStudioInstructions('claude', 'Create a launch video', prodEnv);
    expect(guidance).toContain('Cinetic v3 Studio');
    expect(guidance).toContain('orkestra-cinetic');
  });

  it('refreshes mtime cache when state.json changes on disk', () => {
    const dir = createTempDir();
    const stateFile = join(dir, 'state.json');
    const env: NodeJS.ProcessEnv = { VITEST: 'true', SOVRA_CINETIC_STATE_FILE: stateFile };

    writeStateFile(stateFile, makeEnabledState({ depsReady: false }), 1_760_000_001_000);
    const first = cineticStudioInstructions('claude', 'Make a launch video', env);
    expect(first).toContain('depsReady=false');
    expect(cineticStudioInstructions('claude', 'Make a launch video', env)).toBe(first);

    writeStateFile(stateFile, makeEnabledState({ depsReady: true }), 1_760_000_010_000);
    const second = cineticStudioInstructions('claude', 'Make a launch video', env);
    expect(second).toContain('depsReady=true');
  });
});
