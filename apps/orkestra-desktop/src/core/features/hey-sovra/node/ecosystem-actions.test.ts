import { describe, expect, it, vi } from 'vitest';
import {
  HeySovraEcosystemActions,
  parseArpIpForMac,
  resolveTvAppTarget,
  type EcosystemExecFile,
} from './ecosystem-actions';
import type { HeySovraAtlasPort } from './hey-sovra-atlas';

function createFakeAtlasPort(): HeySovraAtlasPort {
  return {
    getContextSnapshot: vi.fn(async () => null),
    lookup: vi.fn(async () => ({ ok: true, source: 'atlas', content: '' })),
    invalidateCache: vi.fn(),
    writeNote: vi.fn(async () => ({
      ok: true,
      source: 'atlas kart',
      summary: 'Notunu Atlas hafızasına yeni kart olarak kaydettim.',
    })),
    addOpenItem: vi.fn(async () => ({
      ok: true,
      source: 'atlas konu ekle',
      summary: 'Madde eklendi.',
    })),
    closeOpenItem: vi.fn(async () => ({
      ok: true,
      source: 'atlas konu kapat',
      summary: 'K21 numaralı açık konuyu kapattım.',
    })),
    handoffStatus: vi.fn(async () => ({
      ok: true,
      source: 'atlas devam',
      summary: 'Bekleyen iş devri görünmüyor.',
    })),
    ruyaSearch: vi.fn(async () => ({
      ok: true,
      source: 'atlas ara + atlas-ruya',
      summary: 'Geçmiş sohbette Airwallex kararı bulundu.',
    })),
  };
}

function makeResponse(status: number, body = ''): Response {
  return new Response(body, { status });
}

describe('resolveTvAppTarget', () => {
  it('maps Turkish and English TV app names to Android TV packages', () => {
    expect(resolveTvAppTarget('YouTube')?.packageName).toBe('com.google.android.youtube.tv');
    expect(resolveTvAppTarget('Netflix')?.packageName).toBe('com.netflix.ninja');
    expect(resolveTvAppTarget('Amazon Prime')?.packageName).toBe(
      'com.amazon.amazonvideo.livingroom'
    );
    expect(resolveTvAppTarget('Disney+')?.packageName).toBe('com.disney.disneyplus');
    expect(resolveTvAppTarget('Spotify')?.packageName).toBe('com.spotify.tv.android');
    expect(resolveTvAppTarget('Exxen')?.packageName).toBe('com.exxen.android');
    expect(resolveTvAppTarget('TOD TV')?.packageName).toBe('com.beonetv.tod');
    expect(resolveTvAppTarget('beIN Connect')?.packageName).toBe('com.digiturk.iq.mobil');
    expect(resolveTvAppTarget('bilinmeyen-uygulama')).toBeNull();
  });
});

describe('HeySovraEcosystemActions — Atlas gating & delegation', () => {
  it('blocks all Atlas operations when atlasAccessEnabled is false', async () => {
    const atlas = createFakeAtlasPort();
    const actions = new HeySovraEcosystemActions({
      atlas,
      isAtlasAccessEnabled: () => false,
    });

    const note = await actions.atlasNote({ text: 'Fikir' });
    const add = await actions.atlasAddOpenItem({ text: 'Konu' });
    const close = await actions.atlasCloseOpenItem({ id: 'K21' });
    const handoff = await actions.atlasHandoffStatus({ mode: 'status' });
    const ruya = await actions.atlasRuyaSearch({ query: 'test' });

    for (const res of [note, add, close, handoff, ruya]) {
      expect(res.ok).toBe(false);
      expect(res.summary).toContain('kapalı');
    }
    expect(atlas.writeNote).not.toHaveBeenCalled();
    expect(atlas.addOpenItem).not.toHaveBeenCalled();
    expect(atlas.closeOpenItem).not.toHaveBeenCalled();
    expect(atlas.handoffStatus).not.toHaveBeenCalled();
    expect(atlas.ruyaSearch).not.toHaveBeenCalled();
  });

  it('delegates Atlas write and ruya search when enabled', async () => {
    const atlas = createFakeAtlasPort();
    const actions = new HeySovraEcosystemActions({
      atlas,
      isAtlasAccessEnabled: async () => true,
    });

    const note = await actions.atlasNote({ text: 'Yeni fikir', target: 'inbox' });
    expect(note.ok).toBe(true);
    expect(atlas.writeNote).toHaveBeenCalledWith({ text: 'Yeni fikir', target: 'inbox' });

    const ruya = await actions.atlasRuyaSearch({ query: 'Airwallex', provider: 'claude' });
    expect(ruya.ok).toBe(true);
    expect(ruya.summary).toContain('Airwallex');
  });
});

describe('HeySovraEcosystemActions — TV Kontrol', () => {
  it('controls TV via tv-kopru HTTP bridge first and supports health, wake, open_app, keys', async () => {
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/health')) return makeResponse(200, '{"ok":true}');
      if (url.endsWith('/health')) return makeResponse(200, 'ok');
      if (url.endsWith('/api/wake') && init?.method === 'POST') return makeResponse(200, 'ok');
      if (url.endsWith('/api/app') && init?.method === 'POST') return makeResponse(200, 'ok');
      if (url.endsWith('/api/key') && init?.method === 'POST') return makeResponse(200, 'ok');
      return makeResponse(404);
    });

    const actions = new HeySovraEcosystemActions({
      fetchFn,
      resolveBinary: () => null,
    });

    const health = await actions.tvControl({ action: 'health' });
    expect(health.ok).toBe(true);
    expect(health.summary).toContain('Televizyon açık');

    const wake = await actions.tvControl({ action: 'power_on' });
    expect(wake.ok).toBe(true);
    expect(wake.data?.via).toBe('tv-kopru');

    const app = await actions.tvControl({ action: 'open_app', app: 'YouTube' });
    expect(app.ok).toBe(true);
    expect(app.summary).toContain('YouTube');
    expect(app.data?.package).toBe('com.google.android.youtube.tv');

    const vol = await actions.tvControl({ action: 'volume_up' });
    expect(vol.ok).toBe(true);
    expect(vol.data?.keycode).toBe('KEYCODE_VOLUME_UP');
  });

  it('falls back to local ADB when bridges are unreachable and reports clean Turkish error if all fail', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => {
      throw new Error('ECONNREFUSED');
    });
    const execFile = vi.fn<EcosystemExecFile>(async () => ({
      ok: true,
      stdout: 'device\n',
      stderr: '',
      exitCode: 0,
    }));

    const actions = new HeySovraEcosystemActions({
      fetchFn,
      execFile,
      sleep: async () => {},
      resolveBinary: (name) => (name === 'adb' ? '/opt/homebrew/bin/adb' : null),
    });

    const health = await actions.tvControl({ action: 'health' });
    expect(health.ok).toBe(true);
    expect(health.data?.adb).toBe(true);

    const app = await actions.tvControl({ action: 'open_app', app: 'Netflix' });
    expect(app.ok).toBe(true);
    expect(app.data?.via).toBe('adb');
    expect(execFile).toHaveBeenCalledWith(
      '/opt/homebrew/bin/adb',
      [
        '-s',
        '192.168.1.169:5555',
        'shell',
        'monkey',
        '-p',
        'com.netflix.ninja',
        '-c',
        'android.intent.category.LEANBACK_LAUNCHER',
        '1',
      ],
      expect.any(Object)
    );

    const offlineActions = new HeySovraEcosystemActions({
      fetchFn,
      execFile: vi.fn<EcosystemExecFile>(async () => ({
        ok: false,
        stdout: '',
        stderr: 'offline',
        exitCode: 1,
      })),
      discoverTvIp: async () => null,
      sendTvWol: async () => false,
      resolveBinary: () => '/opt/homebrew/bin/adb',
    });
    const failed = await offlineActions.tvControl({ action: 'mute' });
    expect(failed.ok).toBe(false);
    expect(failed.summary).toContain('ulaşılamıyor');
  });

  it('auto-discovers updated TV IP on DHCP change and falls back to local WoL for power_on', async () => {
    expect(
      parseArpIpForMac(
        'oturma-odasi-tv-2.hgw.local (192.168.1.169) at 44:f:b4:f5:ff:4b on en0 ifscope [ethernet]\n',
        '44:0f:b4:f5:ff:4b'
      )
    ).toBe('192.168.1.169');

    const fetchFn = vi.fn<typeof fetch>(async () => {
      throw new Error('ECONNREFUSED');
    });
    const execFile = vi.fn<EcosystemExecFile>(async (_file, args) => {
      if (args[0] === 'connect') {
        return { ok: args[1] === '192.168.1.169:5555', stdout: 'connected', stderr: '', exitCode: 0 };
      }
      if (args[0] === '-s' && args[1] === '192.168.1.169:5555') {
        return { ok: true, stdout: 'device\n', stderr: '', exitCode: 0 };
      }
      return { ok: false, stdout: '', stderr: 'device offline', exitCode: 1 };
    });

    const autoActions = new HeySovraEcosystemActions({
      fetchFn,
      execFile,
      tvAdbTarget: '192.168.1.172:5555',
      discoverTvIp: async () => '192.168.1.169',
      resolveBinary: (name) => (name === 'adb' ? '/opt/homebrew/bin/adb' : null),
    });

    const health = await autoActions.tvControl({ action: 'health' });
    expect(health.ok).toBe(true);
    expect(health.data?.adb).toBe(true);
    expect(execFile).toHaveBeenCalledWith(
      '/opt/homebrew/bin/adb',
      ['-s', '192.168.1.169:5555', 'get-state'],
      expect.any(Object)
    );

    const sendTvWol = vi.fn(async () => true);
    const wolActions = new HeySovraEcosystemActions({
      fetchFn,
      execFile: vi.fn<EcosystemExecFile>(async () => ({
        ok: false,
        stdout: '',
        stderr: 'Connection refused',
        exitCode: 1,
      })),
      discoverTvIp: async () => null,
      sendTvWol,
      resolveBinary: (name) => (name === 'adb' ? '/opt/homebrew/bin/adb' : null),
    });

    const wake = await wolActions.tvControl({ action: 'power_on' });
    expect(wake.ok).toBe(true);
    expect(wake.data?.via).toBe('wol');
    expect(sendTvWol).toHaveBeenCalledWith('44:0f:b4:f5:ff:4b', expect.arrayContaining(['192.168.1.255']));
  });
});

describe('HeySovraEcosystemActions — Live Business & Huawei Cockpit', () => {
  it('runs read-only SSH vitals + DropNio probe on macOS and returns concise Turkish summary', async () => {
    const execFile = vi.fn<EcosystemExecFile>(async (file) => {
      if (file.endsWith('ssh')) {
        return {
          ok: true,
          stdout: [
            '/dev/nvme0n1p2 460G 190G 247G 44% /',
            '---MEM---',
            '6144/16384',
            '---SVC---',
            'cansellerai=active',
            'sovra-headless=active',
            'sovra-tunnel=active',
            'hermes-gateway=active',
            'tv-kopru=inactive',
            'merce-gflow-bridge=active',
          ].join('\n'),
          stderr: '',
          exitCode: 0,
        };
      }
      return { ok: false, stdout: '', stderr: '', exitCode: 1 };
    });

    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (String(input).startsWith('http://127.0.0.1:5100') && init?.method === 'HEAD') {
        return makeResponse(200);
      }
      return makeResponse(503);
    });

    const actions = new HeySovraEcosystemActions({
      platform: 'darwin',
      execFile,
      fetchFn,
      resolveBinary: (name) => (name === 'ssh' ? '/usr/bin/ssh' : null),
    });

    const res = await actions.systemCockpit('all');
    expect(res.ok).toBe(true);
    expect(res.summary).toContain('Huawei ayakta');
    expect(res.summary).toContain('disk yüzde 44');
    expect(res.summary).toContain('Can SellerAI');
    expect(res.summary).toContain('DropNio yerelde çalışıyor');
    expect(res.summary).toContain('TV Köprüsü');
    expect(execFile).toHaveBeenCalledWith(
      '/usr/bin/ssh',
      expect.arrayContaining(['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', 'huawei']),
      expect.objectContaining({ timeoutMs: 3_000 })
    );
  });

  it('uses local df/free/systemctl on Linux (Huawei) and supports targeted dropnio 405->GET fallback', async () => {
    const execFile = vi.fn<EcosystemExecFile>(async (file) => {
      if (file === 'df') {
        return { ok: true, stdout: 'Filesystem Size Used Avail Use% Mounted on\n/dev/root 460G 120G 310G 28% /\n', stderr: '', exitCode: 0 };
      }
      if (file === 'free') {
        return { ok: true, stdout: 'Mem: 16384 4096 10000 0 2000 12000\n', stderr: '', exitCode: 0 };
      }
      if (file === 'systemctl') {
        return {
          ok: false,
          stdout: 'active\nactive\nactive\nactive\ninactive\nactive\n',
          stderr: '',
          exitCode: 3,
        };
      }
      return { ok: false, stdout: '', stderr: '', exitCode: 1 };
    });

    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      if (init?.method === 'HEAD') return makeResponse(405);
      return makeResponse(200, 'ok');
    });

    const actions = new HeySovraEcosystemActions({
      platform: 'linux',
      execFile,
      fetchFn,
    });

    const huaweiRes = await actions.systemCockpit('huawei');
    expect(huaweiRes.ok).toBe(true);
    expect(huaweiRes.summary).toContain('disk yüzde 28');
    expect(huaweiRes.summary).toContain('4.0/16.0 GB');

    const dropnioRes = await actions.systemCockpit('dropnio');
    expect(dropnioRes.ok).toBe(true);
    expect(dropnioRes.summary).toContain('DropNio yerelde çalışıyor');

    const canRes = await actions.systemCockpit('cansellerai');
    expect(canRes.ok).toBe(true);
    expect(canRes.summary).toContain('Can SellerAI');
  });
});

describe('HeySovraEcosystemActions — Gmail, Calendar & Drive Triage', () => {
  it('runs read-only gmail CLI and handles sign-in errors without leaking auth URLs', async () => {
    const execFile = vi
      .fn<EcosystemExecFile>()
      .mockResolvedValueOnce({
        ok: true,
        stdout: '19a1 | Alice <alice@example.com> | Fatura onayı\n19a2 | Bob | Kargo bildirimi\n',
        stderr: '',
        exitCode: 0,
      })
      .mockResolvedValueOnce({
        ok: false,
        stdout: '',
        stderr: 'gmail: needs authentication (not signed in). https://accounts.google.com/secret-state',
        exitCode: 1,
      });

    const actions = new HeySovraEcosystemActions({
      execFile,
      resolveBinary: (name) => (name === 'gmail' ? '/usr/local/bin/gmail' : null),
    });

    const okRes = await actions.gmailTriage({ query: 'is:unread', limit: 5 });
    expect(okRes.ok).toBe(true);
    expect(okRes.summary).toContain('Fatura onayı');
    expect(execFile).toHaveBeenCalledWith(
      '/usr/local/bin/gmail',
      ['readonly', 'search', '--max', '5', '--', 'is:unread'],
      expect.any(Object)
    );

    const authRes = await actions.gmailTriage();
    expect(authRes.ok).toBe(false);
    expect(authRes.summary).toContain('Gmail oturumu');
    expect(authRes.summary).not.toContain('accounts.google.com');
  });

  it('searches Google Drive via rclone when remote exists and degrades gracefully when calendar/drive unconfigured', async () => {
    const execFile = vi.fn<EcosystemExecFile>(async (_file, args) => {
      if (args[0] === 'listremotes') {
        return { ok: true, stdout: 'gdrive:\nbackup:\n', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'lsf') {
        return { ok: true, stdout: 'Belgeler/Fatura-2026.pdf\n', stderr: '', exitCode: 0 };
      }
      return { ok: false, stdout: '', stderr: '', exitCode: 1 };
    });

    const actions = new HeySovraEcosystemActions({
      execFile,
      resolveBinary: (name) => (name === 'rclone' ? '/Users/selim/.local/bin/rclone' : null),
    });

    const driveRes = await actions.driveFind({ query: 'Fatura' });
    expect(driveRes.ok).toBe(true);
    expect(driveRes.summary).toContain('Fatura-2026.pdf');

    const calRes = await actions.calendarToday();
    expect(calRes.ok).toBe(false);
    expect(calRes.summary).toContain('takvim aracı');
  });
});

describe('HeySovraEcosystemActions — Google Flow Media Studio & Hermes Bridge', () => {
  it('generates free Nano Banana images and Flow Music via gflow-sessiz arg arrays', async () => {
    const execFile = vi.fn<EcosystemExecFile>(async (_file, args) => {
      if (args[0] === 'gorsel') {
        return { ok: true, stdout: '{"ok":true,"out":"/tmp/media/hey-sovra-1000.png"}', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'muzik') {
        return { ok: true, stdout: '{"ok":true,"output":"/tmp/media/sarki.wav"}', stderr: '', exitCode: 0 };
      }
      return { ok: true, stdout: '{"ok":true,"out":"/tmp/media/hey-sovra-1000.mp4"}', stderr: '', exitCode: 0 };
    });

    const actions = new HeySovraEcosystemActions({
      execFile,
      resolveBinary: (name) => (name === 'gflow-sessiz' ? '/Users/selim/.local/bin/gflow-sessiz' : null),
      mediaOutputDir: '/tmp/media',
      ensureDir: vi.fn(async () => {}),
      now: () => 1000,
    });

    const img = await actions.mediaGenerate({
      kind: 'image',
      prompt: 'İstanbul Boğazı gün batımı',
      aspect: '16:9',
    });
    expect(img.ok).toBe(true);
    expect(img.data?.model).toBe('nano2');
    expect(execFile).toHaveBeenCalledWith(
      '/Users/selim/.local/bin/gflow-sessiz',
      [
        'gorsel',
        '--model',
        'nano2',
        '--aspect',
        '16:9',
        '--out',
        '/tmp/media/hey-sovra-1000.png',
        '--json',
        '--',
        'İstanbul Boğazı gün batımı',
      ],
      expect.any(Object)
    );

    const music = await actions.mediaGenerate({
      kind: 'music',
      prompt: 'Sakin lo-fi enstrümantal',
      instrumental: true,
    });
    expect(music.ok).toBe(true);
    expect(execFile).toHaveBeenCalledWith(
      '/Users/selim/.local/bin/gflow-sessiz',
      [
        'muzik',
        '--style',
        'Sakin lo-fi enstrümantal',
        '--out-dir',
        '/tmp/media',
        '--json',
        '--instrumental',
      ],
      expect.any(Object)
    );
  });

  it('checks Hermes status read-only and forwards confirmed notes safely', async () => {
    const execFile = vi.fn<EcosystemExecFile>(async (file) => {
      if (file.endsWith('ssh')) {
        return {
          ok: true,
          stdout: 'hermes-gateway=active\nhuawei-nobetci=active\nDisk OK, tüm servisler sağlıklı\n',
          stderr: '',
          exitCode: 0,
        };
      }
      return { ok: true, stdout: 'Sent', stderr: '', exitCode: 0 };
    });

    const actions = new HeySovraEcosystemActions({
      platform: 'darwin',
      execFile,
      resolveBinary: (name) =>
        name === 'ssh' ? '/usr/bin/ssh' : name === 'hermes' ? '/Users/selim/.local/bin/hermes' : null,
    });

    const status = await actions.hermesBridge({ mode: 'status' });
    expect(status.ok).toBe(true);
    expect(status.summary).toContain('Hermes ağ geçidi aktif');
    expect(status.summary).toContain('Disk OK');

    const forwarded = await actions.hermesBridge({
      mode: 'forward_note',
      text: 'Akşam 8 de toplantı var',
    });
    expect(forwarded.ok).toBe(true);
    expect(execFile).toHaveBeenCalledWith(
      '/Users/selim/.local/bin/hermes',
      ['-z', 'Telegram ana kanalına şu kısa notu ilet: Akşam 8 de toplantı var'],
      expect.any(Object)
    );
  });
});
