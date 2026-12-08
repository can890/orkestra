import { describe, expect, it } from 'vitest';
import {
  detectHeySovraCloseCommand,
  detectHeySovraInterruptCommand,
  detectHeySovraWake,
  normalizeTurkishWakeText,
} from './wake-word';

describe('detectHeySovraWake', () => {
  it.each([
    ['Hey Sovra', '', 'hey sovra'],
    ['HEY SOVRA!', '', 'hey sovra'],
    ['Hey Sovra, Can Seller AI projesinde testleri çalıştır', 'Can Seller AI projesinde testleri çalıştır', 'hey sovra'],
    ['Ey Sovra saat kaç', 'saat kaç', 'ey sovra'],
    ['He Sovra bir şeye bak', 'bir şeye bak', 'he sovra'],
    ['Hey sonra, son görev ne durumda?', 'son görev ne durumda?', 'hey sonra'],
    ['Ey sonra projeleri listele', 'projeleri listele', 'ey sonra'],
    ['Hey sofra, tv kontrol uygulamasını kontrol et', 'tv kontrol uygulamasını kontrol et', 'hey sofra'],
    ['Ey sofra orada mısın', 'orada mısın', 'ey sofra'],
    ['Hey sorva merhaba', 'merhaba', 'hey sorva'],
    ['Hey savra nasılsın', 'nasılsın', 'hey savra'],
    ['Hey sora bugünkü plan ne', 'bugünkü plan ne', 'hey sora'],
    ['Hey sobra, yeni görev aç', 'yeni görev aç', 'hey sobra'],
    ['Hey sevra durumu özetle', 'durumu özetle', 'hey sevra'],
    ['Hey sovre sesim geliyor mu', 'sesim geliyor mu', 'hey sovre'],
    ['Hey sovram bir dakika bak', 'bir dakika bak', 'hey sovram'],
    ['Hey suvra test yap', 'test yap', 'hey suvra'],
    ['Hey sova açıl', 'açıl', 'hey sova'],
    ['Merhaba Sovra, günaydın', 'günaydın', 'merhaba sovra'],
    ['Selam Sovra, projede hata var mı?', 'projede hata var mı?', 'selam sovra'],
    ['Şey, hey sovra, bana yardım et', 'bana yardım et', 'hey sovra'],
    ['HeySovra, hava nasıl', 'hava nasıl', 'heysovra'],
  ])('matches %j', (input, expectedCommand, expectedPhrase) => {
    const result = detectHeySovraWake(input);
    expect(result.matched).toBe(true);
    expect(result.commandText).toBe(expectedCommand);
    expect(result.matchedPhrase).toBe(expectedPhrase);
  });

  it('matches standalone leading "Sovra, ..." only when followed by at least 2 words', () => {
    expect(detectHeySovraWake('Sovra, testleri hemen çalıştır')).toEqual({
      matched: true,
      commandText: 'testleri hemen çalıştır',
      matchedPhrase: 'sovra',
    });
    expect(detectHeySovraWake('Sovra')).toEqual({ matched: false, commandText: '' });
    expect(detectHeySovraWake('Sovra nedir?')).toEqual({ matched: false, commandText: '' });
    expect(detectHeySovraWake('Ben bugün Sovra ile çalıştım')).toEqual({
      matched: false,
      commandText: '',
    });
  });

  it.each([
    '',
    '   ',
    'yarın sonra bakalım',
    'Yarın öğleden sonra toplantı var',
    'Akşam sofra hazır olsun',
    'Merhaba sonra görüşürüz',
    'Selam sofra kuruldu mu',
    'Buradan sonra devam edelim',
    'Hey, yarın görüşelim',
    'He sonra bakarız',
    'he sonra hallederiz',
    'He sofra hazır mı',
  ])('prevents false positives for %j', (input) => {
    expect(detectHeySovraWake(input)).toEqual({ matched: false, commandText: '' });
  });

  it('normalizes Turkish İ and I properly', () => {
    expect(normalizeTurkishWakeText('İSTANBUL IŞIK')).toBe('istanbul ışık');
  });
});

describe('detectHeySovraCloseCommand', () => {
  it.each([
    ['kapat', 'Tamamdır, konuşmayı kapattım.'],
    ['Tamam kapat', 'Tamamdır, konuşmayı kapattım.'],
    ['Hey Sovra kapat', 'Tamamdır, konuşmayı kapattım.'],
    ['konuşmayı bitireyim', 'Tamamdır, konuşmayı kapattım.'],
    ['Konuşmayı bitir lütfen', 'Tamamdır, konuşmayı kapattım.'],
    ['oturumu sonlandır', 'Tamamdır, konuşmayı kapattım.'],
    ['sohbeti kapatabilirsin', 'Tamamdır, konuşmayı kapattım.'],
    ['paneli kapat', 'Tamamdır, konuşmayı kapattım.'],
    ['görüşürüz', 'Görüşürüz, konuşmayı kapattım.'],
    ['Teşekkürler, hoşça kal', 'Görüşürüz, konuşmayı kapattım.'],
    ['şimdilik bu kadar', 'Tamamdır, konuşmayı kapattım.'],
    ['İyi geceler', 'İyi geceler, konuşmayı kapattım.'],
    ['close', 'Tamamdır, konuşmayı kapattım.'],
    ['end conversation', 'Tamamdır, konuşmayı kapattım.'],
  ])('matches close command %j', (input, expectedReply) => {
    const res = detectHeySovraCloseCommand(input);
    expect(res.matched).toBe(true);
    expect(res.reply).toBe(expectedReply);
  });

  it.each([
    '',
    '   ',
    'Orkestra projesindeki kapat butonunu düzelt',
    'CanSellerAI servisini kapat',
    'Bilgisayarı kapat',
    'Bunu kapatınca hata veriyor',
    'Tamam',
    'Teşekkürler',
    "İyi geceler yarın sabah 9'da hatırlat",
    'sus',
    'dur',
    'durdur',
    'yeter',
  ])('does not trigger false positive for %j', (input) => {
    expect(detectHeySovraCloseCommand(input)).toEqual({ matched: false, reply: '' });
  });
});

describe('detectHeySovraInterruptCommand', () => {
  it.each([
    'sus',
    'Sus artık',
    'Hey Sovra sus',
    'dur',
    'durdur',
    'Tamam dur lütfen',
    'yeter',
    'kes',
    'stop',
  ])('matches interrupt command %j without closing conversation', (input) => {
    expect(detectHeySovraInterruptCommand(input).matched).toBe(true);
    expect(detectHeySovraCloseCommand(input).matched).toBe(false);
  });

  it.each([
    '',
    'konuşmayı kapat',
    'oturumu bitir',
    'görüşürüz',
    'CanSellerAI durdu mu kontrol et',
    'Bu kadar yeter',
  ])('does not misclassify %j as interrupt', (input) => {
    expect(detectHeySovraInterruptCommand(input).matched).toBe(false);
  });
});
