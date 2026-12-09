import { describe, expect, it } from 'vitest';
import { matchFastPath } from './fast-path-router';

function tv(userText: string, opts: { tvMode?: boolean; names?: string[] } = {}) {
  const res = matchFastPath({
    userText,
    channel: 'mobile',
    tvMode: opts.tvMode ?? false,
    tvChannelNames: opts.names ?? [],
  });
  return res?.kind === 'action_call' ? res.actionCall : null;
}

describe('sesli TV kumandası (LLM yok)', () => {
  it('TV modunda kısa komutları kumanda tuşlarına çevirir', () => {
    const m = { tvMode: true };
    expect(tv('Durdur', m)?.args).toEqual({ action: 'pause' });
    expect(tv('devam et', m)?.args).toEqual({ action: 'play' });
    expect(tv('sesi biraz aç', m)?.args).toEqual({ action: 'volume_up', repeat: 3 });
    expect(tv('sesi çok kıs', m)?.args).toEqual({ action: 'volume_down', repeat: 10 });
    expect(tv('sesi 20 yap', m)?.args).toEqual({ action: 'volume_set', level: 20 });
    expect(tv('sustur', m)?.args).toEqual({ action: 'mute' });
    expect(tv('aşağı', m)?.args).toEqual({ action: 'down' });
    expect(tv('iki kere sağa', m)?.args).toEqual({ action: 'right', repeat: 2 });
    expect(tv('aşağı aşağı aşağı', m)?.args).toEqual({ action: 'down', repeat: 3 });
    expect(tv('tamam', m)?.args).toEqual({ action: 'ok' });
    expect(tv('geri dön', m)?.args).toEqual({ action: 'back' });
    expect(tv('ana ekrana dön', m)?.args).toEqual({ action: 'home' });
    expect(tv('sonraki', m)?.args).toEqual({ action: 'next' });
    expect(tv('ileri sar', m)?.args).toEqual({ action: 'fast_forward' });
    expect(tv("Netflix'i aç", m)?.args).toEqual({ action: 'open_app', app: 'Netflix' });
    expect(tv('ara Kurtlar Vadisi', m)?.args).toEqual({ action: 'search', query: 'kurtlar vadisi' });
    expect(tv("YouTube'dan Tarkan aç", m)?.args).toEqual({ action: 'youtube_play', query: 'tarkan' });
    expect(tv('normal tv ye geç', m)?.args).toEqual({ action: 'open_app', app: 'canlı tv' });
  });

  it('TV modu yokken yalnız TV anılınca veya kanal sözcüklerinde devreye girer', () => {
    expect(tv('durdur')).toBeNull();
    expect(tv('aşağı')).toBeNull();
    expect(tv("Televizyonun sesini biraz aç")?.args).toEqual({ action: 'volume_up', repeat: 3 });
    expect(tv("TV'yi durdur")?.args).toEqual({ action: 'pause' });
    expect(tv('5. kanalı aç')?.args).toEqual({ action: 'channel_number', level: 5 });
    expect(tv('kanal 12')?.args).toEqual({ action: 'channel_number', level: 12 });
    expect(tv('kanalı değiştir')?.args).toEqual({ action: 'channel_up' });
    expect(tv("ATV kanalını aç")?.args).toEqual({ action: 'channel', query: 'atv' });
    expect(tv('ATV kanalı 5')?.args).toEqual({ action: 'channel', query: 'atv', level: 5 });
    expect(tv('bugün hava nasıl', { tvMode: true })).toBeNull();
  });

  it('öğrenilmiş kanal adlarını tanır', () => {
    const names = ['atv', 'show tv'];
    expect(tv("ATV'yi aç", { names })?.args).toEqual({ action: 'channel', query: 'atv' });
    expect(tv("Canlı TV'ye geç, ATV'yi aç", { names })?.args).toEqual({ action: 'channel', query: 'atv' });
    expect(tv('Show TV aç', { names })?.args).toEqual({ action: 'channel', query: 'show tv' });
    expect(tv('ATV 7', { tvMode: true })?.args).toEqual({ action: 'channel', query: 'atv', level: 7 });
  });
});

describe('kanal adı öğrenme akışı', () => {
  it('TV bağlamında uygulama olmayan "X aç" kanal sayılır, sorulan numara tek sözcükle cevaplanır', () => {
    expect(tv("TV'den TRT1 aç")?.args).toEqual({ action: 'channel', query: 'trt1' });
    expect(tv('TRT 1 aç', { tvMode: true })?.args).toEqual({ action: 'channel', query: 'trt 1' });
    const answer = (userText: string) =>
      matchFastPath({ userText, channel: 'mobile', tvMode: true, tvPendingChannel: 'trt1' });
    expect(answer('1')).toEqual({ kind: 'action_call', actionCall: { action: 'tv_control', args: { action: 'channel', query: 'trt1', level: 1 } } });
    expect(answer('birinci kanal')).toEqual({ kind: 'action_call', actionCall: { action: 'tv_control', args: { action: 'channel', query: 'trt1', level: 1 } } });
    expect(answer('5. kanalda')).toEqual({ kind: 'action_call', actionCall: { action: 'tv_control', args: { action: 'channel', query: 'trt1', level: 5 } } });
    expect(tv("Netflix'i aç", { tvMode: true })?.args).toEqual({ action: 'open_app', app: 'Netflix' });
  });
});
