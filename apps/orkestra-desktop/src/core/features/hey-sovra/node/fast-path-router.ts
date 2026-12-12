import type { HeySovraChannel } from '@core/features/hey-sovra/api/contract';
import type { CommandHubActionCall } from './command-hub';
import { resolveTvAppTarget } from './ecosystem-actions';
import { detectPermissionVoiceReply } from './safety-gate';

export type FastPathMatchInput = {
  readonly userText: string;
  readonly channel: HeySovraChannel;
  readonly hasAttachments?: boolean;
  readonly targetConversationId?: string;
  readonly pendingPermissionsCount?: number;
  readonly now?: () => number;
  /** Son birkaç dakikada TV'ye komut verildiyse kısa komutlar ("durdur", "aşağı") TV'ye gider. */
  readonly tvMode?: boolean;
  /** Öğrenilmiş TV kanal adları ("atv", "show tv"…). */
  readonly tvChannelNames?: readonly string[];
  /** Numarası sorulan kanal adı (kullanıcı yalnız "1" / "birinci kanal" diyerek cevaplar). */
  readonly tvPendingChannel?: string;
};

export type FastPathMatch =
  | {
      readonly kind: 'instant_reply';
      readonly reply: string;
      /** `clarify`: yalın hitapta ("kanka", "Sovra") cevap sonrası mikrofon yeniden açılır. */
      readonly intent: 'chat' | 'clarify';
    }
  | {
      readonly kind: 'action_call';
      readonly actionCall: CommandHubActionCall;
    }
  | {
      /** Aynı cümlede birden fazla komut ("videoyu devam ettir, biraz da sesini aç"): sırayla çalışır. */
      readonly kind: 'action_calls';
      readonly actionCalls: readonly CommandHubActionCall[];
    }
  | {
      readonly kind: 'permission_decision';
      readonly approved: boolean;
    };

const PROJECT_OR_TASK_GUARD_RE =
  /\b(?:projesinde|projede|projesi|projesini|projeye|kod|kodu|kodunu|duzelt|ekle|test|testleri|olustur|gelistir|derle|commit|branch|git|dosya|fonksiyon)\b/;

const MULTI_PART_CONNECTOR_RE = /\b(?:ve|sonra|ardindan|bir de|ayrica)\b/;

const ATLAS_NOTE_PREFIX_RE =
  /^(?:(?:hey|ey|he|merhaba|selam)\s+sovra[\s,.:;!?-]*|sovra[\s,.:;!?-]*)?(?:atlas['’]?a\s+not\s+(?:al|ekle|kaydet|yaz)|atlas\s+not(?:u)?(?:\s+(?:al|ekle|kaydet|yaz))?)\s*[:,-]?\s+(.+)$/iu;

const TV_APP_ALIASES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:youtube|yutub|yutup)(?:\s*(?:u|i|yi|yu))?$/, 'YouTube'],
  [/^netflix(?:\s*(?:i|yi))?$/, 'Netflix'],
  [/^spotify(?:\s*(?:i|yi))?$/, 'Spotify'],
  [/^(?:prime|amazon prime|prime video)(?:\s*(?:i|yi|yu))?$/, 'Prime Video'],
  [/^(?:disney|disney plus|disney\+)(?:\s*(?:i|yi))?$/, 'Disney+'],
  [/^exxen(?:\s*(?:i|yi))?$/, 'Exxen'],
  [/^tod(?:\s*(?:u|i|yi))?$/, 'TOD'],
  [/^(?:bein|bein connect|bein sports)(?:\s*(?:i|yi))?$/, 'beIN Connect'],
];

const MOBILE_APP_ALIASES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:whatsapp|vatsap|watsap)(?:\s*(?:i|yi|a))?$/, 'WhatsApp'],
  [/^(?:instagram|insta)(?:\s*(?:i|yi))?$/, 'Instagram'],
  [/^spotify(?:\s*(?:i|yi))?$/, 'Spotify'],
  [/^(?:youtube|yutub|yutup)(?:\s*(?:u|i|yi|yu))?$/, 'YouTube'],
  [/^(?:haritalar|haritalari|harita|google maps|maps)(?:\s*(?:i|yi))?$/, 'Google Maps'],
  [/^telegram(?:\s*(?:i|yi))?$/, 'Telegram'],
];

function foldTurkish(raw: string): string {
  return raw
    .replace(/İ/g, 'i')
    .replace(/I/g, 'i')
    .toLocaleLowerCase('tr-TR')
    .replace(/ı/g, 'i')
    .replace(/ç/g, 'c')
    .replace(/ğ/g, 'g')
    .replace(/ö/g, 'o')
    .replace(/ş/g, 's')
    .replace(/ü/g, 'u')
    .replace(/\u0307/g, '')
    .replace(/(?:^|\s)[−-](?=\d+\s*(?:derece|c\b))/g, ' eksi ')
    .replace(/[^a-z0-9\s:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripVocativePrefix(folded: string): string {
  return folded
    .replace(/^(?:hey|ey|he|merhaba|selam)\s+sovra\b\s*/, '')
    .replace(/^sovra\b\s*/, '')
    .trim();
}

function formatCurrentTimeTr(timestampMs: number): string {
  const date = new Date(timestampMs);
  const formatted = new Intl.DateTimeFormat('tr-TR', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
  return `Şu an saat ${formatted}.`;
}

function formatCurrentDateTr(timestampMs: number): string {
  const date = new Date(timestampMs);
  const formatted = new Intl.DateTimeFormat('tr-TR', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    weekday: 'long',
  }).format(date);
  return `Bugün ${formatted}.`;
}

// Cümlenin başına/sonuna eklenen hitap ve dolgu sözcükleri ("kanka", "kardeşim", "lan", "Sovra").
// "sonra" ve "sovran" uyandırma kelimesinin sık yanlış duyulan hâlleridir.
const VOCATIVE_WORDS = new Set([
  'hey', 'ey', 'he', 'sovra', 'sonra', 'sovran', 'kanka', 'kankam', 'kanki', 'kardes', 'kardesim',
  'abi', 'abim', 'lan', 'ya', 'yaa', 'be', 'dostum', 'reis', 'moruk', 'aga', 'canim', 'hocam',
  'birader', 'kuzum', 'bak', 'baksana',
]);

const GREETING_WORDS_RE = /^(?:merhaba|merhabalar|selam|selamlar|slm|selamun aleykum|selamunaleykum|sa|gunaydin|iyi aksamlar|iyi geceler|tunaydin)$/;

const HOW_ARE_YOU_RE =
  /^(?:nasilsin|nasilsiniz|naber|n aber|nbr|ne haber|ne var ne yok|iyi misin|nasil gidiyor|keyifler nasil|keyfin nasil|naptin|napiyorsun|n apiyorsun|napiyon|n apiyon|ne yapiyorsun|ne yapiyon|ne yapiyosun|ne ile mesgulsun|nasil gidiyor isler|isler nasil)$/;

const THANKS_RE =
  /^(?:sagol|sag ol|sagolasin|sag olasin|tesekkurler|tesekkur ederim|cok tesekkurler|cok sagol|eyvallah|adamsin|helal|helal olsun|harikasin|supersin|super|cok iyi|eline saglik|ellerine saglik|aferin|bravo|tamamdir sagol|tamam sagol)$/;

const PRESENCE_RE =
  /^(?:orda misin|orada misin|burda misin|burada misin|dinliyor musun|beni duyuyor musun|duyuyor musun|uyanik misin|bekliyor musun)$/;

function stripVocatives(folded: string): { core: string; stripped: boolean } {
  const words = folded.split(' ').filter(Boolean);
  let start = 0;
  let end = words.length;
  while (start < end && VOCATIVE_WORDS.has(words[start]!)) start += 1;
  while (end > start && VOCATIVE_WORDS.has(words[end - 1]!)) end -= 1;
  return { core: words.slice(start, end).join(' '), stripped: start > 0 || end < words.length };
}

/**
 * Selam, hal hatır, teşekkür ve yalın hitap gibi kısa sohbetleri yapay zekâya hiç gitmeden
 * (0 ms) yanıtlar. Yalnızca cümlenin tamamı bu kalıplardan oluşuyorsa eşleşir.
 */
function matchSmallTalk(foldedFull: string): { reply: string; intent: 'chat' | 'clarify' } | null {
  if (foldedFull.split(' ').length > 8) return null;
  const { core } = stripVocatives(foldedFull);

  // Yalın hitap: "Kanka", "Sovra", "Hey sonra", "Kardeş," → dinlediğini söyle ve mikrofonu yeniden aç.
  if (!core) {
    return { reply: 'Efendim kanka, dinliyorum.', intent: 'clarify' };
  }
  if (PRESENCE_RE.test(core)) {
    return { reply: 'Buradayım kanka, dinliyorum.', intent: 'clarify' };
  }

  // "Selam", "selam nasılsın", "günaydın kanka ne yapıyorsun"
  const greetingMatch = core.match(
    /^(merhaba|merhabalar|selam|selamlar|slm|selamun aleykum|selamunaleykum|sa|gunaydin|iyi aksamlar|iyi geceler|tunaydin)(?:\s+(.+))?$/
  );
  const greetingWord = greetingMatch?.[1] ?? null;
  const rest = greetingMatch ? stripVocatives(greetingMatch[2] ?? '').core : core;

  if (rest && HOW_ARE_YOU_RE.test(rest)) {
    if (greetingWord === 'gunaydin') return { reply: 'Günaydın kanka, iyiyim! Sen nasılsın?', intent: 'chat' };
    return { reply: 'İyidir kanka, buradayım. Sen nasılsın, ne yapalım?', intent: 'chat' };
  }
  if (!rest && greetingWord && GREETING_WORDS_RE.test(greetingWord)) {
    switch (greetingWord) {
      case 'gunaydin':
        return { reply: 'Günaydın kanka! Bugün neye bakalım?', intent: 'chat' };
      case 'iyi aksamlar':
        return { reply: 'İyi akşamlar kanka! Ne yapalım?', intent: 'chat' };
      case 'iyi geceler':
        return { reply: 'İyi geceler kanka! Bir şey lazım olursa buradayım.', intent: 'chat' };
      case 'selamun aleykum':
      case 'selamunaleykum':
      case 'sa':
        return { reply: 'Aleykümselam kanka! Ne yapalım?', intent: 'chat' };
      default:
        return { reply: 'Selam kanka! Ne yapalım?', intent: 'chat' };
    }
  }
  if (!greetingWord && THANKS_RE.test(core)) {
    return { reply: 'Eyvallah kanka, her zaman.', intent: 'chat' };
  }
  return null;
}

const VACUUM_FILLERS = new Set([
  'kanka', 'kankam', 'lutfen', 'hemen', 'bi', 'bir', 'simdi', 'hadi', 'ya', 'su', 'benim',
  'akilli', 'evdeki', 'misin', 'musun', 'musunuz', 'misiniz', 'acaba', 'biraz', 'artik', 'geri',
]);

function vacuumCall(action: string, extra: Record<string, unknown> = {}): CommandHubActionCall {
  return { action: 'vacuum_control', args: { action, ...extra } };
}

function smartHomeCall(
  target: string,
  action: string,
  extra: Record<string, unknown> = {}
): CommandHubActionCall {
  return { action: 'smart_home_control', args: { target, action, ...extra } };
}

/**
 * Evdeki akıllı cihazlara (hava temizleyici, kedi tuvaleti, mama kabı, Samsung buzdolabı,
 * Haier çamaşır/kurutma, Beko bulaşık) yönelik Türkçe sesli komutları (<5 ms) yakalar.
 */
export function matchSmartHomeAction(rawCmd: string): FastPathMatch | null {
  const words = rawCmd.split(' ').filter(Boolean);
  if (words.length === 0 || words.length > 14) return null;
  // Olumsuz bir istek hiçbir zaman cihaz komutuna dönüşmesin.
  if (/\b(?:acma|kapatma|durdurma|duraklatma|baslatma|calistirma|bosaltma|dondurme|iptal etme)\b/.test(rawCmd)) return null;

  // 0. Genel akıllı ev özeti ("evdeki cihazlar ne durumda", "akıllı ev ne durumda")
  const hasAllDeepCue =
    /\b(?:detay\w*|gecmis\w*|bakim\w*|istatistik\w*|enerji\w*|elektrik\w*|watt|kwh|su\s+harca\w*|tuketim\w*|sahne\w*|senaryo\w*|ariza\w*|hata\w*)\b/.test(
      rawCmd
    );
  if (
    !hasAllDeepCue &&
    /\b(?:evdeki\s+(?:akilli\s+)?cihazlar|akilli\s+(?:ev|cihazlar)|tum\s+cihazlar)\b/.test(rawCmd) &&
    /\b(?:ne\s+durumda|durum\w*|nasil|ozet\w*)\b/.test(rawCmd)
  ) {
    return { kind: 'action_call', actionCall: smartHomeCall('all', 'home_status') };
  }

  // 1. Xiaomi Hava Temizleyici
  const hasAirPurifier =
    /\b(?:hava\s+temizley\w*|hava\s+temizle\w*|purifier|air\s+purifier)\b/.test(rawCmd);
  const hasAirQualityQuery =
    /\b(?:hava\s+kalite\w*|odanin\s+havasi|evin\s+havasi|pm\s*2\s*5|odada\s+nem|nem\s+kac|nem\s+orani)\b/.test(
      rawCmd
    );
  if (hasAirPurifier || hasAirQualityQuery) {
    const isQuestion = /\b(?:mi|mu|misin|musun|kac|ne\s+durumda|durumu|nasil|var\s+mi|ne\s+kadar|hangi)\b/.test(
      rawCmd
    );
    const hasAirDeepQuery =
      /\b(?:detay\w*|bakim\w*|filtre\w*|kac\s+gun|kac\s+saat|omr\w*|devir\w*|rpm|motor\w*|ariza\w*|hata\w*|sifirla\w*|reset\w*)\b/.test(
        rawCmd
      );
    if (hasAirDeepQuery) return null;

    // Çocuk kilidi aç/kapat
    if (/\bcocuk\s+kilid\w*\b/.test(rawCmd)) {
      if (isQuestion) return null;
      if (/\b(?:kapat\w*|kaldir\w*|devre\s+disi|coz\w*)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('air_purifier', 'set_child_lock', { enabled: false }),
        };
      }
      if (/\b(?:ac\b|acsana|acar|etkinlestir\w*|kilitle\w*|aktif\w*)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('air_purifier', 'set_child_lock', { enabled: true }),
        };
      }
      return null;
    }

    // Ekran / LED parlaklığı (off / dim / bright)
    if (/\b(?:ekran\w*|isig\w*|isik\w*|led\w*|gosterge\w*)\b/.test(rawCmd)) {
      if (isQuestion) return null;
      if (/\b(?:kapat\w*|sondur\w*)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('air_purifier', 'set_display', { displayLevel: 'off' }),
        };
      }
      if (/\b(?:kis\w*|azalt\w*|los|dusuk|yarim|gece)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('air_purifier', 'set_display', { displayLevel: 'dim' }),
        };
      }
      if (/\b(?:ac\b|acsana|acar|parlak|yuksek|tam)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('air_purifier', 'set_display', { displayLevel: 'bright' }),
        };
      }
      return null;
    }

    // Bip / uyarı sesi
    if (/\b(?:bip\w*|uyari\s+ses\w*|sesini|sesi)\b/.test(rawCmd) && !/\b(?:fan|hiz|mod)\b/.test(rawCmd)) {
      if (isQuestion) return null;
      if (/\b(?:kapat\w*|sustur\w*|kes\b)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('air_purifier', 'set_sound', { enabled: false }),
        };
      }
      if (/\b(?:ac\b|acsana|acar|etkinlestir\w*)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('air_purifier', 'set_sound', { enabled: true }),
        };
      }
      return null;
    }

    // Sayısal manuel fan kademesi (0-14)
    const fanNumMatch = rawCmd.match(/\b(\d{1,2})\b/);
    if (
      fanNumMatch?.[1] &&
      /\b(?:seviye\w*|kademe\w*|hiz\w*|fan\w*)\b/.test(rawCmd) &&
      /\b(?:yap|ayarla\w*|al|getir\w*|olsun|cek|cikar\w*|indir\w*)\b/.test(rawCmd) &&
      !isQuestion
    ) {
      const fanSpeed = Number(fanNumMatch[1]);
      if (Number.isInteger(fanSpeed) && fanSpeed >= 0 && fanSpeed <= 14) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('air_purifier', 'set_fan_level', { fanSpeed }),
        };
      }
    }

    if (
      hasAirQualityQuery ||
      /\b(?:ne\s+durumda|durumu|kalite\w*|nasil|kac|nem|sicaklik)\b/.test(rawCmd)
    ) {
      return { kind: 'action_call', actionCall: smartHomeCall('air_purifier', 'status') };
    }
    if (/\b(?:gece|uyku|sessiz)\b/.test(rawCmd)) {
      return {
        kind: 'action_call',
        actionCall: smartHomeCall('air_purifier', 'set_mode', { mode: 'sleep' }),
      };
    }
    if (/\b(?:otomatik|oto|auto)\b/.test(rawCmd)) {
      return {
        kind: 'action_call',
        actionCall: smartHomeCall('air_purifier', 'set_mode', { mode: 'auto' }),
      };
    }
    if (/\b(?:turbo|favori|maksimum|max|en\s+yuksek)\b/.test(rawCmd)) {
      return {
        kind: 'action_call',
        actionCall: smartHomeCall('air_purifier', 'set_mode', { mode: 'favorite' }),
      };
    }
    if (/\b(?:hiz\w*|fan\w*|yukselt\w*|arttir\w*|azalt\w*|dusur\w*)\b/.test(rawCmd)) {
      if (/\b(?:yuksek|artir\w*|arttir\w*|yukselt\w*)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('air_purifier', 'set_fan', { fanLevel: 'high' }),
        };
      }
      if (/\b(?:dusuk|azalt\w*|dusur\w*|kis\w*)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('air_purifier', 'set_fan', { fanLevel: 'low' }),
        };
      }
      if (/\b(?:orta|normal)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('air_purifier', 'set_fan', { fanLevel: 'medium' }),
        };
      }
    }
    if (/\b(?:kapat\w*|durdur\w*|dur\b)\b/.test(rawCmd)) {
      return { kind: 'action_call', actionCall: smartHomeCall('air_purifier', 'turn_off') };
    }
    if (/\b(?:ac\b|acsana|acar|calistir\w*|baslat\w*)\b/.test(rawCmd)) {
      return { kind: 'action_call', actionCall: smartHomeCall('air_purifier', 'turn_on') };
    }
  }

  // 2. Akıllı Kedi Tuvaleti (Smart Life)
  if (/\b(?:kedi\s+tuvalet\w*|kum\s+kab\w*|kedi\s+kum\w*|tuvalet\s+kab\w*)\b/.test(rawCmd)) {
    const isLitterQuestion = /\b(?:mi|mu|misin|musun|kac|ne\s+zaman|ne\s+kadar|nasil|hangi|en\s+son)\b/.test(
      rawCmd
    );
    // Kilo, ziyaret geçmişi, süre, arıza, bakım veya ayar sorgularını Hydrogen'e bırak (inspect/history).
    if (
      /\b(?:en\s+son|gecmis\w*|tarih\w*|ne\s+zaman|kilo\w*|agirlik\w*|tart\w*|ne\s+kadar\s+kal\w*|sure\w*|detay\w*|ariza\w*|hata\w*|sensor\w*|motor\w*|filtre\w*|bakim\w*|bugun\s+kac|kac\s+kez|kac\s+kere|kac\s+defa)\b/.test(
        rawCmd
      )
    ) {
      return null;
    }
    // Otomatik temizlik aç/kapat
    if (/\botomatik\s+temiz\w*\b/.test(rawCmd)) {
      if (isLitterQuestion) return null;
      if (/\b(?:kapat\w*|devre\s+disi|durdur\w*)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('cat_litter_box', 'set_auto_clean', { enabled: false }),
        };
      }
      if (/\b(?:ac\b|acsana|acar|etkinlestir\w*|aktif\w*)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('cat_litter_box', 'set_auto_clean', { enabled: true }),
        };
      }
      return null;
    }
    // Temizleme gecikmesi (0-600 sn)
    if (/\b(?:gecikme\w*|bekleme\s+sure\w*)\b/.test(rawCmd)) {
      if (isLitterQuestion) return null;
      const delayMatch = rawCmd.match(/\b(\d{1,3})\s*(dakika|dk|saniye|sn)\b/);
      if (delayMatch?.[1] && delayMatch[2] && /\b(?:yap|ayarla\w*|olsun|cek|al|getir\w*)\b/.test(rawCmd)) {
        const rawVal = Number(delayMatch[1]);
        const delaySeconds = delayMatch[2].startsWith('d') ? rawVal * 60 : rawVal;
        if (Number.isInteger(delaySeconds) && delaySeconds >= 0 && delaySeconds <= 600) {
          return {
            kind: 'action_call',
            actionCall: smartHomeCall('cat_litter_box', 'set_delay', { delaySeconds }),
          };
        }
      }
      return null;
    }
    // Işık / LED aç/kapat
    if (/\b(?:isig\w*|isik\w*|led\w*|lamba\w*)\b/.test(rawCmd)) {
      if (isLitterQuestion) return null;
      if (/\b(?:kapat\w*|sondur\w*)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('cat_litter_box', 'set_light', { enabled: false }),
        };
      }
      if (/\b(?:ac\b|acsana|acar|yak\w*)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('cat_litter_box', 'set_light', { enabled: true }),
        };
      }
      return null;
    }
    // Uyku / bekleme modu
    if (/\b(?:uyku\s+mod\w*|gece\s+mod\w*|sessiz\s+mod\w*)\b/.test(rawCmd) && !isLitterQuestion) {
      return {
        kind: 'action_call',
        actionCall: smartHomeCall('cat_litter_box', 'set_mode', { mode: 'sleep' }),
      };
    }
    if (/\b(?:bekleme\s+mod\w*|normal\s+mod\w*|standby)\b/.test(rawCmd) && !isLitterQuestion) {
      return {
        kind: 'action_call',
        actionCall: smartHomeCall('cat_litter_box', 'set_mode', { mode: 'standby' }),
      };
    }
    if (/\b(?:temizleme|temizlendi|calisiyor|temizliyor|temizledi|dolu|durum\w*|ne\s+durumda)\b/.test(rawCmd)) {
      return { kind: 'action_call', actionCall: smartHomeCall('cat_litter_box', 'status') };
    }
    if (/\b(?:bosalt\w*|dok\w*)\b/.test(rawCmd)) {
      return { kind: 'action_call', actionCall: smartHomeCall('cat_litter_box', 'empty') };
    }
    if (/\b(?:uv|steril\w*|koku\w*|deodor\w*|sprey\w*|ferahlat\w*)\b/.test(rawCmd) && !isLitterQuestion) {
      return { kind: 'action_call', actionCall: smartHomeCall('cat_litter_box', 'deodorize') };
    }
    if (/\b(?:temizle|temizlesene|calistir|baslat|dondur)\b/.test(rawCmd)) {
      return { kind: 'action_call', actionCall: smartHomeCall('cat_litter_box', 'clean') };
    }
    if (!isLitterQuestion && /\b(?:kapat\w*|durdur\w*)\b/.test(rawCmd)) {
      return { kind: 'action_call', actionCall: smartHomeCall('cat_litter_box', 'turn_off') };
    }
    if (!isLitterQuestion && /\b(?:ac\b|acsana|acar)\b/.test(rawCmd)) {
      return { kind: 'action_call', actionCall: smartHomeCall('cat_litter_box', 'turn_on') };
    }
    if (/\b(?:ne\s+durumda|durum\w*|dolu\s+mu|beklemede|calisiyor)\b/.test(rawCmd)) {
      return { kind: 'action_call', actionCall: smartHomeCall('cat_litter_box', 'status') };
    }
  }

  // 3. Akıllı mama kabı. Soru, geçmiş zaman ve olumsuz ifadeler besleme isteği değildir.
  const namedPet = /\b(?:dobby|dobbi|dobi|doby)(?:yi|ye)?\b/.test(rawCmd);
  if (/\bmama\w*\b/.test(rawCmd) || (namedPet && /\bbesle\w*\b/.test(rawCmd)) ||
      /\bkedi\w*\s+besle\w*\b/.test(rawCmd)) {
    const askStatus = /\b(?:ne\s+durumda|durum\w*|var\s+mi|bitti\s+mi|ne\s+zaman|saat\s+kacta|kac|seviye\w*|kaldi|verd\w*|verildi\w*|beslendi\w*|ne\s+kadar|hazir|bagli|cevrimici|cevrimdisi)\b/.test(rawCmd);
    if (askStatus) return { kind: 'action_call', actionCall: smartHomeCall('pet_feeder', 'status') };
    if (/\b(?:verme\w*|besleme|dokme|koyma|vazgec|sakin|iptal|istemiyorum)\b/.test(rawCmd)) {
      return { kind: 'instant_reply', intent: 'chat', reply: 'Mama komutu göndermedim.' };
    }
    if (/\b(?:ver|versene|verir misin|dok|koy|besle|besler misin|beslesene)\b$/.test(rawCmd)) {
      const counts = rawCmd.match(/\b(?:\d+|sifir|bir|iki|uc|dort|bes|alti|yedi|sekiz|dokuz|on|yarim|bucuk|cift)\b/g) ?? [];
      if (counts.length > 1 || /\b(?:sonra|yarin|saat|aksam|sabah|her|zamanla|dakika|defa|kez|kere|gram|yarim|bucuk|cift)\b/.test(rawCmd)) {
        return { kind: 'instant_reply', intent: 'chat', reply: 'Tek seferlik besleme için porsiyon sayısını açıkça söyle. Mama verilmedi.' };
      }
      const amount = counts[0];
      const portions = amount === undefined ? undefined : /^\d+$/.test(amount) ? Number(amount)
        : ['sifir', 'bir', 'iki', 'uc', 'dort', 'bes', 'alti', 'yedi', 'sekiz', 'dokuz', 'on'].indexOf(amount);
      if (portions !== undefined && (portions < 1 || portions > 10)) {
        return { kind: 'instant_reply', intent: 'chat', reply: 'Bu porsiyon sayısı desteklenmiyor. Mama verilmedi.' };
      }
      return {
        kind: 'action_call',
        actionCall: smartHomeCall('pet_feeder', 'feed', {
          ...(portions !== undefined ? { portions } : {}),
          ...(namedPet ? { deviceName: 'Dobby' } : {}),
        }),
      };
    }
    if (/\bmama\s+kab\w*\b/.test(rawCmd)) {
      return { kind: 'action_call', actionCall: smartHomeCall('pet_feeder', 'status') };
    }
  }

  // 4. Samsung Buzdolabı (SmartThings)
  const hasFridge = /\b(?:buz\s*dolab\w*|dondurucu\w*|buzlu[kg]\w*|derin\s+dondurucu\w*)\b/.test(rawCmd);
  const hasRapidCool = /\bhizli\s+sogut\w*\b/.test(rawCmd);
  const hasRapidFreeze = /\bhizli\s+dondur\w*\b/.test(rawCmd);
  if (hasFridge || hasRapidCool || hasRapidFreeze) {
    const isFridgeQuestion = /\b(?:mi|mu|misin|musun|acik\s+mi|kapali\s+mi|kac|ne\s+kadar|ne\s+zaman|nasil|hangi|en\s+son|durum\w*|ne\s+durumda)\b/.test(
      rawCmd
    );
    // Kapı geçmişi, elektrik/watt tüketimi, detay, arıza, panel kilidi, Wi-Fi/yazılım sorularını Hydrogen'e bırak.
    if (
      /\b(?:en\s+son|gecmis\w*|ne\s+zaman|kac\s+kere|kac\s+kez|kac\s+defa|watt|elektrik\w*|kwh|guc\s+tuket\w*|tuketim\w*|detay\w*|ariza\w*|hata\w*|panel\s+kilid\w*|cocuk\s+kilid\w*|wifi|wi\s*fi|yazilim\w*|guncelleme\w*)\b/.test(
        rawCmd
      )
    ) {
      return null;
    }

    // Kendi kendine sağlık testi
    if (/\b(?:kendi\w*\s+test|tani\s+calistir|sistem\s+testi|self\s*check|saglik\s+testi)\b/.test(rawCmd)) {
      if (isFridgeQuestion) return null;
      return { kind: 'action_call', actionCall: smartHomeCall('refrigerator', 'self_check') };
    }

    // Tatil modu
    if (/\btatil\s+mod\w*\b/.test(rawCmd)) {
      if (isFridgeQuestion) return null;
      if (/\b(?:kapat\w*|iptal|durdur\w*|cik\w*)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('refrigerator', 'set_vacation_mode', { enabled: false }),
        };
      }
      if (/\b(?:ac\b|acsana|acar|baslat\w*|etkinlestir\w*|al|gec\w*)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('refrigerator', 'set_vacation_mode', { enabled: true }),
        };
      }
      return null;
    }

    // İç / gece / kademeli aydınlatma
    if (/\b(?:gece\s+(?:isig\w*|aydinlatma\w*)|kademeli\s+(?:isig\w*|isik|aydinlatma\w*)|ic\s+(?:isig\w*|isik|aydinlatma\w*)|isig\w*|isik|aydinlatma\w*|lamba\w*)\b/.test(rawCmd)) {
      if (isFridgeQuestion) return null;
      const isNight = /\bgece\b/.test(rawCmd);
      const isGradual = /\bkademeli\b/.test(rawCmd);
      const lightSetting = isNight ? 'night' : isGradual ? 'gradual' : 'interior';
      if (!isNight && !isGradual) {
        if (/\b(?:dusuk|kis\w*|az)\b/.test(rawCmd)) {
          return {
            kind: 'action_call',
            actionCall: smartHomeCall('refrigerator', 'set_light', {
              lightSetting: 'interior',
              lightLevel: 'low',
            }),
          };
        }
        if (/\b(?:orta|normal)\b/.test(rawCmd)) {
          return {
            kind: 'action_call',
            actionCall: smartHomeCall('refrigerator', 'set_light', {
              lightSetting: 'interior',
              lightLevel: 'medium',
            }),
          };
        }
        if (/\b(?:yuksek|parlak|tam)\b/.test(rawCmd)) {
          return {
            kind: 'action_call',
            actionCall: smartHomeCall('refrigerator', 'set_light', {
              lightSetting: 'interior',
              lightLevel: 'high',
            }),
          };
        }
      }
      if (/\b(?:kapat\w*|sondur\w*)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('refrigerator', 'set_light', {
            lightSetting,
            enabled: false,
          }),
        };
      }
      if (/\b(?:ac\b|acsana|acar|yak\w*|etkinlestir\w*)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('refrigerator', 'set_light', {
            lightSetting,
            enabled: true,
          }),
        };
      }
      return null;
    }

    // Kapı alarmı aç/kapat veya ton 1-4
    if (/\bkapi\s+alarm\w*\b/.test(rawCmd)) {
      if (isFridgeQuestion) return null;
      const toneMatch = rawCmd.match(/\b([1-4])\b/);
      if (toneMatch?.[1] && /\b(?:ton\w*|ses\w*|yap|ayarla\w*|sec\w*|al)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('refrigerator', 'set_door_alarm', {
            alarmSound: Number(toneMatch[1]),
          }),
        };
      }
      if (/\b(?:kapat\w*|sustur\w*|iptal)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('refrigerator', 'set_door_alarm', { enabled: false }),
        };
      }
      if (/\b(?:ac\b|acsana|acar|etkinlestir\w*)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('refrigerator', 'set_door_alarm', { enabled: true }),
        };
      }
      return null;
    }

    // Buzdolabı bip sesi
    if (/\b(?:bip\w*|uyari\s+ses\w*|sesini|sesi)\b/.test(rawCmd)) {
      if (isFridgeQuestion) return null;
      if (/\b(?:kapat\w*|sustur\w*|kes\b)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('refrigerator', 'set_sound', { enabled: false }),
        };
      }
      if (/\b(?:ac\b|acsana|acar|etkinlestir\w*)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('refrigerator', 'set_sound', { enabled: true }),
        };
      }
      return null;
    }

    // AI enerji tasarruf seviyesi
    if (/\b(?:enerji\s+tasarruf\w*|yapay\s+zeka\s+tasarruf\w*|ai\s+enerji\w*)\b/.test(rawCmd)) {
      if (isFridgeQuestion) return null;
      const lvlMatch = rawCmd.match(/\b([12])\b/);
      if (lvlMatch?.[1]) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('refrigerator', 'set_energy_saving', {
            energyLevel: Number(lvlMatch[1]),
          }),
        };
      }
      if (/\b(?:dusur\w*|azalt\w*|normal|standart)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('refrigerator', 'set_energy_saving', { energyLevel: 1 }),
        };
      }
      if (/\b(?:yuksek|artir\w*|arttir\w*|maksimum|max|ac\b|etkinlestir\w*)\b/.test(rawCmd)) {
        return {
          kind: 'action_call',
          actionCall: smartHomeCall('refrigerator', 'set_energy_saving', { energyLevel: 2 }),
        };
      }
      return null;
    }

    // Modu soran kullanıcı için hiçbir açma veya kapatma komutu üretme.
    if (/\b(?:acik|kapali|aktif|devrede|calisiyor|cevrimici|cevrimdisi|bagli|ne durumda|durum\w*)\b/.test(rawCmd)) {
      return { kind: 'action_call', actionCall: smartHomeCall('refrigerator', 'status') };
    }
    if ((hasRapidCool || hasRapidFreeze) &&
        !/\b(?:ac|acsana|acar|kapat|kapatsana|kapatir|durdur|baslat|etkinlestir|iptal|calistir)\b/.test(rawCmd)) {
      return { kind: 'action_call', actionCall: smartHomeCall('refrigerator', 'status') };
    }
    if (hasRapidCool) {
      const off = /\b(?:kapat\w*|durdur\w*|iptal)\b/.test(rawCmd);
      return {
        kind: 'action_call',
        actionCall: smartHomeCall('refrigerator', off ? 'rapid_cool_off' : 'rapid_cool_on'),
      };
    }
    if (hasRapidFreeze) {
      const off = /\b(?:kapat\w*|durdur\w*|iptal)\b/.test(rawCmd);
      return {
        kind: 'action_call',
        actionCall: smartHomeCall('refrigerator', off ? 'rapid_freeze_off' : 'rapid_freeze_on'),
      };
    }
    const tempMatch = rawCmd.match(/\b(?:eksi\s+)?(\d{1,2})\s*(?:derece|c\b)/);
    if (tempMatch?.[1] && /\b(?:yap|ayarla\w*|dusur\w*|cikar\w*|getir\w*|al)\b/.test(rawCmd)) {
      let temp = Number(tempMatch[1]);
      if (/\beksi\b/.test(rawCmd) && temp > 0) temp = -temp;
      const zone = /\b(?:dondurucu\w*|buzlu[kg]\w*)\b/.test(rawCmd) ? 'freezer' : 'fridge';
      return {
        kind: 'action_call',
        actionCall: smartHomeCall('refrigerator', 'set_temperature', { zone, temperature: temp }),
      };
    }
    if (/\b(?:kac\s+derece|derece\w*|sicaklik|kapisi\s+acik|kapi\w*|ne\s+durumda|durum\w*)\b/.test(rawCmd)) {
      return { kind: 'action_call', actionCall: smartHomeCall('refrigerator', 'status') };
    }
  }

  // 5. Beyaz Eşyalar: Haier Çamaşır, Haier Kurutma, Beko Bulaşık
  let applianceTarget: 'washer' | 'dryer' | 'dishwasher' | null = null;
  if (/\b(?:camasir\s+makine\w*|camasirlar\w*)\b/.test(rawCmd)) {
    applianceTarget = 'washer';
  } else if (/\b(?:kurutma(?:\s+makine\w*)?|kurutucu\w*)\b/.test(rawCmd)) {
    applianceTarget = 'dryer';
  } else if (/\b(?:bulasik\s+makine\w*|bulasiklar\w*)\b/.test(rawCmd)) {
    applianceTarget = 'dishwasher';
  }

  if (applianceTarget) {
    // İstatistik, bakım, geçmiş, program listesi, elektrik/su tüketimi veya detaylı sorular Hydrogen'e gider.
    if (
      /\b(?:en\s+son|gecmis\w*|istatistik\w*|toplam\w*|kac\s+kere|kac\s+kez|su\s+harca\w*|litre|elektrik\w*|enerji\w*|kwh|bakim\w*|filtre\w*|tambur\w*|kazan\w*|cekmec\w*|programlar\w*|hangi\s+program\w*|secenek\w*|detay\w*|hata\w*|ariza\w*|kilo\w*|agirlik\w*|yuk\w*|kac\s+derece|kac\s+devir)\b/.test(
        rawCmd
      )
    ) {
      return null;
    }
    if (
      /\b(?:ne\s+durumda|durum\w*|bitti\s+mi|bitirdi\s+mi|kac\s+dakika\w*|ne\s+kadar(?:\s+sure\w*)?\s+kaldi|ne\s+zaman\s+bit\w*|kalan\s+sure|calisiyor\s+mu)\b/.test(
        rawCmd
      )
    ) {
      return { kind: 'action_call', actionCall: smartHomeCall(applianceTarget, 'status') };
    }
    if (/\b(?:duraklat\w*|beklet\w*)\b/.test(rawCmd)) {
      return { kind: 'action_call', actionCall: smartHomeCall(applianceTarget, 'pause') };
    }
    if (/\b(?:devam\s+et\w*)\b/.test(rawCmd)) {
      return { kind: 'action_call', actionCall: smartHomeCall(applianceTarget, 'resume') };
    }
    if (/\b(?:durdur\w*|kapat\w*|iptal\w*|bitir\w*)\b/.test(rawCmd)) {
      return { kind: 'action_call', actionCall: smartHomeCall(applianceTarget, 'stop') };
    }
    if (/\b(?:baslat\w*|calistir\w*|ac\b|acsana)\b/.test(rawCmd)) {
      // Belirli program, sıcaklık, devir veya erteleme belirtilmişse Hydrogen'in parametreli başlatmasına bırak.
      if (
        /\b(?:derece|devir|rpm|ertele\w*|saat\s+sonra|dakika\s+sonra|buhar\w*|kirisik\w*|pamuk\w*|sentetik\w*|yorgan\w*|hizli|eko|eco|narin\w*|yun\w*|bebek\w*|alerji\w*|hijyen\w*|spor\w*|kot\w*|mix|karma|durula\w*|sikma\w*|dolap\w*|utu\w*|ekstra|program\w*)\b/.test(
          rawCmd
        )
      ) {
        return null;
      }
      return { kind: 'action_call', actionCall: smartHomeCall(applianceTarget, 'start') };
    }
  }

  return null;
}

/**
 * Evdeki akıllı robot süpürgeye yönelik Türkçe sesli komutları LLM'e gitmeden (<5 ms) yakalar.
 * TV modundayken bile "süpürgeyi durdur" gibi açık süpürge komutları önce burada yakalanır.
 */
export function matchVacuumAction(rawCmd: string): FastPathMatch | null {
  const words = rawCmd.split(' ').filter(Boolean);
  if (words.length === 0 || words.length > 14) return null;

  // Başka bir akıllı ev cihazı açıkça geçiyorsa süpürge hızlı yolu devreye girmesin.
  if (
    /\b(?:kedi\s+tuvalet\w*|kum\s+kab\w*|kedi\s+kum\w*|tuvalet\s+kab\w*|hava\s+temizley\w*|hava\s+temizle\w*|purifier|buz\s*dolab\w*|dondurucu\w*|buzlu[kg]\w*|camasir\s+makine\w*|kurutma(?:\s+makine\w*)?|bulasik\s+makine\w*|mama\s+kab\w*)\b/.test(
      rawCmd
    )
  ) {
    return null;
  }

  const hasExplicitVacuum = /\b(?:supurge\w*|robot\w*|xiaomi|mi\s*home|roborock|dreame)\b/.test(rawCmd);
  const hasSweepContext = /\b(?:evi|yerleri|odalari|odayi|ortami|ev\s+icini)\s+(?:bi\s+|bir\s+)?(?:supur\w*|temizle\w*|paspasla\w*)|\b(?:supurmey\w*|temizlig\w*|paspas\w*|emis\s+gucu\w*)\b/.test(
    rawCmd
  );
  const hasDockContext =
    /\b(?:sarja|sarj\s+istasyon\w*|istasyona|yuvasina|dok\w*)\s+(?:geri\s+)?(?:don\w*|git\w*|gonder\w*|yolla\w*|al\w*)\b/.test(
      rawCmd
    ) || /\b(?:geri\s+)?sarja\s+(?:don\w*|git\w*|gonder\w*)\b/.test(rawCmd);

  if (!hasExplicitVacuum && !hasSweepContext && !hasDockContext) return null;

  // Sarf malzemesi, bakım, geçmiş, harita/oda seçimi veya detaylı soruları Hydrogen'e bırak.
  if (
    /\b(?:firca\w*|hepa|filtre\w*|bakim\w*|sarf\w*|omur\w*|omr\w*|kac\s+saat|en\s+son|gecmis\w*|metrekare|m2|alan\w*|ne\s+kadar\s+sur\w*|toz\s+hazne\w*|su\s+tank\w*|harita\w*|detay\w*|ariza\w*|hata\w*|zamanla\w*|salon\w*|mutfa[kg]\w*|yatak\s+oda\w*|oturma\s+oda\w*|cocuk\s+oda\w*|calisma\s+oda\w*|koridor\w*|antre\w*|banyo\w*|balkon\w*|room\s*\d+|oda\s*\d+|hangi\s+oda\w*|odalar\s+(?:neler|hangileri))\b/.test(
      rawCmd
    )
  ) {
    return null;
  }

  const cleaned = words.filter((w) => !VACUUM_FILLERS.has(w)).join(' ').trim();
  if (!cleaned) return null;

  const isVacQuestion = /\b(?:mi|mu|kac|ne\s+kadar|nasil|saat\s+kac|hangi|durum\w*)\b/.test(cleaned);

  // 1. Şarja / istasyona gönder
  if (
    hasDockContext ||
    (/\b(?:sarj\w*|istasyon\w*|yuva\w*|yerine)\b/.test(cleaned) &&
      /\b(?:don\w*|git\w*|gonder\w*|yolla\w*|cekil\w*|birak\w*)\b/.test(cleaned))
  ) {
    return { kind: 'action_call', actionCall: vacuumCall('dock') };
  }

  // 2. Pil ve durum sorguları
  if (
    hasExplicitVacuum &&
    /\b(?:sarj\w*|pil\w*|batarya\w*)\b/.test(cleaned) &&
    /\b(?:kac|ne\s+kadar|yuzde|durum\w*|mi|mu|kaldi|kalmis|dolu|bit\w*)\b/.test(cleaned)
  ) {
    return { kind: 'action_call', actionCall: vacuumCall('battery') };
  }
  if (
    hasExplicitVacuum &&
    /\b(?:ne\s+durumda|ne\s+yapiyor\w*|calisiyor\s+mu|durumu|durum\s+ne|bitti\s+mi|bitirdi\s+mi|sarjda\s+mi)\b/.test(
      cleaned
    )
  ) {
    return { kind: 'action_call', actionCall: vacuumCall('status') };
  }

  // 3. Süpürgeyi bul / ses çıkar
  if (
    hasExplicitVacuum &&
    /\b(?:nerede|nerde|bul|ses\s+cikar\w*|ot\w*|bip\w*)\b/.test(cleaned)
  ) {
    return { kind: 'action_call', actionCall: vacuumCall('locate') };
  }

  // 3b. Konuşma ses seviyesi (0-10)
  if (hasExplicitVacuum && /\b(?:sesini|ses\s+seviye\w*|sesi)\b/.test(cleaned)) {
    if (isVacQuestion) return null;
    const volMatch = cleaned.match(/\b(\d{1,2})\b/);
    if (volMatch?.[1] && /\b(?:yap|ayarla\w*|al|olsun|cek|getir\w*|cikar\w*|indir\w*)\b/.test(cleaned)) {
      const volume = Number(volMatch[1]);
      if (Number.isInteger(volume) && volume >= 0 && volume <= 10) {
        return { kind: 'action_call', actionCall: vacuumCall('set_volume', { volume }) };
      }
    }
    if (/\b(?:kapat\w*|sustur\w*|sifirla\w*|sifir)\b/.test(cleaned)) {
      return { kind: 'action_call', actionCall: vacuumCall('set_volume', { volume: 0 }) };
    }
    if (/\b(?:ful|full|tam|maksimum|max|en\s+yuksek)\b/.test(cleaned)) {
      return { kind: 'action_call', actionCall: vacuumCall('set_volume', { volume: 10 }) };
    }
    return null;
  }

  // 3c. Çift geçiş (2x)
  if (hasExplicitVacuum && /\b(?:cift\s+gecis\w*|iki\s+kez|2x|cift\s+temizlik\w*)\b/.test(cleaned)) {
    if (isVacQuestion) return null;
    if (/\b(?:kapat\w*|iptal|devre\s+disi)\b/.test(cleaned)) {
      return { kind: 'action_call', actionCall: vacuumCall('set_repeat', { enabled: false }) };
    }
    if (/\b(?:ac\b|acsana|acar|etkinlestir\w*|aktif\w*|yap)\b/.test(cleaned)) {
      return { kind: 'action_call', actionCall: vacuumCall('set_repeat', { enabled: true }) };
    }
    return null;
  }

  // 3d. Paspas rotası (S / Y)
  if (/\b(?:paspas\s+rota\w*|paspas\s+desen\w*|rota\w*|y\s+(?:rota|sekli|mod\w*|paspas)|s\s+(?:rota|sekli|mod\w*|paspas)|derin\s+paspas)\b/.test(cleaned)) {
    if (isVacQuestion) return null;
    if (/\b(?:y|derin)\b/.test(cleaned)) {
      return { kind: 'action_call', actionCall: vacuumCall('set_mop_route', { mopRoute: 'y' }) };
    }
    if (/\b(?:s|standart|normal)\b/.test(cleaned)) {
      return { kind: 'action_call', actionCall: vacuumCall('set_mop_route', { mopRoute: 's' }) };
    }
    return null;
  }

  // 3e. Rahatsız etme (DND) — özel saat verildiyse Hydrogen'e bırak
  if (hasExplicitVacuum && /\b(?:rahatsiz\s+etme\w*|dnd)\b/.test(cleaned)) {
    if (isVacQuestion || /\d/.test(cleaned)) return null;
    if (/\b(?:kapat\w*|iptal|devre\s+disi)\b/.test(cleaned)) {
      return { kind: 'action_call', actionCall: vacuumCall('set_dnd', { enabled: false }) };
    }
    if (/\b(?:ac\b|acsana|acar|etkinlestir\w*|aktif\w*)\b/.test(cleaned)) {
      return { kind: 'action_call', actionCall: vacuumCall('set_dnd', { enabled: true }) };
    }
    return null;
  }

  // 4. Duraklat / durdur
  if (/\b(?:duraklat\w*|durakla\w*|beklet\w*|mola)\b/.test(cleaned)) {
    return { kind: 'action_call', actionCall: vacuumCall('pause') };
  }
  if (
    /\b(?:durdur\w*|dur\b|dursun|kapat\w*|bitir\w*|kes\b|sustur\w*|iptal)\b/.test(cleaned) &&
    (hasExplicitVacuum || /\b(?:temizlig\w*|supurmey\w*|paspas\w*)\b/.test(cleaned))
  ) {
    return { kind: 'action_call', actionCall: vacuumCall('stop') };
  }

  // 5. Emiş gücü / fan seviyesi (+ isteğe bağlı hemen başlatma: "turbo modda evi süpür")
  let fanLevel: 'quiet' | 'standard' | 'strong' | 'turbo' | null = null;
  if (/\b(?:turbo|maksimum|max|en\s+yuksek|son\s+guc\w*|ful|full)\b/.test(cleaned)) {
    fanLevel = 'turbo';
  } else if (
    /\b(?:guclu|kuvvetli|yuksek\s+(?:guc|mod|emis)|guc\w*\s+(?:artir\w*|arttir\w*|yukselt\w*))\b/.test(
      cleaned
    )
  ) {
    fanLevel = 'strong';
  } else if (
    /\b(?:sessiz\w*|eko|eco|dusuk\s+(?:guc|mod|emis)|yavas|guc\w*\s+(?:dusur\w*|azalt\w*|kis\w*))\b/.test(
      cleaned
    )
  ) {
    fanLevel = 'quiet';
  } else if (
    /\b(?:standart|normal|orta\s+(?:guc|mod|emis)|dengeli)\b/.test(cleaned) &&
    (hasExplicitVacuum || /\b(?:mod\w*|emis|guc\w*)\b/.test(cleaned))
  ) {
    fanLevel = 'standard';
  }

  // 6. Paspas / su seviyesi
  let waterLevel: 'low' | 'medium' | 'high' | null = null;
  if (/\b(?:su\w*|islak\w*)\b/.test(cleaned)) {
    if (/\b(?:yuksek|cok|fazla|artir\w*|arttir\w*|maksimum)\b/.test(cleaned)) waterLevel = 'high';
    else if (/\b(?:dusuk|az|azalt\w*|kis\w*|hafif)\b/.test(cleaned)) waterLevel = 'low';
    else if (/\b(?:orta|normal|standart)\b/.test(cleaned)) waterLevel = 'medium';
  }

  let mopMode: 'sweep' | 'mop' | 'sweep_and_mop' | null = null;
  const hasMopWord = /\bpaspas\w*|\bsil\w*|\bmop\b/.test(cleaned);
  const hasSweepWord = /\bsupur\w*/.test(cleaned);
  if (
    /\bhem\s+supur\w*\s+hem\s+paspas\w*|\bsupur\w*\s+ve\s+paspas\w*|\bpaspasli\s+supur\w*|\bsupurme\s+ve\s+paspas\b/.test(
      rawCmd
    )
  ) {
    mopMode = 'sweep_and_mop';
  } else if (/\b(?:sadece|yalnizca)\s+supur\w*|\bpaspas(?:siz|\s+olmadan)\b/.test(cleaned)) {
    mopMode = 'sweep';
  } else if (
    hasMopWord &&
    !waterLevel &&
    /\bmod\w*|\bpaspas\s+yap\w*|\bpaspasla\w*|\bsadece\s+paspas\b/.test(cleaned)
  ) {
    mopMode = hasSweepWord && !/\bsupurge\w*/.test(cleaned) ? 'sweep_and_mop' : 'mop';
  }

  const wantsStart =
    /\b(?:calistir\w*|baslat\w*|basla\w*|ac\b|acsana|acar|devam\s+et\w*|evi\s+supur\w*|yerleri\s+supur\w*|odalari\s+supur\w*|evi\s+temizle\w*|temizle\w*|supur\b|supursun|supursene|paspasla\w*|paspas\s+yap\w*)\b/.test(
      cleaned
    ) && !/\b(?:mod\w*\s+(?:al|gec|yap|ayarla|degistir)|ayarla\w*)\b/.test(cleaned);

  const calls: CommandHubActionCall[] = [];
  if (fanLevel) {
    calls.push(vacuumCall('set_fan', { fanLevel }));
  }
  if (mopMode || waterLevel) {
    calls.push(
      vacuumCall('set_mop', {
        ...(mopMode ? { mopMode } : {}),
        ...(waterLevel ? { waterLevel } : {}),
      })
    );
  }
  if (wantsStart) {
    calls.push(vacuumCall('start'));
  }

  if (calls.length === 1) {
    return { kind: 'action_call', actionCall: calls[0]! };
  }
  if (calls.length > 1) {
    return { kind: 'action_calls', actionCalls: calls };
  }

  return null;
}

function matchTvAction(cmd: string): CommandHubActionCall | null {
  if (/^(?:tv(?:\s*yi)?|tvyi|televizyonu)\s+ac$/.test(cmd)) {
    return { action: 'tv_control', args: { action: 'power_on' } };
  }
  if (/^(?:tv(?:\s*yi)?|tvyi|televizyonu)\s+kapat$/.test(cmd)) {
    return { action: 'tv_control', args: { action: 'power_off' } };
  }
  if (
    /^(?:tv(?:\s*nin)?|televizyon(?:un)?)\s+ses(?:ini|i)\s+(?:biraz\s+|bi\s+|azicik\s+)?(?:ac|acsana|acar\s+misin|yukselt|yukseltsene|arttir|artir|arttirsana|artirsana)$/.test(
      cmd
    )
  ) {
    return { action: 'tv_control', args: { action: 'volume_up' } };
  }
  if (
    /^(?:tv(?:\s*nin)?|televizyon(?:un)?)\s+ses(?:ini|i)\s+(?:biraz\s+|bi\s+|azicik\s+)?(?:kis|kissana|kisar\s+misin|azalt|azaltsana|dusur|dusursene)$/.test(
      cmd
    )
  ) {
    return { action: 'tv_control', args: { action: 'volume_down' } };
  }
  if (
    /^(?:tv(?:\s*yi)?|tvyi|televizyonu)\s+(?:sustur|sessize\s+al)$/.test(cmd) ||
    /^(?:tv(?:\s*nin)?|televizyon(?:un)?)\s+ses(?:ini|i)\s+(?:kapat|sustur)$/.test(cmd)
  ) {
    return { action: 'tv_control', args: { action: 'mute' } };
  }
  if (/^(?:tv(?:\s*yi)?|tvyi|televizyonu)\s+(?:duraklat|durdur|devam\s+ettir|oynat)$/.test(cmd)) {
    return { action: 'tv_control', args: { action: 'play_pause' } };
  }

  const tvAppMatch = cmd.match(/^(?:tv\s*de|tvde|televizyonda)\s+(.+?)\s+(?:ac|baslat|calistir)$/);
  if (tvAppMatch?.[1]) {
    const appQuery = tvAppMatch[1].trim();
    for (const [pattern, canonical] of TV_APP_ALIASES) {
      if (pattern.test(appQuery)) {
        return { action: 'tv_control', args: { action: 'open_app', app: canonical } };
      }
    }
    const mapping = resolveTvAppTarget(appQuery);
    if (mapping && appQuery.split(' ').length <= 4) {
      return { action: 'tv_control', args: { action: 'open_app', app: mapping.displayName } };
    }
  }
  return null;
}

function matchVolumeOrMediaAction(
  cmd: string,
  channel: HeySovraChannel
): CommandHubActionCall | null {
  let control: 'up' | 'down' | 'mute' | 'unmute' | 'play_pause' | 'next' | 'previous' | null =
    null;
  let mobileSetting: 'volume' | 'media' = 'volume';

  if (/^sesi\s+(?:ac|yukselt|arttir|artir)$/.test(cmd)) {
    control = 'up';
  } else if (/^sesi\s+(?:kis|azalt|dusur)$/.test(cmd)) {
    control = 'down';
  } else if (/^(?:sesi\s+(?:sustur|kapat)|sessize\s+al)$/.test(cmd)) {
    control = 'mute';
  } else if (/^(?:sesi\s+geri\s+ac|sessizden\s+cikar)$/.test(cmd)) {
    control = 'unmute';
  } else if (
    /^(?:muzigi|sarkiyi|medyayi)\s+(?:durdur|duraklat|baslat|devam\s+ettir|oynat)$/.test(cmd)
  ) {
    control = 'play_pause';
    mobileSetting = 'media';
  } else if (
    /^(?:muzigi|sarkiyi)\s+gec$|^sonraki\s+(?:sarki|parca)$|^sonrakine\s+gec$/.test(cmd)
  ) {
    control = 'next';
    mobileSetting = 'media';
  } else if (/^onceki\s+(?:sarki|parca)$|^oncekine\s+(?:don|gec)$/.test(cmd)) {
    control = 'previous';
    mobileSetting = 'media';
  }

  if (!control) return null;

  if (channel === 'mobile') {
    return {
      action: 'phone_action',
      args: {
        operation: 'device_control',
        setting: mobileSetting,
        value: control,
      },
    };
  }
  return {
    action: 'mac_media_volume',
    args: { control },
  };
}

function matchMobileAppOrClockAction(cmd: string): CommandHubActionCall | null {
  const openAppMatch = cmd.match(/^(.+?)\s+ac$/);
  if (openAppMatch?.[1]) {
    const candidate = openAppMatch[1].trim();
    for (const [pattern, canonical] of MOBILE_APP_ALIASES) {
      if (pattern.test(candidate)) {
        return {
          action: 'phone_action',
          args: { operation: 'open_app', app: canonical },
        };
      }
    }
  }

  const timerMatch = cmd.match(
    /^(\d{1,3})\s+(dakika(?:lik)?|dk|saniye(?:lik)?|sn)\s+(?:zamanlayici|sayac|timer)\s+(?:kur|baslat|ayarla)$/
  );
  if (timerMatch?.[1] && timerMatch[2]) {
    const amount = Number(timerMatch[1]);
    if (Number.isFinite(amount) && amount > 0) {
      const isSeconds = timerMatch[2].startsWith('s');
      return {
        action: 'phone_action',
        args: {
          operation: 'set_timer',
          ...(isSeconds ? { seconds: amount } : { minutes: amount }),
        },
      };
    }
  }

  const alarmMatch = cmd.match(
    /^(?:saat\s+)?(\d{1,2})(?::(\d{2}))?(?:\s*(?:a|e|ya|ye))?\s+alarm\s+(?:kur|ayarla)$/
  );
  if (alarmMatch?.[1]) {
    const hour = Number(alarmMatch[1]);
    const minute = alarmMatch[2] ? Number(alarmMatch[2]) : 0;
    if (
      Number.isInteger(hour) &&
      hour >= 0 &&
      hour <= 23 &&
      Number.isInteger(minute) &&
      minute >= 0 &&
      minute <= 59
    ) {
      return {
        action: 'phone_action',
        args: { operation: 'set_alarm', hour, minute },
      };
    }
  }

  return null;
}

/**
 * Sıfır LLM gecikmeli (<5 ms) kesin Türkçe hızlı yönlendirici.
 * Belirsiz, proje görevi içeren, ekli veya çok adımlı cümlelerde `null` döner
 * ve işi doğrudan Hydrogen yönlendiricisine bırakır.
 */
const YOUTUBE_WORD_RE = /^(?:youtube|yutub|yutup|youtub)$/;
const YOUTUBE_SUFFIX_WORDS = new Set(['a', 'ya', 'da', 'de', 'dan', 'den', 'u', 'yu', 'i', 'yi', 'ta', 'tan']);
const YOUTUBE_LEAD_FILLERS = new Set([
  'git', 'gir', 'girip', 'ac', 'acip', 've', 'oradan', 'ordan', 'orada', 'orda', 'sonra', 'bir', 'bi',
  'lutfen', 'hemen', 'icinden', 'uzerinden',
]);
const YOUTUBE_TRAIL_VERBS = new Set(['ac', 'oynat', 'baslat', 'cal', 'izlet', 'izle', 'goster', 'acar', 'misin']);
const YOUTUBE_TRAIL_NOUNS = new Set([
  'videosunu', 'videoyu', 'videosu', 'video', 'sarkisini', 'sarkiyi', 'sarkisi', 'klibini', 'klibi',
  'parcasini', 'parcayi', 'fragmanini', 'fragmani', 'filmini', 'bolumunu', 'ilk', 'lutfen',
]);
const APOSTROPHE_SUFFIX_WORDS = new Set([
  'a', 'e', 'ya', 'ye', 'da', 'de', 'ta', 'te', 'dan', 'den', 'tan', 'ten', 'u', 'yu', 'i', 'yi', 'nin', 'in',
]);
const COMPUTER_TARGET_WORD_RE =
  /^(?:mac|macte|macten|macde|macden|macta|mactan|macbook|macbookta|macbooktan|huawei|huaweide|huaweiden|huaweiye|huaweida|huaweidan|huavei|huaveide|huaveiden|bilgisayarda|bilgisayardan)$/;

/**
 * "Mac'ten git YouTube'a gir, Tarkan Kuzu Kuzu'yu aç, tam ekran yap" gibi tek videolu YouTube
 * isteklerini LLM'e gitmeden yakalar. Hedef söylenmezse Mac.
 */
export function matchYoutubePlay(cmd: string): CommandHubActionCall | null {
  const words = cmd.split(' ').filter(Boolean);
  const ytIndex = words.findIndex((w) => YOUTUBE_WORD_RE.test(w));
  if (ytIndex < 0) return null;
  // TV'deki YouTube uygulaması tv_control'e aittir.
  if (words.some((w) => /^(?:tv|tvde|tvden|televizyon\w*)$/.test(w))) return null;

  let target: 'mac' | 'huawei' = 'mac';
  const fullscreen = /\btam\s*ekran/.test(cmd);
  const rest: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string;
    if (COMPUTER_TARGET_WORD_RE.test(w)) {
      if (w.startsWith('hua')) target = 'huawei';
      // "Mac'ten" / "Huawei'den" kesme işaretinden ayrılmış eki de at.
      if (APOSTROPHE_SUFFIX_WORDS.has(words[i + 1] ?? '')) i++;
      continue;
    }
    if (i === ytIndex) continue;
    // "youtube a / youtube dan" gibi ayrılmış ek parçası
    if (i === ytIndex + 1 && YOUTUBE_SUFFIX_WORDS.has(w)) continue;
    rest.push(w);
  }
  // "tam ekran (yap|olsun|ac)" ifadesini at
  let text = rest.join(' ').replace(/\btam\s*ekran(?:\s+(?:yap|olsun|ac|et))?\b/g, ' ');
  // "ve", "sonra" gibi bağlaçlarla bölünmüş ilk eylem cümlesini (ör. "youtube a gir ve") temizle
  let tokens = text.split(' ').filter(Boolean);
  while (tokens.length > 0 && YOUTUBE_LEAD_FILLERS.has(tokens[0] as string)) tokens.shift();
  let hadPlayVerb = false;
  while (tokens.length > 0) {
    const last = tokens[tokens.length - 1] as string;
    if (YOUTUBE_TRAIL_VERBS.has(last)) {
      hadPlayVerb = true;
      tokens.pop();
      continue;
    }
    if (YOUTUBE_TRAIL_NOUNS.has(last) || YOUTUBE_LEAD_FILLERS.has(last)) {
      tokens.pop();
      continue;
    }
    break;
  }
  // Yalnız "... aç / oynat / başlat" ile biten açma istekleri (ör. "YouTube ne zaman kuruldu" değil).
  if (!hadPlayVerb) return null;
  // "Kuzu Kuzu'yu" gibi sondaki kesme eki parçalarını sorgudan at.
  while (tokens.length > 1 && APOSTROPHE_SUFFIX_WORDS.has(tokens[tokens.length - 1] as string)) tokens.pop();
  // Ortada kalan "ve ac" / "sonra oynat" kalıplarını da temizle.
  tokens = tokens.filter((t, idx) => !(YOUTUBE_LEAD_FILLERS.has(t) && (idx === 0 || idx === tokens.length - 1)));
  // Arama sorgusundan sonra gelen ikinci cümleyi (ör. "... ac ve ses ac") reddetme: yalnız tek istek.
  text = tokens.join(' ').trim();
  if (!text || tokens.length > 10) return null;
  if (tokens.some((t) => YOUTUBE_TRAIL_VERBS.has(t) && t !== 'cal')) return null;
  return {
    action: 'youtube_play',
    args: { query: text, target, ...(fullscreen ? { fullscreen: true } : {}) },
  };
}

const TV_WORD_RE = /^(?:tv|tvde|tvden|tvyi|tvye|televizyon|televizyonda|televizyondan|televizyonu|televizyona)$/;
const TV_MEDIA_PLAY_VERBS = new Set(['ac', 'oynat', 'baslat', 'cal', 'izlet', 'dinlet', 'goster', 'koy']);

/**
 * "TV'de YouTube'dan X'i aç", "TV'de Spotify'dan X çal", "TV'de Tarkan şarkısı çal" gibi
 * televizyon medya isteklerini LLM'e gitmeden tv_control eylemine çevirir.
 */
export function matchTvMediaPlay(cmd: string): CommandHubActionCall | null {
  const words = cmd.split(' ').filter(Boolean);
  if (!words.some((w) => TV_WORD_RE.test(w))) return null;
  let app: 'youtube' | 'youtube_music' | 'spotify' | null = null;
  const rest: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string;
    const next = words[i + 1] ?? '';
    if (TV_WORD_RE.test(w)) {
      if (APOSTROPHE_SUFFIX_WORDS.has(next)) i++;
      continue;
    }
    if (YOUTUBE_WORD_RE.test(w)) {
      if (/^(?:music|muzik|muzigi|musik)$/.test(next)) {
        app = 'youtube_music';
        i++;
        if (APOSTROPHE_SUFFIX_WORDS.has(words[i + 1] ?? '')) i++;
      } else {
        app = app ?? 'youtube';
        if (APOSTROPHE_SUFFIX_WORDS.has(next)) i++;
      }
      continue;
    }
    if (/^(?:spotify|spotifay|spotfy|spoti)(?:den|dan|de|da|ten|tan|te|ta)?$/.test(w)) {
      app = 'spotify';
      if (APOSTROPHE_SUFFIX_WORDS.has(next)) i++;
      continue;
    }
    rest.push(w);
  }
  const tokens = rest;
  while (tokens.length > 0 && YOUTUBE_LEAD_FILLERS.has(tokens[0] as string)) tokens.shift();
  let verb = '';
  let musicNoun = false;
  while (tokens.length > 0) {
    const last = tokens[tokens.length - 1] as string;
    if (TV_MEDIA_PLAY_VERBS.has(last) || YOUTUBE_TRAIL_VERBS.has(last)) {
      verb = verb || last;
      tokens.pop();
      continue;
    }
    if (/^(?:sarkisini|sarkiyi|sarkisi|sarki|sarkilarini|muzik|muzigi|parcasini|albumunu|calma)$/.test(last)) {
      musicNoun = true;
      tokens.pop();
      continue;
    }
    if (YOUTUBE_TRAIL_NOUNS.has(last) || YOUTUBE_LEAD_FILLERS.has(last)) {
      tokens.pop();
      continue;
    }
    break;
  }
  while (tokens.length > 1 && APOSTROPHE_SUFFIX_WORDS.has(tokens[tokens.length - 1] as string)) tokens.pop();
  const query = tokens.join(' ').trim();
  if (!verb || !query || tokens.length > 10) return null;
  if (tokens.some((t) => TV_MEDIA_PLAY_VERBS.has(t))) return null;
  if (app === 'youtube') {
    return { action: 'tv_control', args: { action: 'youtube_play', query } };
  }
  if (app === 'spotify') {
    return { action: 'tv_control', args: { action: 'music_play', app: 'spotify', query } };
  }
  if (app === 'youtube_music' || musicNoun || verb === 'cal' || verb === 'dinlet') {
    return { action: 'tv_control', args: { action: 'music_play', app: 'youtube music', query } };
  }
  return null;
}

const TR_NUMBER_WORDS: Readonly<Record<string, number>> = {
  bir: 1, iki: 2, uc: 3, dort: 4, bes: 5, alti: 6, yedi: 7, sekiz: 8, dokuz: 9, on: 10,
  birinci: 1, ikinci: 2, ucuncu: 3, dorduncu: 4, besinci: 5, altinci: 6, yedinci: 7,
  sekizinci: 8, dokuzuncu: 9, onuncu: 10,
};
const TV_REMOTE_FILLERS = new Set([
  'biraz', 'lutfen', 'hemen', 'bi', 'kanka', 'su', 'simdi', 'ya', 'hadi', 'bakalim', 'bakayim',
  'televizyonun', 'tvnin', 'nin', 'da', 'de', 'videoyu', 'videonun',
]);

function parseCount(text: string): number | undefined {
  const m = text.match(/\b(\d{1,2}|bir|iki|uc|dort|bes|alti|yedi|sekiz|dokuz|on)\s+(?:kere|kez|defa|adim|tane)\b/);
  if (!m?.[1]) return undefined;
  const n = /^\d+$/.test(m[1]) ? Number(m[1]) : TR_NUMBER_WORDS[m[1]];
  return n && n > 0 && n <= 30 ? n : undefined;
}

function tvCall(action: string, extra: Record<string, unknown> = {}): CommandHubActionCall {
  return { action: 'tv_control', args: { action, ...extra } };
}

/**
 * Sesli TV kumandası: LLM'e gitmeden kumanda tuşlarına karşılık gelen Türkçe komutları
 * çözer. TV açıkça anılmadıysa yalnız TV modundayken (son TV komutundan sonra) ya da kanal
 * gibi yalnız TV'ye özgü sözcüklerde devreye girer.
 */
export function matchTvRemote(
  rawCmd: string,
  tvMode: boolean,
  channelNames: readonly string[] = [],
  pendingChannel = ''
): CommandHubActionCall | null {
  const words = rawCmd.split(' ').filter(Boolean);
  let explicitTv = false;
  const kept: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string;
    if (TV_WORD_RE.test(w) || w === 'televizyonun' || w === 'tvnin') {
      explicitTv = true;
      if (APOSTROPHE_SUFFIX_WORDS.has(words[i + 1] ?? '')) i++;
      continue;
    }
    kept.push(w);
  }
  // "Tamam" tek başına "seç" tuşudur; cümle başındaysa ("tamam durdur") dolgu sözcüğüdür.
  const cmd = kept
    .filter((w) => !TV_REMOTE_FILLERS.has(w))
    .join(' ')
    .replace(/^tamam\s+(?=\S)/, '')
    .trim();
  const tv = explicitTv || tvMode;
  if (!cmd) return null;

  // Numarası sorulan kanala cevap: "1", "birinci kanal", "5. kanal", "kanal 12".
  if (pendingChannel) {
    const answer =
      cmd.match(/^(\d{1,4})\s*(?:\.|nci|inci|uncu)?(?:\s*kanal\w*)?(?:\s+(?:da|de|ta|te))?$/) ??
      cmd.match(/^kanal\w*\s+(\d{1,4})$/);
    const word = cmd.match(/^([a-z]+)(?:\s+kanal\w*)?$/);
    const level = answer?.[1] ? Number(answer[1]) : word?.[1] ? TR_NUMBER_WORDS[word[1]] : undefined;
    if (level) return tvCall('channel', { query: pendingChannel, level });
  }

  // Kanal: yalnız TV'ye özgü, TV modu olmasa da geçerli.
  const numberedChannel =
    cmd.match(/^(\d{1,4})\s*(?:nci|inci|uncu|uncu|\.)?\s*kanal(?:i|a|in|ini|ina)?(?:\s+(?:ac|gec|gecir|koy|getir))?$/) ??
    cmd.match(/^kanal(?:i|a)?\s+(\d{1,4})(?:\s+(?:ac|yap|gec|getir))?$/);
  if (numberedChannel?.[1]) return tvCall('channel_number', { level: Number(numberedChannel[1]) });
  const wordChannel = cmd.match(/^([a-z]+)\s+kanal(?:i|a|ini|ina)?(?:\s+(?:ac|gec|koy|getir))?$/);
  if (wordChannel?.[1] && TR_NUMBER_WORDS[wordChannel[1]]) {
    return tvCall('channel_number', { level: TR_NUMBER_WORDS[wordChannel[1]] });
  }
  if (/^(?:kanal(?:i)?\s+(?:degistir|yukari|ileri|sonraki|atla|gec)|sonraki\s+kanal(?:a)?(?:\s+gec)?|kanal\s+ileri)$/.test(cmd)) {
    return tvCall('channel_up');
  }
  if (/^(?:kanal(?:i)?\s+(?:asagi|geri|onceki)|onceki\s+kanal(?:a)?(?:\s+(?:gec|don))?)$/.test(cmd)) {
    return tvCall('channel_down');
  }
  // "ATV 5" / "ATV kanalı 5" / "ATV 5. kanalda" → kanalı öğren ve aç.
  const learn = cmd.match(/^([a-z][a-z0-9 ]{1,18}?)\s+(?:kanali\s+)?(\d{1,4})\s*(?:\.|nci|inci|uncu)?(?:\s+kanal(?:da|dir|dadir)?)?$/);
  if (learn?.[1] && learn[2] && (explicitTv || tvMode || /kanal/.test(cmd)) && !/^ses/.test(learn[1])) {
    return tvCall('channel', { query: learn[1].trim(), level: Number(learn[2]) });
  }
  // Öğrenilmiş kanal adı ("ATV'yi aç", "canlı TV'ye geç ATV'yi aç").
  for (const name of [...channelNames].sort((a, b) => b.length - a.length)) {
    const re = new RegExp(`(?:^|\\s)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s+(?:yi|i|u|yu|ye|ya|kanali|kanalini|kanalina))?(?:\\s|$)`);
    // Kanal adı "TV" içerebilir ("show tv"): adı ham cümlede ara.
    if (re.test(rawCmd) && /(?:ac|gec|koy|getir|izle|kanal)/.test(rawCmd) && rawCmd.split(' ').length <= 9) {
      return tvCall('channel', { query: name });
    }
  }
  const namedUnknown = cmd.match(/^(?:(?:canli|normal)\s+(?:tv|yayin)\w*\s+(?:gec\w*|ac)\s+)?([a-z][a-z0-9]{1,10}(?:\s+[a-z0-9]{1,8})?)\s+kanal(?:i|ini|ina)\s+(?:ac|gec|koy|getir)$/);
  if (namedUnknown?.[1]) return tvCall('channel', { query: namedUnknown[1] });

  if (!tv) return null;

  // Canlı / normal TV yayını.
  const rawNoFill = words.filter((w) => !TV_REMOTE_FILLERS.has(w)).join(' ');
  if (
    /^(?:(?:normal|canli)\s+(?:tv|yayin|televizyon)\w*(?:\s+(?:ye|ya|e|a))?|tv\s+modu\w*|kanallar\w*)(?:\s+(?:gec|ac|don|gel)\w*)?$/.test(
      rawNoFill
    )
  ) {
    return tvCall('open_app', { app: 'canlı tv' });
  }
  // Ses.
  const volSet = cmd.match(/^ses(?:i|ini)?\s+(\d{1,3})\s*(?:e|a|ye|ya)?(?:\s+(?:yap|ayarla|olsun|getir|cek|indir|cikar))?$/);
  if (volSet?.[1]) return tvCall('volume_set', { level: Number(volSet[1]) });
  if (/(?:^|\s)(?:sustur|sessize\s+al|ses(?:i|ini)?\s+(?:kapat|kes))$/.test(cmd)) return tvCall('mute');
  // TV ses ölçeği 0-100, tuş başı 1 birim: kademeler fark edilir olmalı.
  const volumeSteps = /\bcok\b/.test(rawCmd)
    ? 20
    : /\b(?:biraz|bi|az|azicik)\b/.test(rawCmd)
      ? 5
      : 10;
  if (/^(?:ses(?:i|ini)?\s+(?:(?:geri|daha|cok|bir|az)\s+)*(?:ac|yukselt|arttir|artir|yukari)|sessizden\s+cikar)$/.test(cmd)) {
    return tvCall('volume_up', { repeat: volumeSteps });
  }
  if (/^ses(?:i|ini)?\s+(?:(?:daha|cok|bir|az)\s+)*(?:kis|azalt|dusur|asagi|indir)$/.test(cmd)) {
    return tvCall('volume_down', { repeat: volumeSteps });
  }
  // Oynatma.
  if (/^(?:durdur|duraklat|dur|beklet|stop|pause)(?:\s+(?:videoyu|filmi|diziyi|muzigi|sarkiyi|yayini|onu))?$/.test(cmd)) {
    return tvCall('pause');
  }
  if (/^(?:devam(?:\s+et(?:tir)?)?|oynat|baslat|play|kaldigi\s+yerden\s+devam\s+et)$/.test(cmd)) return tvCall('play');
  if (/^ileri\s+sar$/.test(cmd)) return tvCall('fast_forward');
  if (/^geri\s+sar$/.test(cmd)) return tvCall('rewind');
  if (/^(?:sonraki|siradaki|sonrakine\s+gec|sonraki\s+(?:sarki|bolum|video|parca)(?:ya|ye)?(?:\s+gec)?)$/.test(cmd)) {
    return tvCall('next');
  }
  if (/^(?:onceki|oncekine\s+(?:don|gec)|onceki\s+(?:sarki|bolum|video|parca)(?:ya|ye)?(?:\s+(?:don|gec))?)$/.test(cmd)) {
    return tvCall('previous');
  }
  // Yön tuşları (ör. "iki kere aşağı", "aşağı aşağı").
  const dirWords = cmd.replace(/\b(?:\d{1,2}|bir|iki|uc|dort|bes|alti|yedi|sekiz|dokuz|on)\s+(?:kere|kez|defa|adim|tane)\b/, '').trim();
  const dirMatch = dirWords.match(/^((?:(?:yukari|asagi|saga|sag|sola|sol)\s*)+)(?:\s+(?:git|gel|in|cik|kay|bas))?$/);
  if (dirMatch?.[1]) {
    const tokens = dirMatch[1].trim().split(/\s+/);
    const first = tokens[0] as string;
    if (tokens.every((t) => t === first)) {
      const action = first.startsWith('yuk') ? 'up' : first.startsWith('asa') ? 'down' : first.startsWith('sag') ? 'right' : 'left';
      const repeat = parseCount(cmd) ?? tokens.length;
      return tvCall(action, repeat > 1 ? { repeat } : {});
    }
  }
  if (/^(?:tamam|sec|onayla|gir|ok|enter|bunu\s+ac|onu\s+ac|ac\s+onu|bas)$/.test(cmd)) return tvCall('ok');
  if (/^(?:geri(?:\s+(?:don|git|gel|bas))?|cik|bir\s+onceki\s+ekran)$/.test(cmd)) return tvCall('back');
  if (/^(?:ana\s*(?:ekran|sayfa)\w*(?:\s+(?:don|git|gec))?|home)$/.test(cmd)) return tvCall('home');
  if (/^menu(?:yu|\s+ac)?(?:\s+ac)?$/.test(cmd)) return tvCall('menu');
  if (/^(?:kaynak|giris\s+kaynagi|kaynak\s+degistir|hdmi)$/.test(cmd)) return tvCall('input_source');
  if (/^(?:uyu|uyku\s+moduna\s+gec|kapan)$/.test(cmd)) return tvCall('power_off');
  if (/^(?:ac|uyan)$/.test(cmd) && explicitTv) return tvCall('power_on');
  // Ekranı görme: "ekranda ne var", "şimdi değil'e bas", "devam et yazısına tıkla".
  if (
    /^(?:ekran(?:da|inda)?\s+(?:ne(?:ler)?\s+(?:var|yaziyor|goruyorsun|oluyor))|ne\s+goruyorsun|ekran(?:i|a)\s+(?:anlat|oku|bak))/.test(
      cmd
    )
  ) {
    return tvCall('screen_describe');
  }
  const screenPhrase = kept.join(' ').trim();
  if (
    /\s(?:bas|tikla|sec|secer\s+misin|basar\s+misin|tiklar\s+misin|uzerine\s+gel|ustune\s+gel)$/.test(cmd) &&
    screenPhrase.split(' ').length >= 2
  ) {
    return tvCall('screen', { query: screenPhrase });
  }
  // Arama.
  const search = cmd.match(/^(?:ara|bul)\s+(.{2,60})$/) ?? cmd.match(/^(.{2,60}?)\s+(?:ara|arat|bul)$/);
  if (search?.[1]) return tvCall('search', { query: search[1] });
  // YouTube / Spotify / şarkı ("YouTube'dan X aç") uygulama açmadan önce denenir.
  const media = matchTvMediaPlay(`tv de ${cmd}`);
  if (media) return media;
  // Uygulama (TV modunda TV'deki uygulama).
  const appOpen = cmd.match(/^(.+?)\s+(?:ac|baslat|calistir|gir|aç)$/);
  if (appOpen?.[1]) {
    const mapping = resolveTvAppTarget(appOpen[1]);
    if (mapping && appOpen[1].split(' ').length <= 4) return tvCall('open_app', { app: mapping.displayName });
    // TV'de uygulama olmayan "X aç" kanal adıdır ("TRT 1 aç"); bilinmiyorsa numarası sorulur.
    if (appOpen[1].split(' ').length <= 3 && !/^(?:ses|tv|televizyon|youtube|spotify|video|sarki)/.test(appOpen[1])) {
      return tvCall('channel', { query: appOpen[1] });
    }
  }
  // Uygulama içinde gezinme ("S Sport'ta canlı yayını aç", "oradan ikinci bölüme gir"): ekrana bakarak yap.
  if (/\s(?:ac|gir|git|gec|oynat|izle|baslat|sec)$/.test(cmd) && screenPhrase.split(' ').length >= 2) {
    return tvCall('screen', { query: screenPhrase });
  }
  return null;
}

export function matchFastPath(input: FastPathMatchInput): FastPathMatch | null {
  const raw = input.userText.trim();
  if (!raw) return null;
  if (input.hasAttachments) return null;
  if (input.targetConversationId?.trim()) return null;

  const multi = matchMultipleCommands(input, raw);
  if (multi) return multi;
  return matchSingleFastPath(input, raw);
}

const CLAUSE_CONNECTOR_RE = /\s+(?:ve|sonra|ardindan|daha\s+sonra|bir\s+de|bide|ayrica|hem\s+de|ondan\s+sonra)\s+/g;

/** Cümleyi noktalama ve bağlaçlardan komut parçalarına böler (en çok 4 parça). */
export function splitCommandClauses(raw: string): string[] {
  const parts: string[] = [];
  for (const piece of raw.split(/[.!?;,]+/)) {
    const folded = foldTurkish(piece);
    if (!folded) continue;
    for (const clause of ` ${folded} `.split(CLAUSE_CONNECTOR_RE)) {
      const trimmed = clause.trim();
      if (trimmed) parts.push(trimmed);
    }
  }
  return parts;
}

/**
 * "Videoyu devam ettir, biraz da sesini yükselt" gibi birden fazla komutu LLM'siz çözer.
 * Yalnızca HER parça tek başına bir eylem olarak tanınırsa eşleşir; aksi halde (ör. araya
 * "video devam etmiyor" gibi bir cümle girerse) yönlendiriciye bırakılır.
 */
function matchMultipleCommands(input: FastPathMatchInput, raw: string): FastPathMatch | null {
  const clauses = splitCommandClauses(raw);
  if (clauses.length < 2 || clauses.length > 4) return null;
  const calls: CommandHubActionCall[] = [];
  let tvMode = input.tvMode === true;
  for (const clause of clauses) {
    const match = matchSingleFastPath({ ...input, tvMode }, clause);
    if (match?.kind !== 'action_call') return null;
    calls.push(match.actionCall);
    // "TV'de YouTube'u aç ve sesi aç": ilk TV komutundan sonra kalan parçalar da TV'ye gider.
    if (match.actionCall.action === 'tv_control') tvMode = true;
  }
  // Kanal komutu canlı yayına kendisi geçer: önündeki "canlı TV'ye geç" adımı gereksizdir.
  const tvAction = (call: CommandHubActionCall) =>
    call.action === 'tv_control' ? String(call.args['action'] ?? '') : '';
  const merged = calls.filter(
    (call, index) =>
      !(
        tvAction(call) === 'open_app' &&
        /canli tv|canlı tv/i.test(String(call.args['app'] ?? '')) &&
        calls.slice(index + 1).some((next) => /^channel/.test(tvAction(next)))
      )
  );
  const first = merged[0];
  if (!first) return null;
  if (merged.length === 1) return { kind: 'action_call', actionCall: first };
  return { kind: 'action_calls', actionCalls: merged };
}

function matchSingleFastPath(input: FastPathMatchInput, raw: string): FastPathMatch | null {

  // 1. Bekleyen ajan izni varsa kısa "izin ver / onayla / reddet" yanıtını anında yakala.
  if ((input.pendingPermissionsCount ?? 0) > 0) {
    const permDecision = detectPermissionVoiceReply(raw);
    if (permDecision === 'approve') {
      return { kind: 'permission_decision', approved: true };
    }
    if (permDecision === 'reject') {
      return { kind: 'permission_decision', approved: false };
    }
  }

  // 2. Atlas hızlı not alma ("Atlas'a not al: ..." / "Atlas not: ...") — not metni serbest olabilir.
  const atlasNoteMatch = raw.match(ATLAS_NOTE_PREFIX_RE);
  if (atlasNoteMatch?.[1]) {
    const noteText = atlasNoteMatch[1].trim();
    if (noteText.length >= 2) {
      return {
        kind: 'action_call',
        actionCall: {
          action: 'atlas_note',
          args: { text: noteText, target: 'card' },
        },
      };
    }
  }

  const foldedFull = foldTurkish(raw);
  if (!foldedFull) return null;

  // 3. Kısa sohbet: selam, hal hatır, teşekkür, yalın hitap ("N'aber kanka?", "Adamsın lan", "Sovra?")
  const smallTalk = matchSmallTalk(foldedFull);
  if (smallTalk) {
    return { kind: 'instant_reply', intent: smallTalk.intent, reply: smallTalk.reply };
  }

  const cmd = stripVocativePrefix(foldedFull);
  if (!cmd) return null;

  // Akıllı robot süpürge ve akıllı ev cihazı komutları TV modundan önce değerlendirilir.
  const vacuumMatch = matchVacuumAction(cmd);
  if (vacuumMatch) {
    return vacuumMatch;
  }
  const smartHomeMatch = matchSmartHomeAction(cmd);
  if (smartHomeMatch) {
    return smartHomeMatch;
  }

  // Sesli TV kumandası (TV modu / kanal / açık TV ifadeleri) LLM'siz anında çalışır.
  const tvRemoteCall = matchTvRemote(
    cmd,
    input.tvMode === true,
    input.tvChannelNames ?? [],
    input.tvPendingChannel ?? ''
  );
  if (tvRemoteCall) {
    return { kind: 'action_call', actionCall: tvRemoteCall };
  }

  // TV'de YouTube / Spotify / şarkı isteği LLM'siz anında çalışır.
  const tvMediaCall = matchTvMediaPlay(cmd);
  if (tvMediaCall) {
    return { kind: 'action_call', actionCall: tvMediaCall };
  }

  // YouTube'da tek video açma ("git", "ve" gibi sözcükler içerse de) LLM'siz anında çalışır.
  const youtubeCall = matchYoutubePlay(cmd);
  if (youtubeCall) {
    return { kind: 'action_call', actionCall: youtubeCall };
  }

  // Proje/kodlama işi veya çok adımlı bağlaç içeren cümleleri Hydrogen'e bırak.
  if (PROJECT_OR_TASK_GUARD_RE.test(cmd) || MULTI_PART_CONNECTOR_RE.test(cmd)) {
    return null;
  }

  const words = cmd.split(' ').filter(Boolean);
  if (words.length > 10) return null;

  // 4. Saat ve tarih sorguları (0 ms)
  if (/^(?:su\s+an\s+)?(?:saat\s+kac(?:\s+oldu)?|saati\s+soyle)$/.test(cmd)) {
    return {
      kind: 'instant_reply',
      intent: 'chat',
      reply: formatCurrentTimeTr((input.now ?? Date.now)()),
    };
  }
  if (
    /^(?:bugun\s+(?:ayin\s+kaci|gunlerden\s+ne|tarih\s+ne|hangi\s+gun)|tarih\s+ne|hangi\s+gundeyiz|ayin\s+kaci)$/.test(
      cmd
    )
  ) {
    return {
      kind: 'instant_reply',
      intent: 'chat',
      reply: formatCurrentDateTr((input.now ?? Date.now)()),
    };
  }

  // 5. Fener / flaş
  if (/^(?:el\s+)?(?:feneri|fener|flasi|flas)\s+ac$/.test(cmd)) {
    return {
      kind: 'action_call',
      actionCall: {
        action: 'phone_action',
        args: { operation: 'device_control', setting: 'flashlight', value: 'on' },
      },
    };
  }
  if (/^(?:el\s+)?(?:feneri|fener|flasi|flas)\s+kapat$/.test(cmd)) {
    return {
      kind: 'action_call',
      actionCall: {
        action: 'phone_action',
        args: { operation: 'device_control', setting: 'flashlight', value: 'off' },
      },
    };
  }

  // 6. TV kontrol (genel ses/medya kurallarından önce değerlendirilir)
  const tvCall = matchTvAction(cmd);
  if (tvCall) {
    return { kind: 'action_call', actionCall: tvCall };
  }

  // 7. Ses ve medya kontrolü
  const mediaCall = matchVolumeOrMediaAction(cmd, input.channel);
  if (mediaCall) {
    return { kind: 'action_call', actionCall: mediaCall };
  }

  // 8. Mobil kanalda doğrudan uygulama açma, zamanlayıcı ve alarm
  if (input.channel === 'mobile') {
    const mobileCall = matchMobileAppOrClockAction(cmd);
    if (mobileCall) {
      return { kind: 'action_call', actionCall: mobileCall };
    }
  }

  // 9. Kullanım limitleri
  if (
    /^(?:kullanim\s+limitlerim|kullanim\s+limitleri|limitlerim(?:\s+ne\s+durumda)?|kotam\s+ne\s+kadar|kotalarim\s+ne\s+durumda|kota\s+durumu)$/.test(
      cmd
    )
  ) {
    return {
      kind: 'action_call',
      actionCall: { action: 'get_usage_limits', args: {} },
    };
  }

  // 10. Aktif sohbetler / çalışan işler
  if (
    /^(?:aktif\s+isler(?:\s+neler)?|aktif\s+sohbetler(?:\s+neler)?|hangi\s+sohbetler\s+calisiyor|calisan\s+isler(?:\s+var\s+mi|\s+neler)?|su\s+an\s+calisan\s+is\s+var\s+mi)$/.test(
      cmd
    )
  ) {
    return {
      kind: 'action_call',
      actionCall: { action: 'list_active_chats', args: {} },
    };
  }

  // 11. Canlı sistem kokpiti (Huawei, Can SellerAI, DropNio, genel sistemler)
  if (/^huawei(?:\s+sunucusu)?\s+(?:ne\s+durumda|ayakta\s+mi|calisiyor\s+mu|nasil)$/.test(cmd)) {
    return {
      kind: 'action_call',
      actionCall: { action: 'system_cockpit', args: { target: 'huawei' } },
    };
  }
  if (
    /^(?:can\s*seller\s*ai|cansellerai)\s+(?:ayakta\s+mi|calisiyor\s+mu|ne\s+durumda|nasil)$/.test(
      cmd
    )
  ) {
    return {
      kind: 'action_call',
      actionCall: { action: 'system_cockpit', args: { target: 'cansellerai' } },
    };
  }
  if (/^(?:drop\s*nio|dropnio)\s+(?:calisiyor\s+mu|ayakta\s+mi|ne\s+durumda|nasil)$/.test(cmd)) {
    return {
      kind: 'action_call',
      actionCall: { action: 'system_cockpit', args: { target: 'dropnio' } },
    };
  }
  if (
    /^(?:sistemler\s+ne\s+durumda|sunucular\s+(?:nasil|ne\s+durumda)|servisler\s+ne\s+durumda|sistem\s+durumu)$/.test(
      cmd
    )
  ) {
    return {
      kind: 'action_call',
      actionCall: { action: 'system_cockpit', args: { target: 'all' } },
    };
  }

  return null;
}
