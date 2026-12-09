import { useEffect, useRef, useState } from 'react';
import { triggerHaptic } from '@/core/native-bridge';
import { TrashIcon } from './icons';
import { Row } from './kit';

/** İkinci dokunuşun beklendiği süre; dolunca düğme ilk hâline döner. */
const CONFIRM_WINDOW_MS = 4_000;

/**
 * Satır menüsündeki iki adımlı "Sohbeti sil": ilk dokunuş onay ister, ikinci dokunuş siler.
 * Yalnız sohbet kayıtları silinir; görevin kod klasörü ve dalı masaüstünde kalır.
 */
export function DeleteChatRow(props: {
  conversationCount: number;
  onDelete: () => Promise<void>;
}) {
  const [phase, setPhase] = useState<'idle' | 'confirm' | 'deleting'>('idle');
  const [error, setError] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    []
  );

  const label =
    props.conversationCount > 1 ? `${props.conversationCount} sohbeti sil` : 'Sohbeti sil';

  const onClick = () => {
    if (phase === 'deleting') return;
    if (phase === 'idle') {
      triggerHaptic('medium');
      setError(null);
      setPhase('confirm');
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setPhase('idle'), CONFIRM_WINDOW_MS);
      return;
    }
    if (timerRef.current) clearTimeout(timerRef.current);
    triggerHaptic('warning');
    setPhase('deleting');
    props.onDelete().catch((err: unknown) => {
      setPhase('idle');
      setError(err instanceof Error && err.message ? err.message : 'Sohbet silinemedi.');
    });
  };

  return (
    <Row
      tone="danger"
      leading={<TrashIcon size={20} />}
      title={
        phase === 'confirm'
          ? 'Silmek için tekrar dokun'
          : phase === 'deleting'
            ? 'Siliniyor…'
            : label
      }
      subtitle={
        error ??
        (phase === 'confirm' ? 'Kod klasörü ve dal silinmez, yalnız sohbet kaybolur.' : undefined)
      }
      onClick={onClick}
    />
  );
}
