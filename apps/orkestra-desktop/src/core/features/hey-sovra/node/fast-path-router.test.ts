import { describe, expect, it } from 'vitest';
import { matchFastPath } from './fast-path-router';

describe('fast-path-router (zero-LLM instant Turkish matcher)', () => {
  const fixedNow = () => new Date(2026, 11, 9, 14, 35, 0).getTime();

  it('answers time and date queries instantly in natural Turkish', () => {
    const t1 = matchFastPath({ userText: 'saat kaç', channel: 'desktop', now: fixedNow });
    expect(t1).toEqual({ kind: 'instant_reply', intent: 'chat', reply: 'Şu an saat 14:35.' });

    const t2 = matchFastPath({ userText: 'Hey Sovra, saat kaç oldu?', channel: 'mobile', now: fixedNow });
    expect(t2).toEqual({ kind: 'instant_reply', intent: 'chat', reply: 'Şu an saat 14:35.' });

    const d1 = matchFastPath({ userText: 'bugün ayın kaçı', channel: 'desktop', now: fixedNow });
    expect(d1?.kind).toBe('instant_reply');
    if (d1?.kind === 'instant_reply') {
      expect(d1.reply).toContain('9 Aralık 2026');
    }

    const d2 = matchFastPath({ userText: 'bugün günlerden ne', channel: 'mobile', now: fixedNow });
    expect(d2?.kind).toBe('instant_reply');
    if (d2?.kind === 'instant_reply') {
      expect(d2.reply).toContain('Çarşamba');
    }
  });

  it('answers simple Turkish greetings instantly without LLM', () => {
    for (const phrase of [
      'merhaba',
      'Selam!',
      'Günaydın',
      'İyi akşamlar',
      'İyi geceler',
      'nasılsın',
      'ne haber',
    ]) {
      const matched = matchFastPath({ userText: phrase, channel: 'desktop' });
      expect(matched?.kind, phrase).toBe('instant_reply');
    }
  });

  it('matches pending agent permission voice replies only when pendingPermissionsCount > 0', () => {
    expect(
      matchFastPath({ userText: 'izin ver', channel: 'desktop', pendingPermissionsCount: 0 })
    ).toBeNull();
    expect(
      matchFastPath({ userText: 'izin ver', channel: 'desktop', pendingPermissionsCount: 1 })
    ).toEqual({ kind: 'permission_decision', approved: true });
    expect(
      matchFastPath({ userText: 'onayla', channel: 'mobile', pendingPermissionsCount: 2 })
    ).toEqual({ kind: 'permission_decision', approved: true });
    expect(
      matchFastPath({ userText: 'reddet', channel: 'desktop', pendingPermissionsCount: 1 })
    ).toEqual({ kind: 'permission_decision', approved: false });
  });

  it('matches flashlight, TV control, volume and media commands deterministically', () => {
    expect(matchFastPath({ userText: 'feneri aç', channel: 'mobile' })).toEqual({
      kind: 'action_call',
      actionCall: {
        action: 'phone_action',
        args: { operation: 'device_control', setting: 'flashlight', value: 'on' },
      },
    });
    expect(matchFastPath({ userText: 'flaşı kapat', channel: 'mobile' })).toEqual({
      kind: 'action_call',
      actionCall: {
        action: 'phone_action',
        args: { operation: 'device_control', setting: 'flashlight', value: 'off' },
      },
    });

    expect(matchFastPath({ userText: 'sesi aç', channel: 'desktop' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'mac_media_volume', args: { control: 'up' } },
    });
    expect(matchFastPath({ userText: 'sesi kıs', channel: 'mobile' })).toEqual({
      kind: 'action_call',
      actionCall: {
        action: 'phone_action',
        args: { operation: 'device_control', setting: 'volume', value: 'down' },
      },
    });
    expect(matchFastPath({ userText: 'müziği durdur', channel: 'desktop' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'mac_media_volume', args: { control: 'play_pause' } },
    });
    expect(matchFastPath({ userText: 'müziği geç', channel: 'mobile' })).toEqual({
      kind: 'action_call',
      actionCall: {
        action: 'phone_action',
        args: { operation: 'device_control', setting: 'media', value: 'next' },
      },
    });

    expect(matchFastPath({ userText: "TV'yi aç", channel: 'desktop' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'tv_control', args: { action: 'power_on' } },
    });
    expect(matchFastPath({ userText: 'televizyonu kapat', channel: 'mobile' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'tv_control', args: { action: 'power_off' } },
    });
    expect(matchFastPath({ userText: "TV'de YouTube aç", channel: 'desktop' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'tv_control', args: { action: 'open_app', app: 'YouTube' } },
    });
    expect(matchFastPath({ userText: "TV'de Disney aç", channel: 'mobile' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'tv_control', args: { action: 'open_app', app: 'Disney+' } },
    });
    expect(matchFastPath({ userText: 'TV sesini kıs', channel: 'desktop' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'tv_control', args: { action: 'volume_down', repeat: 10 } },
    });
    expect(matchFastPath({ userText: "TV'yi duraklat", channel: 'desktop' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'tv_control', args: { action: 'pause' } },
    });
  });

  it('matches direct mobile app open, timer and alarm only on mobile channel', () => {
    expect(matchFastPath({ userText: "WhatsApp'ı aç", channel: 'mobile' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'phone_action', args: { operation: 'open_app', app: 'WhatsApp' } },
    });
    expect(matchFastPath({ userText: "Haritalar'ı aç", channel: 'mobile' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'phone_action', args: { operation: 'open_app', app: 'Google Maps' } },
    });
    expect(matchFastPath({ userText: "WhatsApp'ı aç", channel: 'desktop' })).toBeNull();

    expect(matchFastPath({ userText: '5 dakikalık zamanlayıcı kur', channel: 'mobile' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'phone_action', args: { operation: 'set_timer', minutes: 5 } },
    });
    expect(matchFastPath({ userText: '30 saniye sayaç kur', channel: 'mobile' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'phone_action', args: { operation: 'set_timer', seconds: 30 } },
    });
    expect(matchFastPath({ userText: "saat 07:30'a alarm kur", channel: 'mobile' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'phone_action', args: { operation: 'set_alarm', hour: 7, minute: 30 } },
    });
  });

  it('matches usage limits, active chats, live cockpit, and Atlas quick-capture', () => {
    expect(matchFastPath({ userText: 'limitlerim ne durumda', channel: 'desktop' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'get_usage_limits', args: {} },
    });
    expect(matchFastPath({ userText: 'hangi sohbetler çalışıyor', channel: 'desktop' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'list_active_chats', args: {} },
    });
    expect(matchFastPath({ userText: 'Huawei ne durumda', channel: 'mobile' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'system_cockpit', args: { target: 'huawei' } },
    });
    expect(matchFastPath({ userText: 'Can SellerAI ayakta mı', channel: 'desktop' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'system_cockpit', args: { target: 'cansellerai' } },
    });
    expect(matchFastPath({ userText: 'DropNio çalışıyor mu', channel: 'desktop' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'system_cockpit', args: { target: 'dropnio' } },
    });
    expect(matchFastPath({ userText: 'sistemler ne durumda', channel: 'desktop' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'system_cockpit', args: { target: 'all' } },
    });
    expect(
      matchFastPath({ userText: "Atlas'a not al: Prime yamasını kontrol et ve paylaş", channel: 'desktop' })
    ).toEqual({
      kind: 'action_call',
      actionCall: {
        action: 'atlas_note',
        args: { text: 'Prime yamasını kontrol et ve paylaş', target: 'card' },
      },
    });
  });

  it('skips fast-path when attachments, targetConversationId or project phrasing are present', () => {
    expect(
      matchFastPath({ userText: 'saat kaç', channel: 'desktop', hasAttachments: true })
    ).toBeNull();
    expect(
      matchFastPath({
        userText: 'saat kaç',
        channel: 'desktop',
        targetConversationId: 'conv-123',
      })
    ).toBeNull();
    expect(
      matchFastPath({
        userText: 'Orkestra projesinde sesi aç butonunu düzelt',
        channel: 'desktop',
      })
    ).toBeNull();
    expect(
      matchFastPath({
        userText: 'Can SellerAI kod test kontrol et',
        channel: 'desktop',
      })
    ).toBeNull();
    // İki tanınan komut artık birlikte ve sırayla çalışır.
    expect(
      matchFastPath({
        userText: "TV'yi aç ve feneri kapat",
        channel: 'mobile',
      })
    ).toEqual({
      kind: 'action_calls',
      actionCalls: [
        { action: 'tv_control', args: { action: 'power_on' } },
        {
          action: 'phone_action',
          args: { operation: 'device_control', setting: 'flashlight', value: 'off' },
        },
      ],
    });
  });
  it('answers everyday small talk with vocatives instantly without the LLM', () => {
    const reply = (userText: string) => matchFastPath({ userText, channel: 'mobile' });
    for (const text of [
      "N'aber kanka?",
      'Nasılsın kardeş?',
      'Ne yapıyorsun kanka?',
      'selam sovra nasılsın',
      'Hey Sovra, naber?',
    ]) {
      expect(reply(text)).toMatchObject({ kind: 'instant_reply', intent: 'chat' });
    }
    expect(reply('Adamsın lan kanka.')).toEqual({
      kind: 'instant_reply',
      intent: 'chat',
      reply: 'Eyvallah kanka, her zaman.',
    });
    expect(reply('Selamünaleyküm')).toMatchObject({ reply: 'Aleykümselam kanka! Ne yapalım?' });
  });

  it('treats a bare vocative or presence check as "I am listening" and asks to relisten', () => {
    for (const text of ['Kardeş,', 'Sonra', 'hey sonra.', 'Sovra?', 'Orada mısın kanka?']) {
      expect(matchFastPath({ userText: text, channel: 'mobile' })).toMatchObject({
        kind: 'instant_reply',
        intent: 'clarify',
      });
    }
  });

  it('does not swallow real requests that merely start with small talk words', () => {
    for (const text of [
      'selam televizyonu aç',
      'kanka bana biraz benimle alakalı bilgiler versene',
      'nasılsın diye sor annemi ara',
      'teşekkürler şimdi cansellerai projesine bak',
    ]) {
      const match = matchFastPath({ userText: text, channel: 'mobile' });
      expect(match?.kind === 'instant_reply' && match.reply.includes('kanka')).toBe(false);
    }
  });
  it('maps casual TV volume phrasings straight to the remote', () => {
    expect(matchFastPath({ userText: 'Televizyon sesini biraz kıssana.', channel: 'mobile' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'tv_control', args: { action: 'volume_down' } },
    });
    expect(matchFastPath({ userText: "TV'nin sesini biraz açsana", channel: 'mobile' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'tv_control', args: { action: 'volume_up' } },
    });
  });
  it('splits one sentence into several remote commands and runs them all', () => {
    expect(
      matchFastPath({
        userText: 'Videoyu devam ettir, biraz da sesini yükselt',
        channel: 'mobile',
        tvMode: true,
      })
    ).toEqual({
      kind: 'action_calls',
      actionCalls: [
        { action: 'tv_control', args: { action: 'play' } },
        { action: 'tv_control', args: { action: 'volume_up', repeat: 5 } },
      ],
    });
    // TV'den ilk parçada bahsedilince sonraki parçalar da TV'ye gider.
    const both = matchFastPath({ userText: 'Televizyonu aç ve sesini yükselt', channel: 'mobile' });
    expect(both?.kind).toBe('action_calls');
    if (both?.kind === 'action_calls') {
      expect(both.actionCalls.map((c) => c.args['action'])).toEqual(['power_on', 'volume_up']);
    }
  });

  it('leaves mixed statements and requests to the router instead of dropping a part', () => {
    expect(
      matchFastPath({
        userText: 'Şu an video devam etmiyor. Videoyu devam ettir. Biraz da sesini yükselt',
        channel: 'mobile',
        tvMode: true,
      })
    ).toBeNull();
  });

  it('turns TV volume up by noticeable steps', () => {
    expect(matchFastPath({ userText: 'Televizyonun sesini yükselt', channel: 'mobile' })).toEqual({
      kind: 'action_call',
      actionCall: { action: 'tv_control', args: { action: 'volume_up', repeat: 10 } },
    });
  });
});
