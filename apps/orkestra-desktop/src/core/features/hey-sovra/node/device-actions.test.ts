import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ATTACHMENT_TEMP_TTL_MS,
  HeySovraDeviceActions,
  resolveSafeMacAppName,
  validateSafeHttpUrl,
} from './device-actions';

describe('device-actions validation helpers', () => {
  it('resolves safe macOS app aliases and blocks shell metacharacters or traversal', () => {
    expect(resolveSafeMacAppName('chrome')).toBe('Google Chrome');
    expect(resolveSafeMacAppName('Notlar')).toBe('Notes');
    expect(resolveSafeMacAppName('VS Code')).toBe('Visual Studio Code');
    expect(resolveSafeMacAppName('Slack')).toBe('Slack');

    for (const bad of [
      '',
      'Chrome; rm -rf /',
      '$(whoami)',
      '`id`',
      '../Applications/Safari',
      '-a Safari',
      'App\nName',
      'a'.repeat(65),
    ]) {
      expect(resolveSafeMacAppName(bad), bad).toBeNull();
    }
  });

  it('validates only http/https URLs and rejects unsafe schemes or credentials', () => {
    expect(validateSafeHttpUrl('https://github.com/can890/orkestra')).toBe(
      'https://github.com/can890/orkestra'
    );
    expect(validateSafeHttpUrl('example.com')).toBe('https://example.com/');
    expect(validateSafeHttpUrl('file:///etc/passwd')).toBeNull();
    expect(validateSafeHttpUrl('javascript:alert(1)')).toBeNull();
    expect(validateSafeHttpUrl('https://user:pass@example.com')).toBeNull();
  });
});

describe('HeySovraDeviceActions', () => {
  const tempDirs: string[] = [];
  const makeTempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'hey-sovra-device-test-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs macOS controls via execFile arg arrays and returns graceful messages on Linux', async () => {
    const execFile = vi.fn(async () => ({ stdout: '', stderr: '' }));
    const openExternalUrl = vi.fn(async () => {});

    const macActions = new HeySovraDeviceActions({
      platform: 'darwin',
      execFile,
      openExternalUrl,
    });

    const appRes = await macActions.macOpenApp('spotify');
    expect(appRes.ok).toBe(true);
    expect(execFile).toHaveBeenCalledWith('open', ['-a', 'Spotify'], expect.any(Object));

    const volRes = await macActions.macMediaVolume({ action: 'set', level: 180 });
    expect(volRes.ok).toBe(true);
    expect(volRes.summary).toContain('100');
    expect(execFile).toHaveBeenLastCalledWith(
      'osascript',
      ['-e', 'set volume output volume 100 without output muted'],
      expect.any(Object)
    );

    const urlRes = await macActions.macOpenUrl('https://orkestra.dev');
    expect(urlRes.ok).toBe(true);
    expect(openExternalUrl).toHaveBeenCalledWith('https://orkestra.dev/');

    // Linux / Huawei ortamında çökmeden nazik Türkçe yanıt döner
    const linuxActions = new HeySovraDeviceActions({ platform: 'linux', execFile });
    const linuxApp = await linuxActions.macOpenApp('Safari');
    expect(linuxApp.ok).toBe(false);
    expect(linuxApp.summary).toContain('macOS');
    const linuxVol = await linuxActions.macMediaVolume({ action: 'mute' });
    expect(linuxVol.ok).toBe(false);
    expect(linuxVol.summary).toContain('macOS');
  });

  it('captures and downscales macOS screen safely, and supports clipboard text/image', async () => {
    const dir = makeTempDir();
    const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const execFile = vi.fn(async (file: string, args: readonly string[]) => {
      if (file === 'screencapture') {
        const outPath = args[args.length - 1]!;
        writeFileSync(outPath, fakeJpg);
      } else if (file === 'sips') {
        const outIdx = args.indexOf('--out');
        if (outIdx !== -1 && args[outIdx + 1]) {
          writeFileSync(args[outIdx + 1]!, fakeJpg);
        }
      }
      return { stdout: '', stderr: '' };
    });

    const actions = new HeySovraDeviceActions({
      platform: 'darwin',
      execFile,
      tempAttachmentDir: dir,
      clipboard: {
        readText: () => '  TypeError: cannot read property id  ',
      },
    });

    const shot = await actions.captureScreenContext();
    expect(shot.ok).toBe(true);
    expect(shot.attachment?.kind).toBe('screenshot');
    expect(shot.attachment?.mimeType).toBe('image/jpeg');
    expect(shot.attachment?.dataBase64).toBe(fakeJpg.toString('base64'));

    const clip = await actions.readClipboardContext();
    expect(clip.ok).toBe(true);
    expect(clip.attachment?.kind).toBe('clipboard');
    expect(clip.attachment?.text).toBe('TypeError: cannot read property id');

    const imgClipboardActions = new HeySovraDeviceActions({
      platform: 'darwin',
      clipboard: {
        readText: () => '',
        readImagePngBase64: () => 'iVBORw0KGgo=',
      },
    });
    const imgClip = await imgClipboardActions.readClipboardContext();
    expect(imgClip.ok).toBe(true);
    expect(imgClip.attachment?.mimeType).toBe('image/png');
    expect(imgClip.attachment?.dataBase64).toBe('iVBORw0KGgo=');
  });

  it('persists image attachments to temp dir and cleans expired temp files', async () => {
    const dir = makeTempDir();
    const now = 1_700_000_500_000;
    const staleFile = join(dir, 'stale.jpg');
    writeFileSync(staleFile, Buffer.from([1, 2, 3]));
    const oldSec = (now - ATTACHMENT_TEMP_TTL_MS - 60_000) / 1000;
    utimesSync(staleFile, oldSec, oldSec);

    const actions = new HeySovraDeviceActions({
      tempAttachmentDir: dir,
      now: () => now,
      randomId: () => '12345678-abcd',
    });

    const prepared = await actions.prepareAttachmentsContext([
      { kind: 'clipboard', mimeType: 'text/plain', text: 'Stack trace satırı' },
      {
        kind: 'screenshot',
        mimeType: 'image/jpeg',
        dataBase64: Buffer.from([0xff, 0xd8, 0xff]).toString('base64'),
        label: 'Hata ekranı',
      },
    ]);

    expect(prepared.images).toHaveLength(1);
    expect(prepared.images[0]!.filePath).toContain(dir);
    expect(prepared.textBlocks.join('\n')).toContain('Stack trace satırı');
    expect(prepared.textBlocks.join('\n')).toContain(prepared.images[0]!.filePath);
  });

  it('handles Chrome tabs when connected and gracefully degrades when disconnected', async () => {
    const connectedBridge = {
      getStatus: vi.fn(async () => ({ enabled: true, connected: true })),
      runTool: vi.fn(async (name: string) => ({
        isError: false,
        content: [{ type: 'text', text: name === 'tabs_list' ? 'tab 1: GitHub' : 'opened' }],
      })),
    };
    const actions = new HeySovraDeviceActions({ chromeBridge: connectedBridge });
    const tabs = await actions.chromeTabs();
    expect(tabs.ok).toBe(true);
    expect(tabs.summary).toContain('GitHub');

    const openRes = await actions.chromeOpen('https://github.com');
    expect(openRes.ok).toBe(true);
    expect(connectedBridge.runTool).toHaveBeenCalledWith('tab_create', {
      url: 'https://github.com/',
      active: true,
    });

    const disconnectedActions = new HeySovraDeviceActions({
      chromeBridge: {
        getStatus: async () => ({ enabled: true, connected: false }),
        runTool: vi.fn(),
      },
    });
    const failedTabs = await disconnectedActions.chromeTabs();
    expect(failedTabs.ok).toBe(false);
    expect(failedTabs.summary).toContain('bağlı değil');
  });

  it('emits typed clientAction on mobile channel and calls phoneControl on desktop channel', async () => {
    const execute = vi.fn(async () => ({ ok: true as const, text: 'opened' }));
    const actions = new HeySovraDeviceActions({
      phoneControl: {
        pickDevice: () => ({ deviceId: 'pixel-9', device: { model: 'Pixel 9' } }),
        execute,
      },
    });

    const mobileTimer = await actions.phoneAction({
      channel: 'mobile',
      action: 'set_timer',
      params: { seconds: 300, label: 'Çay' },
    });
    expect(mobileTimer.ok).toBe(true);
    expect(mobileTimer.clientAction).toEqual({
      type: 'set_timer',
      params: { seconds: 300, label: 'Çay' },
    });

    const macPhoneOpen = await actions.phoneAction({
      channel: 'desktop',
      action: 'open_app',
      params: { appName: 'WhatsApp' },
    });
    expect(macPhoneOpen.ok).toBe(true);
    expect(execute).toHaveBeenCalledWith('pixel-9', 'open_app', { package: 'WhatsApp' });

    const noPhoneActions = new HeySovraDeviceActions({
      phoneControl: {
        pickDevice: () => null,
        execute: vi.fn(),
      },
    });
    const noPhoneRes = await noPhoneActions.phoneAction({
      channel: 'desktop',
      action: 'open_app',
      params: { appName: 'WhatsApp' },
    });
    expect(noPhoneRes.ok).toBe(false);
    expect(noPhoneRes.summary).toContain('Bağlı bir Android telefon bulunamadı');
  });

  it('normalizes dial_contact, device_control, open_app and set_timer mobile clientAction params with alias compatibility', async () => {
    const execute = vi.fn(async () => ({ ok: true as const, text: 'opened' }));
    const actions = new HeySovraDeviceActions({
      phoneControl: {
        pickDevice: () => ({ deviceId: 'pixel-9', device: { model: 'Pixel 9' } }),
        execute,
      },
    });

    // dial_contact: target/contact/name/phone/number -> both target and contact (+ phone when numeric)
    const dialByName = await actions.phoneAction({
      channel: 'mobile',
      action: 'dial_contact',
      params: { name: 'Annem' },
    });
    expect(dialByName.ok).toBe(true);
    expect(dialByName.clientAction).toEqual({
      type: 'dial_contact',
      params: { target: 'Annem', contact: 'Annem' },
    });

    const dialByNumber = await actions.phoneAction({
      channel: 'mobile',
      action: 'dial_contact',
      params: { number: '+90 555 123 45 67' },
    });
    expect(dialByNumber.ok).toBe(true);
    expect(dialByNumber.clientAction).toEqual({
      type: 'dial_contact',
      params: {
        target: '+90 555 123 45 67',
        contact: '+90 555 123 45 67',
        phone: '+90 555 123 45 67',
      },
    });

    // device_control: control/setting/command/action + value/state/level/enabled -> both setting and control
    const torchByControl = await actions.phoneAction({
      channel: 'mobile',
      action: 'device_control',
      params: { control: 'flashlight', action: 'on' },
    });
    expect(torchByControl.ok).toBe(true);
    expect(torchByControl.clientAction).toEqual({
      type: 'device_control',
      params: { setting: 'flashlight', control: 'flashlight', value: 'on', action: 'on' },
    });

    const dndBySetting = await actions.phoneAction({
      channel: 'mobile',
      action: 'device_control',
      params: { setting: 'dnd', enabled: false },
    });
    expect(dndBySetting.ok).toBe(true);
    expect(dndBySetting.clientAction).toEqual({
      type: 'device_control',
      params: { setting: 'dnd', control: 'dnd', value: false },
    });

    const volByCommand = await actions.phoneAction({
      channel: 'mobile',
      action: 'device_control',
      params: { command: 'volume', level: 0 },
    });
    expect(volByCommand.ok).toBe(true);
    expect(volByCommand.clientAction).toEqual({
      type: 'device_control',
      params: { setting: 'volume', control: 'volume', value: 0 },
    });

    // open_app: accepts app / appName / name / package / target and emits both app & appName
    const mobileOpenByApp = await actions.phoneAction({
      channel: 'mobile',
      action: 'open_app',
      params: { app: 'Spotify' },
    });
    expect(mobileOpenByApp.ok).toBe(true);
    expect(mobileOpenByApp.clientAction).toEqual({
      type: 'open_app',
      params: { app: 'Spotify', appName: 'Spotify' },
    });

    const desktopOpenByApp = await actions.phoneAction({
      channel: 'desktop',
      action: 'open_app',
      params: { app: 'Spotify' },
    });
    expect(desktopOpenByApp.ok).toBe(true);
    expect(execute).toHaveBeenCalledWith('pixel-9', 'open_app', { package: 'Spotify' });

    // set_timer: accepts minutes / durationSeconds / duration and emits normalized seconds (+ minutes if given)
    const timerByMinutes = await actions.phoneAction({
      channel: 'mobile',
      action: 'set_timer',
      params: { minutes: 5, label: 'Makarna' },
    });
    expect(timerByMinutes.ok).toBe(true);
    expect(timerByMinutes.clientAction).toEqual({
      type: 'set_timer',
      params: { seconds: 300, minutes: 5, label: 'Makarna' },
    });

    const timerByDurationSeconds = await actions.phoneAction({
      channel: 'mobile',
      action: 'set_timer',
      params: { durationSeconds: 90 },
    });
    expect(timerByDurationSeconds.ok).toBe(true);
    expect(timerByDurationSeconds.clientAction).toEqual({
      type: 'set_timer',
      params: { seconds: 90 },
    });

    const timerByDurationText = await actions.phoneAction({
      channel: 'mobile',
      action: 'set_timer',
      params: { duration: '2 dakika' },
    });
    expect(timerByDurationText.ok).toBe(true);
    expect(timerByDurationText.clientAction).toEqual({
      type: 'set_timer',
      params: { seconds: 120, minutes: 2 },
    });
  });

  it('omits minutes for compound and fractional set_timer durations to prevent downstream double-counting', async () => {
    const actions = new HeySovraDeviceActions();

    const compoundTimer = await actions.phoneAction({
      channel: 'mobile',
      action: 'set_timer',
      params: { minutes: 2, seconds: 30 },
    });
    expect(compoundTimer.ok).toBe(true);
    expect(compoundTimer.clientAction).toEqual({
      type: 'set_timer',
      params: { seconds: 150 },
    });
    expect(compoundTimer.clientAction?.params.seconds).toBe(150);
    expect(compoundTimer.clientAction?.params.minutes).toBeUndefined();
    expect(compoundTimer.summary).toContain('2 dakika 30 saniyelik');

    const fractionalMinutesTimer = await actions.phoneAction({
      channel: 'mobile',
      action: 'set_timer',
      params: { minutes: 2.5 },
    });
    expect(fractionalMinutesTimer.ok).toBe(true);
    expect(fractionalMinutesTimer.clientAction).toEqual({
      type: 'set_timer',
      params: { seconds: 150 },
    });
    expect(fractionalMinutesTimer.clientAction?.params.seconds).toBe(150);
    expect(fractionalMinutesTimer.clientAction?.params.minutes).toBeUndefined();

    const exactMinutesTimer = await actions.phoneAction({
      channel: 'mobile',
      action: 'set_timer',
      params: { minutes: 5 },
    });
    expect(exactMinutesTimer.ok).toBe(true);
    expect(exactMinutesTimer.clientAction).toEqual({
      type: 'set_timer',
      params: { seconds: 300, minutes: 5 },
    });
    expect(exactMinutesTimer.clientAction?.params.seconds).toBe(300);
    expect(exactMinutesTimer.clientAction?.params.minutes).toBe(5);

    const compoundTextTimer = await actions.phoneAction({
      channel: 'mobile',
      action: 'set_timer',
      params: { duration: '2 dakika 30 saniye' },
    });
    expect(compoundTextTimer.ok).toBe(true);
    expect(compoundTextTimer.clientAction).toEqual({
      type: 'set_timer',
      params: { seconds: 150 },
    });
    expect(compoundTextTimer.clientAction?.params.minutes).toBeUndefined();

    const fractionalTextTimer = await actions.phoneAction({
      channel: 'mobile',
      action: 'set_timer',
      params: { duration: '2.5 dakika' },
    });
    expect(fractionalTextTimer.ok).toBe(true);
    expect(fractionalTextTimer.clientAction).toEqual({
      type: 'set_timer',
      params: { seconds: 150 },
    });
    expect(fractionalTextTimer.clientAction?.params.minutes).toBeUndefined();

    const normalizedWithStaleMinutes = await actions.phoneAction({
      channel: 'mobile',
      action: 'set_timer',
      params: { minutes: 2, seconds: 150 },
    });
    expect(normalizedWithStaleMinutes.ok).toBe(true);
    expect(normalizedWithStaleMinutes.clientAction).toEqual({
      type: 'set_timer',
      params: { seconds: 150 },
    });
    expect(normalizedWithStaleMinutes.clientAction?.params.minutes).toBeUndefined();
  });

  it('performs weather and general instant web lookups safely', async () => {
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('wttr.in')) {
        return new Response(
          JSON.stringify({
            current_condition: [
              { temp_C: '18', FeelsLikeC: '17', humidity: '60', lang_tr: [{ value: 'Parçalı bulutlu' }] },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          Heading: 'TypeScript',
          AbstractText: '<b>TypeScript</b> is a strongly typed language.',
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const actions = new HeySovraDeviceActions({ fetchFn });
    const weather = await actions.webLookup('İstanbul hava durumu nasıl');
    expect(weather.ok).toBe(true);
    expect(weather.summary).toContain('18 derece');
    expect(weather.summary).toContain('Parçalı bulutlu');

    const fact = await actions.webLookup('TypeScript nedir');
    expect(fact.ok).toBe(true);
    expect(fact.summary).toContain('TypeScript is a strongly typed language.');
    expect(fact.summary).not.toContain('<b>');
  });
});
