import { getHeySovraClient } from './heySovra-client';
import type { HeySovraState } from './types';

type VerifySpeakerFn = (input: {
  pcm16Base64: string;
  sampleRate?: number;
}) => Promise<{ verified: boolean; checked: boolean; score: number | null }>;

export type SpeakerCheckVerdict = 'owner' | 'foreign' | 'unknown';

export const FOREIGN_VOICE_NOTICE = 'Senin sesin değildi, yok saydım.';

/**
 * Verilen 16 kHz PCM16 ses örneğini kayıtlı ses parmak iziyle karşılaştırır.
 *
 * Kilit kapalıysa, ses parmak izi yoksa, veri boş/çok kısaysa veya doğrulama servisi
 * yanıt vermezse `'unknown'` döner.
 */
export async function checkSpeakerPcm(
  pcm16Base64: string,
  sampleRate: number,
  state: Pick<HeySovraState, 'speakerLockEnabled' | 'speakerEnrolled'>
): Promise<SpeakerCheckVerdict> {
  if (state.speakerLockEnabled !== true || state.speakerEnrolled !== true) return 'unknown';
  if (!pcm16Base64 || pcm16Base64.length < 16) return 'unknown';
  try {
    const client = await getHeySovraClient();
    const extras = client as unknown as { verifySpeaker?: VerifySpeakerFn };
    if (typeof extras.verifySpeaker !== 'function') return 'unknown';
    const result = await extras.verifySpeaker({
      pcm16Base64,
      sampleRate,
    });
    if (result.checked !== true) return 'unknown';
    return result.verified === true ? 'owner' : 'foreign';
  } catch {
    return 'unknown';
  }
}

/**
 * "Yalnızca benim sesim" açıkken, uygulamanın kendiliğinden açtığı mikrofonda (cevaptan sonra
 * otomatik dinleme veya sesli uyandırma) yakalanan sesin başkasına (TV, başka biri) ait olup olmadığını söyler.
 *
 * Kilit kapalıysa, ses parmak izi yoksa veya kontrol yapılamazsa `false` döner; asistanın
 * yanlışlıkla susmasındansa bir kez fazla cevap vermesi tercih edilir.
 */
export async function isForeignVoiceClip(
  clip: { pcm16Base64: string; sampleRate: number },
  state: Pick<HeySovraState, 'speakerLockEnabled' | 'speakerEnrolled'>
): Promise<boolean> {
  return (await checkSpeakerPcm(clip.pcm16Base64, clip.sampleRate, state)) === 'foreign';
}
