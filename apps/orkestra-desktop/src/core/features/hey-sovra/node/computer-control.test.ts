import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildComputerTaskPrompt,
  HeySovraCommandHub,
  isDestructiveComputerGoal,
  type CommandHubConfirmationPayload,
} from './command-hub';
import {
  HeySovraDeviceActions,
  isShellSafeHttpsUrl,
  normalizeComputerTarget,
  parseFirstYoutubeVideoId,
} from './device-actions';
import { matchFastPath, matchYoutubePlay } from './fast-path-router';
import { SafetyConfirmationGate } from './safety-gate';

const YT_HTML = '..."videoId":"NAHRpEqgcL4","thumbnail":{}..."videoId":"zzzzzzzzzzz"...';

function fakeFetch(html: string) {
  return vi.fn(async () => new Response(html, { status: 200 })) as unknown as typeof fetch;
}

describe('sesli bilgisayar kontrolü yardımcıları', () => {
  it('hedef makineyi Türkçe ifadelerden çözer (varsayılan Mac)', () => {
    expect(normalizeComputerTarget("Huawei'den")).toBe('huawei');
    expect(normalizeComputerTarget('huaweide')).toBe('huawei');
    expect(normalizeComputerTarget('sunucuda')).toBe('huawei');
    expect(normalizeComputerTarget("Mac'ten")).toBe('mac');
    expect(normalizeComputerTarget('')).toBe('mac');
  });

  it('YouTube sonuç sayfasından ilk video kimliğini çıkarır', () => {
    expect(parseFirstYoutubeVideoId(YT_HTML)).toBe('NAHRpEqgcL4');
    expect(parseFirstYoutubeVideoId('<html>yok</html>')).toBeNull();
  });

  it('yalnız kabuk için güvenli https adreslerini kabul eder', () => {
    expect(isShellSafeHttpsUrl('https://www.youtube.com/watch?v=NAHRpEqgcL4&autoplay=1')).toBe(
      true
    );
    expect(isShellSafeHttpsUrl("https://x.com/a'; rm -rf ~")).toBe(false);
    expect(isShellSafeHttpsUrl('http://x.com')).toBe(false);
  });

  it('geri alınamaz bilgisayar hedeflerini onaya yönlendirir', () => {
    expect(isDestructiveComputerGoal('Masaüstündeki dosyaları sil')).toBe(true);
    expect(isDestructiveComputerGoal('Amazon’dan kulaklık satın al')).toBe(true);
    expect(isDestructiveComputerGoal("YaSel'i aç, kütüphaneden Matrix'i tam ekran oynat")).toBe(
      false
    );
  });

  it('Mac ve Huawei için doğru araçları anlatan yönerge üretir', () => {
    const mac = buildComputerTaskPrompt('mac', 'YaSel aç');
    expect(mac).toContain('orkestra-computer');
    expect(mac).toContain('open -a');
    const huawei = buildComputerTaskPrompt('huawei', 'Firefox aç');
    expect(huawei).toContain('ssh huawei');
    expect(huawei).toContain('WAYLAND_DISPLAY=wayland-0');
  });
});

describe('YouTube hızlı yolu (LLM yok)', () => {
  it('"Mac\'ten git YouTube\'a gir ... aç tam ekran yap" cümlesini çözer', () => {
    const res = matchFastPath({
      userText: "Mac'ten git YouTube'a gir, oradan Tarkan Kuzu Kuzu'yu aç, tam ekran yap",
      channel: 'mobile',
    });
    expect(res).toEqual({
      kind: 'action_call',
      actionCall: {
        action: 'youtube_play',
        args: { query: 'tarkan kuzu kuzu', target: 'mac', fullscreen: true },
      },
    });
  });

  it('Huawei hedefini ve video sözcüklerini ayıklar', () => {
    expect(matchYoutubePlay('huawei den youtube dan sezen aksu gidiyorum videosunu oynat')).toEqual(
      {
        action: 'youtube_play',
        args: { query: 'sezen aksu gidiyorum', target: 'huawei' },
      }
    );
  });

  it('açma fiili yoksa ya da yalnız "YouTube aç" ise karışmaz', () => {
    expect(matchYoutubePlay('youtube ne zaman kuruldu')).toBeNull();
    expect(matchYoutubePlay('youtube u ac')).toBeNull();
    expect(matchYoutubePlay('bugun hava nasil')).toBeNull();
    expect(matchYoutubePlay('tv de youtube ac')).toBeNull();
  });
});

describe('youtubePlay ve computer_task eylemleri', () => {
  const hubs: HeySovraCommandHub[] = [];
  afterEach(() => {
    for (const hub of hubs.splice(0)) hub.dispose?.();
  });

  it("Mac'te ilk videoyu Chrome köprüsüyle açar ve tam ekrana alır", async () => {
    vi.useFakeTimers();
    const runTool = vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] }));
    const actions = new HeySovraDeviceActions({
      platform: 'darwin',
      fetchFn: fakeFetch(YT_HTML),
      chromeBridge: { getStatus: async () => ({ enabled: true, connected: true }), runTool },
    });
    const pending = actions.youtubePlay({
      query: 'tarkan kuzu kuzu',
      target: 'mac',
      fullscreen: true,
    });
    await vi.advanceTimersByTimeAsync(3_500);
    const res = await pending;
    vi.useRealTimers();
    expect(res.ok).toBe(true);
    expect(runTool).toHaveBeenCalledWith('tab_create', {
      url: 'https://www.youtube.com/watch?v=NAHRpEqgcL4&autoplay=1',
      active: true,
    });
    expect(runTool).toHaveBeenCalledWith('press_key', { key: 'f' });
    expect(res.summary).toContain('tam ekran');
  });

  it("Huawei'de videoyu SSH ile masaüstü oturumunda Firefox'ta açar", async () => {
    const execFile = vi.fn(async () => ({ stdout: 'ok', stderr: '' }));
    const actions = new HeySovraDeviceActions({
      platform: 'darwin',
      execFile,
      fetchFn: fakeFetch(YT_HTML),
    });
    const res = await actions.youtubePlay({ query: 'sezen aksu', target: 'huawei' });
    expect(res.ok).toBe(true);
    const [file, args] = execFile.mock.calls[0] as unknown as [string, string[]];
    expect(file).toBe('ssh');
    expect(args).toContain('huawei');
    const script = args[args.length - 1] as string;
    expect(script).toContain('WAYLAND_DISPLAY=wayland-0');
    expect(script).toContain("'https://www.youtube.com/watch?v=NAHRpEqgcL4&autoplay=1'");
  });

  it('computer_task ajanı izin sormadan başlatır, yıkıcı hedefte onay ister', async () => {
    const dispatchFreeChat = vi.fn(async (input: { title: string }) => ({
      ok: true as const,
      task: {
        conversationId: 'c1',
        taskId: 't1',
        projectId: 'p-free',
        projectName: 'Serbest',
        taskTitle: input.title,
        agentPrompt: '',
        provider: 'claude',
      },
    }));
    const hub = new HeySovraCommandHub({
      ports: { listActiveChats: async () => [], dispatchFreeChat } as never,
      deviceActions: new HeySovraDeviceActions({ platform: 'darwin' }),
      safetyGate: new SafetyConfirmationGate<CommandHubConfirmationPayload>(),
    });
    hubs.push(hub);
    const ctx = { channel: 'mobile' as const, userText: '', projects: [] };

    const res = await hub.executeAction(
      {
        action: 'computer_task',
        args: { target: 'mac', goal: "YaSel'i aç, kütüphaneden Matrix filmini aç, tam ekran yap" },
      },
      ctx
    );
    expect(res.ok).toBe(true);
    expect(dispatchFreeChat).toHaveBeenCalledTimes(1);
    const arg = dispatchFreeChat.mock.calls[0]?.[0] as unknown as {
      title: string;
      prompt: string;
      permissionMode: string;
    };
    expect(arg.title.startsWith('Mac: ')).toBe(true);
    expect(arg.permissionMode).toBe('bypass');
    expect(arg.prompt).toContain('Matrix');

    const gated = await hub.executeAction(
      {
        action: 'computer_task',
        args: { target: 'mac', goal: 'İndirilenler klasörünü boşalt, hepsini sil' },
      },
      ctx
    );
    expect(gated.pendingConfirmation).toBeDefined();
    expect(dispatchFreeChat).toHaveBeenCalledTimes(1);
  });

  it("Huawei'de çalışan Sovra Mac görevini nazikçe reddeder", async () => {
    const dispatchFreeChat = vi.fn();
    const hub = new HeySovraCommandHub({
      ports: { listActiveChats: async () => [], dispatchFreeChat } as never,
      deviceActions: new HeySovraDeviceActions({ platform: 'linux' }),
      safetyGate: new SafetyConfirmationGate<CommandHubConfirmationPayload>(),
    });
    hubs.push(hub);
    const res = await hub.executeAction(
      { action: 'computer_task', args: { target: 'mac', goal: 'Safari aç' } },
      { channel: 'mobile', userText: '', projects: [] }
    );
    expect(res.ok).toBe(false);
    expect(dispatchFreeChat).not.toHaveBeenCalled();
  });
});
