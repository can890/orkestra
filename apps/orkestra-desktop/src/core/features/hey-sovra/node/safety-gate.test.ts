import { describe, expect, it } from 'vitest';
import {
  buildConfirmationQuestion,
  detectConfirmationVoiceReply,
  detectPermissionVoiceReply,
  requiresSafetyConfirmation,
  SAFETY_CONFIRMATION_TTL_MS,
  SafetyConfirmationGate,
} from './safety-gate';

describe('detectConfirmationVoiceReply', () => {
  it('recognizes Turkish affirmative voice replies', () => {
    for (const phrase of [
      'evet',
      'Evet!',
      'onayla',
      'Onaylıyorum',
      'tamam yap',
      'devam et',
      'olur',
      'yap',
      'Hey Sovra, evet onayla',
      'Sovra tamam yap',
    ]) {
      expect(detectConfirmationVoiceReply(phrase), phrase).toBe('approve');
    }
  });

  it('recognizes Turkish negative replies and prioritizes negation when mixed', () => {
    for (const phrase of [
      'hayır',
      'Hayır yapma',
      'iptal',
      'iptal et',
      'vazgeç',
      'vazgeçtim',
      'yapma',
      'reddet',
      'izin verme',
      'evet değil hayır',
      'tamam iptal et',
    ]) {
      expect(detectConfirmationVoiceReply(phrase), phrase).toBe('reject');
    }
  });

  it('returns null for unrelated or overly long sentences', () => {
    expect(detectConfirmationVoiceReply('')).toBeNull();
    expect(detectConfirmationVoiceReply('Bugün hava nasıl olacak acaba')).toBeNull();
    expect(
      detectConfirmationVoiceReply(
        'evet ama önce bana şu projenin son beş commit mesajını tek tek okuyabilir misin'
      )
    ).toBeNull();
  });
});

describe('detectPermissionVoiceReply', () => {
  it('detects short Turkish permission approval and rejection utterances', () => {
    expect(detectPermissionVoiceReply('izin ver')).toBe('approve');
    expect(detectPermissionVoiceReply('Onayla')).toBe('approve');
    expect(detectPermissionVoiceReply('evet izin ver')).toBe('approve');
    expect(detectPermissionVoiceReply('reddet')).toBe('reject');
    expect(detectPermissionVoiceReply('izin verme')).toBe('reject');
    expect(detectPermissionVoiceReply('hayır reddet')).toBe('reject');
    expect(detectPermissionVoiceReply('Can Seller AI projesine yeni özellik ekle')).toBeNull();
  });
});

describe('requiresSafetyConfirmation & buildConfirmationQuestion', () => {
  it('classifies risky actions and honors explicit requiresConfirmation flag', () => {
    expect(requiresSafetyConfirmation('cancel_chat')).toBe(true);
    expect(requiresSafetyConfirmation('dial_contact')).toBe(true);
    expect(requiresSafetyConfirmation('create_project')).toBe(true);
    expect(requiresSafetyConfirmation('mac_shell_action')).toBe(true);
    expect(requiresSafetyConfirmation('delete_action')).toBe(true);
    expect(requiresSafetyConfirmation('send_external_message')).toBe(true);
    expect(requiresSafetyConfirmation('atlas_close_open_item')).toBe(true);
    expect(requiresSafetyConfirmation('atlas_handoff_write')).toBe(true);
    expect(requiresSafetyConfirmation('media_generate_video')).toBe(true);
    expect(requiresSafetyConfirmation('media_generate_credit')).toBe(true);
    expect(requiresSafetyConfirmation('hermes_forward_note')).toBe(true);
    expect(requiresSafetyConfirmation('list_active_chats')).toBe(false);
    expect(requiresSafetyConfirmation('tv_control')).toBe(false);
    expect(requiresSafetyConfirmation('system_cockpit')).toBe(false);
    expect(requiresSafetyConfirmation('atlas_note')).toBe(false);
    expect(requiresSafetyConfirmation('mac_open_app', { requiresConfirmation: true })).toBe(true);
  });

  it('formats a clean single-sentence Turkish confirmation question', () => {
    expect(buildConfirmationQuestion('Aktif sohbeti durdurmak istiyorum.')).toBe(
      'Aktif sohbeti durdurmak istiyorum. Onaylıyor musun?'
    );
    expect(buildConfirmationQuestion('Bunu sileyim mi?')).toBe('Bunu sileyim mi?');
  });
});

describe('SafetyConfirmationGate', () => {
  it('isolates pending confirmations per channel and expires them after 90s TTL', () => {
    let now = 1_700_000_000_000;
    let seq = 0;
    const gate = new SafetyConfirmationGate<{ target: string }>({
      now: () => now,
      randomId: () => `conf-${++seq}`,
    });

    const desktopRec = gate.queue({
      channel: 'desktop',
      actionType: 'cancel_chat',
      summary: 'Aktif turu durdurmak istiyorum.',
      payload: { target: 'conv-1' },
    });
    const mobileRec = gate.queue({
      channel: 'mobile',
      actionType: 'dial_contact',
      summary: 'Annemi aramak istiyorum.',
      payload: { target: 'Annem' },
    });

    expect(desktopRec.id).toBe('conf-1');
    expect(desktopRec.expiresAt).toBe(now + SAFETY_CONFIRMATION_TTL_MS);
    expect(gate.toContractState('desktop')).toEqual({
      id: 'conf-1',
      actionType: 'cancel_chat',
      summary: 'Aktif turu durdurmak istiyorum.',
      createdAt: now,
      expiresAt: now + SAFETY_CONFIRMATION_TTL_MS,
    });
    expect(gate.toContractState('mobile')?.id).toBe(mobileRec.id);

    // Yanlış ID ile tüketilemez
    expect(gate.consume('desktop', 'wrong-id')).toBeNull();
    expect(gate.getPending('desktop')?.id).toBe('conf-1');

    // Doğru ID ile yalnızca masaüstü tüketilir, mobil kalır
    expect(gate.consume('desktop', 'conf-1')?.payload.target).toBe('conv-1');
    expect(gate.getPending('desktop')).toBeNull();
    expect(gate.getPending('mobile')?.id).toBe('conf-2');

    // 90 saniye geçince mobil onayı otomatik düşer
    now += SAFETY_CONFIRMATION_TTL_MS + 1;
    expect(gate.getPending('mobile')).toBeNull();
    expect(gate.toContractState('mobile')).toBeNull();
  });
});
