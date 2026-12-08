import { describe, expect, it, vi } from 'vitest';
import {
  base64ToAudioBlob,
  computeRms,
  downsampleToInt16Pcm,
  HeySovraAudioPlayer,
  int16ToBase64,
  type AudioElementLike,
} from './hey-sovra-voice';

describe('hey-sovra-voice yardımcıları', () => {
  it('48 kHz Float32 sesi 16 kHz Int16 PCM dizisine indirger ve base64 üretir', () => {
    const input = new Float32Array(480);
    for (let i = 0; i < input.length; i += 1) {
      input[i] = Math.sin((i / input.length) * Math.PI * 2) * 0.5;
    }

    const pcm = downsampleToInt16Pcm(input, 48_000, 16_000);
    expect(pcm.length).toBe(160);

    const encoded = int16ToBase64(pcm);
    expect(encoded.length).toBeGreaterThan(0);
    expect(computeRms(input)).toBeGreaterThan(0.3);
  });

  it('base64 ses verisini beklenen mime türüyle Blob olarak döner', () => {
    const blob = base64ToAudioBlob(btoa('RIFFtest'), 'audio/wav');
    expect(blob.type).toBe('audio/wav');
    expect(blob.size).toBe(8);
  });

  it('yeni ses çalındığında önceki aktif sesi kesip blob adresini temizler', async () => {
    const created: Array<AudioElementLike & { pause: ReturnType<typeof vi.fn> }> = [];
    const revoked: string[] = [];
    let urlCounter = 0;

    const player = new HeySovraAudioPlayer({
      createAudio: () => {
        const audio = {
          src: '',
          onended: null,
          onerror: null,
          play: vi.fn(async () => {}),
          pause: vi.fn(() => {}),
        };
        created.push(audio);
        return audio;
      },
      createObjectURL: () => `blob:test-${++urlCounter}`,
      revokeObjectURL: (url) => {
        revoked.push(url);
      },
    });

    await player.play('msg-1', btoa('clip-1'), 'audio/wav');
    expect(player.getSnapshot().playingMessageId).toBe('msg-1');

    await player.play('msg-2', btoa('clip-2'), 'audio/wav');
    expect(created[0]?.pause).toHaveBeenCalledTimes(1);
    expect(revoked).toContain('blob:test-1');
    expect(player.getSnapshot().playingMessageId).toBe('msg-2');

    player.stop();
    expect(created[1]?.pause).toHaveBeenCalledTimes(1);
    expect(revoked).toContain('blob:test-2');
    expect(player.getSnapshot().playingMessageId).toBeNull();
  });
});
