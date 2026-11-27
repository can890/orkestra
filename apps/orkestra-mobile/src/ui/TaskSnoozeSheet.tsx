import { useState, type ReactNode } from 'react';
import { SNOOZE_DURATIONS } from '@/core/task-snoozes';
import { ErrorNote } from './components';
import { ClockIcon } from './icons';
import { Button, Sheet } from './kit';

/**
 * Görev işlemleri ve erteleme alt sayfası. Bağlandığı sürece açıktır; Android geri tuşu ve
 * arka plana dokunma `onClose` çağırır (kayıt sürerken kapanmaz).
 */
export function TaskSnoozeSheet(props: {
  title: string;
  subtitle?: ReactNode;
  error: string | null;
  /** Ertelemenin üstünde gösterilecek ek işlemler (ör. "Sohbeti aç"). */
  children?: ReactNode;
  /** Görev zaten erteliyse: süre seçenekleri yerine "Uyandır" gösterilir. */
  snoozedUntil?: number | null;
  onWake?: () => Promise<boolean> | void;
  onSelect: (durationMs: number) => Promise<boolean>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<boolean> | void): Promise<void> {
    setBusy(true);
    const saved = await action();
    setBusy(false);
    if (saved !== false) props.onClose();
  }

  const snoozed = typeof props.snoozedUntil === 'number' && props.snoozedUntil > Date.now();

  return (
    <Sheet
      open
      onClose={() => {
        if (!busy) props.onClose();
      }}
      title={props.title}
      subtitle={props.subtitle}
    >
      <div className="tk-sheet">
        {props.children}
        <ErrorNote message={props.error} />
        {snoozed ? (
          <>
            <p className="sv-label tk-sheet-label">
              {new Date(props.snoozedUntil!).toLocaleString('tr-TR', {
                weekday: 'short',
                hour: '2-digit',
                minute: '2-digit',
              })}{' '}
              tarihine kadar ertelendi
            </p>
            <Button
              variant="secondary"
              block
              busy={busy}
              leading={<ClockIcon size={16} />}
              onClick={() => props.onWake && void run(props.onWake)}
            >
              Şimdi uyandır
            </Button>
          </>
        ) : (
          <>
            <p className="sv-label tk-sheet-label">Ertele — bu süre boyunca listeden kalkar</p>
            <div className="tk-snooze-grid">
              {SNOOZE_DURATIONS.map(({ label, value }) => (
                <Button
                  key={value}
                  variant="secondary"
                  disabled={busy}
                  leading={<ClockIcon size={16} />}
                  onClick={() => void run(() => props.onSelect(value))}
                >
                  {label}
                </Button>
              ))}
            </div>
          </>
        )}
      </div>
    </Sheet>
  );
}
