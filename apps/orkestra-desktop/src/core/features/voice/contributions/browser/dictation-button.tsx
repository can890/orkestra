import type { PromptEditorRef } from '@orkestra/ui/react/components';
import { Button, toast, Tooltip } from '@orkestra/ui/react/primitives';
import { LoaderCircle, Mic, MicOff, Square } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { settingsViewDef } from '@core/features/settings/contributions/views';
import { getVoiceClient } from '@core/features/voice/api/browser/client';
import {
  dictationLabel,
  formatElapsed,
  isDictationShortcut,
  transcriptInsertion,
} from '@core/features/voice/browser/dictation-machine';
import { useDictation } from '@core/features/voice/browser/use-dictation';
import { detectPlatformContext } from '@core/primitives/keybindings/api';
import { getNavigation } from '@core/primitives/navigation/browser/navigation-selectors';

// Sohbet kutusu araç çubuğundaki mikrofon düğmesi. Tıklama ya da Mod+Shift+Space kaydı
// başlatır/durdurur; Esc kaydı iptal eder. Yazıya dökülen metin imleç konumuna eklenir.

const isMac = detectPlatformContext().os === 'mac';
const SHORTCUT_LABEL = isMac ? '⌘⇧Space' : 'Ctrl+Shift+Space';

export type DictationButtonProps = {
  editorApiRef: RefObject<PromptEditorRef | null>;
  /** Kısayolun dinlendiği kapsayıcı (sohbet kutusu yuvası). */
  shortcutScope: HTMLElement | null;
  disabled?: boolean;
  /** "Dikte bitince otomatik gönder" açıksa yazdırılan tam metinle gönderimi tetikler. */
  onSubmitAfterDictation?: (text: string) => void;
  /** Kullanıcı gönderim yaptığında aktif dikteyi anında kesmek için durdurucuyu kaydeder. */
  onRegisterStop?: (stop: (() => void) | null) => void;
};

/** Metni imlece ekler; insertText verilen öğe düz metin olarak eklenir (ardından bir boşluk). */
export function insertTranscriptAtCursor(editor: PromptEditorRef, transcript: string): void {
  const { from } = editor.getSelection();
  const insertion = transcriptInsertion(editor.getText().slice(0, from), transcript);
  if (!insertion) return;
  editor.insertMention({
    id: `dictation-${Date.now()}`,
    label: insertion,
    kind: 'custom',
    insertText: insertion,
  });
}

function openVoiceSettings(): void {
  getNavigation().navigate(settingsViewDef({ tab: 'voice' }));
}

export function DictationButton({
  editorApiRef,
  shortcutScope,
  disabled,
  onSubmitAfterDictation,
  onRegisterStop,
}: DictationButtonProps) {
  const liveRangeRef = useRef<{ from: number; to: number; prefix: string } | null>(null);

  const handleLiveStart = useCallback(() => {
    const editor = editorApiRef.current;
    if (!editor) {
      liveRangeRef.current = null;
      return;
    }
    const { from, to } = editor.getSelection();
    liveRangeRef.current = {
      from,
      to,
      prefix: editor.getText().slice(0, from),
    };
  }, [editorApiRef]);

  const handleLiveTranscript = useCallback(
    (text: string) => {
      const editor = editorApiRef.current;
      const live = liveRangeRef.current;
      if (!editor?.replaceTextRange || !live) return;
      const insertion = transcriptInsertion(live.prefix, text);
      const next = editor.replaceTextRange(live.from, live.to, insertion);
      liveRangeRef.current = { from: next.from, to: next.to, prefix: live.prefix };
    },
    [editorApiRef]
  );

  const handleLiveCancel = useCallback(() => {
    const editor = editorApiRef.current;
    const live = liveRangeRef.current;
    liveRangeRef.current = null;
    if (!editor?.replaceTextRange || !live) return;
    if (live.to > live.from) {
      editor.replaceTextRange(live.from, live.to, '');
    }
  }, [editorApiRef]);

  const handleTranscript = useCallback(
    (text: string, meta?: { autoSend?: boolean; wasLive?: boolean }) => {
      const editor = editorApiRef.current;
      const live = liveRangeRef.current;
      liveRangeRef.current = null;
      if (!editor) return;
      if (meta?.wasLive && live && editor.replaceTextRange) {
        const insertion = transcriptInsertion(live.prefix, text);
        if (insertion) {
          editor.replaceTextRange(live.from, live.to, insertion);
        } else if (live.to > live.from) {
          editor.replaceTextRange(live.from, live.to, '');
        }
      } else {
        insertTranscriptAtCursor(editor, text);
      }
      if (meta?.autoSend && onSubmitAfterDictation) {
        const fullText = editor.getText();
        if (fullText.trim()) {
          editor.clear();
          onSubmitAfterDictation(fullText);
          return;
        }
      }
      editor.focus();
    },
    [editorApiRef, onSubmitAfterDictation]
  );
  const handleError = useCallback(
    (message: string, needsSettings: boolean, needsMicrophoneSettings = false) => {
      toast.error('Sesle yazma başarısız', {
        description: message,
        action: needsMicrophoneSettings
          ? {
              label: 'Mikrofon Ayarları',
              onClick: () => void getVoiceClient().then((c) => c.openMicrophoneSettings()),
            }
          : needsSettings
            ? { label: 'Ses ayarları', onClick: openVoiceSettings }
            : undefined,
      });
    },
    []
  );
  const { state, toggle, cancel, abortSilently } = useDictation({
    onLiveStart: handleLiveStart,
    onLiveTranscript: handleLiveTranscript,
    onLiveCancel: handleLiveCancel,
    onTranscript: handleTranscript,
    onError: handleError,
  });

  const stopForSubmit = useCallback(() => {
    liveRangeRef.current = null;
    abortSilently();
  }, [abortSilently]);

  useEffect(() => {
    onRegisterStop?.(stopForSubmit);
    return () => onRegisterStop?.(null);
  }, [onRegisterStop, stopForSubmit]);

  // Kayıt süresini düzenli aralıkla güncelle.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (state.kind !== 'recording') return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [state.kind]);

  useEffect(() => {
    if (!shortcutScope) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isDictationShortcut(event, isMac)) {
        event.preventDefault();
        event.stopPropagation();
        if (!disabled || state.kind === 'recording') toggle();
        return;
      }
      if (
        event.key === 'Escape' &&
        (state.kind === 'recording' || state.kind === 'requesting' || state.kind === 'transcribing')
      ) {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
    };
    shortcutScope.addEventListener('keydown', onKeyDown, { capture: true });
    return () => shortcutScope.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [shortcutScope, toggle, cancel, disabled, state.kind]);

  const recording = state.kind === 'recording';
  const busy = state.kind === 'requesting' || state.kind === 'transcribing';
  const label = dictationLabel(state);

  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        render={
          <Button
            variant="ghost"
            size="xs"
            icon={!recording}
            tone={recording ? 'destructive' : undefined}
            onClick={toggle}
            disabled={(disabled && !recording) || state.kind === 'transcribing'}
            aria-label={label}
            aria-pressed={recording}
            data-dictation-state={state.kind}
          >
            {recording ? (
              <>
                <Square className="animate-pulse" aria-hidden />
                <span className="text-xs tabular-nums">{formatElapsed(now - state.startedAt)}</span>
              </>
            ) : busy ? (
              <LoaderCircle className="animate-spin" aria-hidden />
            ) : state.kind === 'error' ? (
              <MicOff aria-hidden />
            ) : (
              <Mic aria-hidden />
            )}
          </Button>
        }
      />
      <Tooltip.Content>
        {state.kind === 'idle' ? `${label} (${SHORTCUT_LABEL})` : label}
      </Tooltip.Content>
    </Tooltip.Root>
  );
}
