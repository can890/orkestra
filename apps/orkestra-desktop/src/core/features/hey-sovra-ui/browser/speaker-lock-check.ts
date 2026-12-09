import { getHeySovraClient } from './heySovra-client';
import type { HeySovraState } from './types';

type VerifySpeakerFn = (input: {
  pcm16Base64: string;
  sampleRate?: number;
}) => Promise<{ verified: boolean; checked: boolean; score: number | null }>;

export const FOREIGN_VOICE_NOTICE = 'Senin sesin değildi, yok saydım.';

/**
 * "Yalnızca benim sesim" açıkken, uygulamanın kendiliğinden açtığı mikrofonda (cevaptan sonra
 * otomatik dinleme) yakalanan sesin başkasına (TV, başka biri) ait olup olmadığını söyler.
 *
 * Kilit kapalıysa, ses parmak izi yoksa veya kontrol yapılamazsa `false` döner; asistanın
 * yanlışlıkla susmasındansa bir kez fazla cevap vermesi tercih edilir.
 */
export async function isForeignVoiceClip(
  clip: { pcm16Base64: string; sampleRate: number },
  state: Pick<HeySovraState, 'speakerLockEnabled' | 'speakerEnrolled'>
): Promise<boolean> {
  if (state.speakerLockEnabled !== true || state.speakerEnrolled !== true) return false;
  try {
    const client = await getHeySovraClient();
    const extras = client as unknown as { verifySpeaker?: VerifySpeakerFn };
    if (typeof extras.verifySpeaker !== 'function') return false;
    const result = await extras.verifySpeaker({
      pcm16Base64: clip.pcm16Base64,
      sampleRate: clip.sampleRate,
    });
    return result.checked === true && result.verified === false;
  } catch {
    return false;
  }
}
