import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TV_ADB_TARGET,
  HeySovraEcosystemActions,
  readTvMediaSessionState,
  resolveTvAppTarget,
  toTvInputText,
  type EcosystemExecFile,
} from './ecosystem-actions';
import { matchFastPath, matchTvMediaPlay } from './fast-path-router';

const ADB = '/opt/homebrew/bin/adb';
const TV = DEFAULT_TV_ADB_TARGET;
const LAUNCHABLES = [
  'com.google.android.youtube.tv/com.google.android.apps.youtube.tv.activity.ShellActivity',
  'com.google.android.youtube.tvmusic/.activity.MainActivity',
  'com.netflix.ninja/.MainActivity',
  'com.exxen.android/.MainActivity',
  'com.beonetv.tod/.MainActivity',
  'com.spotify.tv.android/com.spotify.app.androidtv.MainActivity',
  'com.ssportplus.dice/.MainActivity',
].join('\n');

/** Uyuyan, YouTube'u soğuk açılışta profil ekranıyla başlatan sahte TCL Google TV. */
function fakeTv() {
  let awake = false;
  let youtubeState: string | null = null;
  let muted = false;
  const calls: string[][] = [];
  const execFile = vi.fn<EcosystemExecFile>(async (_file, args) => {
    calls.push([...args]);
    const cmd = args.slice(2).join(' ');
    const ok = (stdout: string) => ({ ok: true, stdout, stderr: '', exitCode: 0 });
    if (cmd === 'get-state') return ok('device\n');
    if (cmd.includes('dumpsys power')) return ok(`  mWakefulness=${awake ? 'Awake' : 'Asleep'}\n`);
    if (cmd.includes('KEYCODE_WAKEUP')) {
      awake = true;
      return ok('');
    }
    if (cmd.includes('query-activities')) return ok(LAUNCHABLES);
    if (cmd.includes('am start') && cmd.includes('youtube.com/watch')) {
      youtubeState = null; // "Kim izliyor?" ekranı
      return ok('Starting: Intent { act=android.intent.action.VIEW }');
    }
    if (cmd.includes('KEYCODE_DPAD_CENTER')) {
      youtubeState = 'PLAYING';
      return ok('');
    }
    if (cmd.includes('dumpsys media_session')) {
      return ok(
        youtubeState
          ? `      package=com.google.android.youtube.tv\n      state=PlaybackState {state=${youtubeState}(3), position=1}\n`
          : '      package=com.spotify.tv.android\n      state=PlaybackState {state=NONE(0)}\n'
      );
    }
    if (cmd.includes('volume --stream 3 --get')) return ok('[V] volume is 14 in range [0..100]\n');
    if (cmd.includes('dumpsys audio')) return ok(`- STREAM_MUSIC:\n   Muted: ${muted}\n`);
    if (cmd.includes('KEYCODE_VOLUME_MUTE')) {
      muted = !muted;
      return ok('');
    }
    if (cmd.includes('KEYCODE_VOLUME_UP')) {
      muted = false;
      return ok('');
    }
    return ok('');
  });
  return { execFile, calls, isAwake: () => awake, isMuted: () => muted };
}

function makeActions(execFile: EcosystemExecFile, html = '"videoId":"NAHRpEqgcL4"') {
  return new HeySovraEcosystemActions({
    execFile,
    sleep: async () => {},
    resolveBinary: (name) => (name === 'adb' ? ADB : null),
    fetchFn: vi.fn(async () => new Response(html, { status: 200 })) as unknown as typeof fetch,
  });
}

describe('TV kontrolü — ADB öncelikli sesli kumanda', () => {
  it("uyuyan TV'yi uyandırıp YouTube videosunu açar, profil ekranını geçer ve oynatır", async () => {
    const tv = fakeTv();
    const res = await makeActions(tv.execFile).tvControl({
      action: 'youtube_play',
      query: 'tarkan kuzu kuzu',
    });
    expect(res.ok).toBe(true);
    expect(res.data?.playing).toBe(true);
    expect(tv.isAwake()).toBe(true);
    const start = tv.calls.find((c) => c.join(' ').includes('am start'));
    expect(start?.join(' ')).toContain(
      "am start -a android.intent.action.VIEW -d 'https://www.youtube.com/watch?v=NAHRpEqgcL4' com.google.android.youtube.tv"
    );
    expect(tv.calls.some((c) => c.includes('KEYCODE_DPAD_CENTER'))).toBe(true);
  });

  it("Spotify isteğinde Spotify aramasını, uygulama söylenmezse YouTube Music'i açar", async () => {
    const tv = fakeTv();
    const actions = makeActions(tv.execFile);
    const spotify = await actions.tvControl({
      action: 'music_play',
      app: 'spotify',
      query: 'sezen aksu',
    });
    expect(spotify.ok).toBe(true);
    expect(
      tv.calls.some((c) =>
        c.join(' ').includes("'spotify:search:sezen%20aksu' com.spotify.tv.android")
      )
    ).toBe(true);

    const music = await actions.tvControl({ action: 'music_play', query: 'tarkan' });
    expect(
      tv.calls.some((c) => c.join(' ').includes('https://music.youtube.com/watch?v=NAHRpEqgcL4'))
    ).toBe(true);
    expect(music.ok).toBe(true);
  });

  it("uygulamaları TV'de gerçekten kurulu paketlerle açar (Exxen, TOD, S Sport)", async () => {
    const tv = fakeTv();
    const actions = makeActions(tv.execFile);
    for (const [name, pkg] of [
      ["Exxen'i", 'com.exxen.android'],
      ['TOD uygulamasını', 'com.beonetv.tod'],
      ['S Sport', 'com.ssportplus.dice'],
    ] as const) {
      const res = await actions.tvControl({ action: 'open_app', app: name });
      expect(res.ok, name).toBe(true);
      expect(res.data?.package, name).toBe(pkg);
    }
    const missing = await actions.tvControl({ action: 'open_app', app: 'Olmayan Uygulama' });
    expect(missing.ok).toBe(false);
  });

  it('sesi hedef seviyeye kademeli ayarlar, tuşları tekrarlı basar ve kapatırken uyandırmaz', async () => {
    const tv = fakeTv();
    const actions = makeActions(tv.execFile);
    const vol = await actions.tvControl({ action: 'volume_set', level: 20 });
    expect(vol.ok).toBe(true);
    const volCall = tv.calls.find((c) => c.includes('KEYCODE_VOLUME_UP'));
    expect(volCall?.filter((a) => a === 'KEYCODE_VOLUME_UP')).toHaveLength(6);

    const off = await makeActions(fakeTv().execFile).tvControl({ action: 'power_off' });
    expect(off.ok).toBe(true);
    expect(off.data?.keycode).toBe('KEYCODE_SLEEP');
  });

  it('sesi durumuna bakarak kapatır/açar (iki kez kapatınca açmaz)', async () => {
    const tv = fakeTv();
    const actions = makeActions(tv.execFile);
    await actions.tvControl({ action: 'mute' });
    expect(tv.isMuted()).toBe(true);
    const again = await actions.tvControl({ action: 'mute' });
    expect(tv.isMuted()).toBe(true);
    expect(again.ok).toBe(true);
    await actions.tvControl({ action: 'unmute' });
    expect(tv.isMuted()).toBe(false);
  });

  it('bağlantı düşmüşse adb connect ile toparlar', async () => {
    let connected = false;
    const execFile = vi.fn<EcosystemExecFile>(async (_file, args) => {
      if (args[0] === 'connect') {
        connected = true;
        return { ok: true, stdout: `connected to ${TV}`, stderr: '', exitCode: 0 };
      }
      if (!connected)
        return { ok: false, stdout: '', stderr: `error: device '${TV}' not found`, exitCode: 1 };
      if (args.includes('get-state'))
        return { ok: true, stdout: 'device', stderr: '', exitCode: 0 };
      return { ok: true, stdout: '  mWakefulness=Awake', stderr: '', exitCode: 0 };
    });
    const res = await makeActions(execFile).tvControl({ action: 'pause' });
    expect(res.ok).toBe(true);
    expect(execFile).toHaveBeenCalledWith(ADB, ['connect', TV], expect.any(Object));
  });
});

describe('TV yardımcıları', () => {
  it('katalog takma adları ve medya oturumu ayrıştırma', () => {
    expect(resolveTvAppTarget('youtube music')?.packageName).toBe(
      'com.google.android.youtube.tvmusic'
    );
    expect(resolveTvAppTarget('YouTube')?.packageName).toBe('com.google.android.youtube.tv');
    expect(resolveTvAppTarget('beIN Sports')?.packageName).toBe('com.digiturk.iq.mobil');
    expect(
      readTvMediaSessionState(
        'package=a\nstate=PlaybackState {state=NONE(0)}\npackage=com.x\n state=PlaybackState {state=PLAYING(3)}',
        'com.x'
      )
    ).toBe('PLAYING');
    expect(toTvInputText("Kuzu Kuzu'yu ara; rm")).toBe('kuzu%skuzuyu%sara%srm');
  });
});

describe('TV hızlı yolu (LLM yok)', () => {
  it('YouTube, Spotify ve şarkı isteklerini doğru TV eylemine çevirir', () => {
    expect(matchTvMediaPlay('tv de youtube dan tarkan kuzu kuzu yu ac')).toEqual({
      action: 'tv_control',
      args: { action: 'youtube_play', query: 'tarkan kuzu kuzu' },
    });
    expect(matchTvMediaPlay('televizyonda spotify dan sezen aksu cal')).toEqual({
      action: 'tv_control',
      args: { action: 'music_play', app: 'spotify', query: 'sezen aksu' },
    });
    expect(matchTvMediaPlay('tv de tarkan sarkisi cal')).toEqual({
      action: 'tv_control',
      args: { action: 'music_play', app: 'youtube music', query: 'tarkan' },
    });
    expect(matchTvMediaPlay('tv yi ac')).toBeNull();
  });

  it('cümle bütününde doğru eylemi döndürür', () => {
    expect(
      matchFastPath({
        userText: "Hey Sovra, TV'de YouTube'dan Tarkan Kuzu Kuzu'yu aç",
        channel: 'mobile',
      })
    ).toEqual({
      kind: 'action_call',
      actionCall: {
        action: 'tv_control',
        args: { action: 'youtube_play', query: 'tarkan kuzu kuzu' },
      },
    });
    expect(matchFastPath({ userText: "TV'de Exxen aç", channel: 'mobile' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'tv_control', args: { action: 'open_app', app: 'Exxen' } },
    });
    expect(matchFastPath({ userText: "TV'yi kapat", channel: 'mobile' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'tv_control', args: { action: 'power_off' } },
    });
  });
});
