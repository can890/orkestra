import { Button, Dialog } from '@orkestra/ui/react/primitives';
import { CalendarClock } from 'lucide-react';
import { useState } from 'react';
import { useModalController } from '@core/manifests/browser/modal-api';
import { ConfirmButton } from '@core/primitives/keybindings/browser/confirm-button';
import { defineModal } from '@core/primitives/modals/react';

export type CustomSnoozeModalArgs = {
  taskName: string;
};

function toLocalDateInput(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function toLocalTimeInput(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function inMinutes(minutes: number): Date {
  return new Date(Date.now() + minutes * 60_000);
}

function defaultTomorrowMorning(): Date {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(9, 30, 0, 0);
  return d;
}

function tonightAt20(): Date {
  const d = new Date();
  if (d.getHours() >= 20) d.setDate(d.getDate() + 1);
  d.setHours(20, 0, 0, 0);
  return d;
}

function nextMondayMorning(): Date {
  const d = new Date();
  const daysUntilMon = (8 - d.getDay()) % 7 || 7;
  d.setDate(d.getDate() + daysUntilMon);
  d.setHours(9, 0, 0, 0);
  return d;
}

function parseLocalDateTime(dateStr: string, timeStr: string): number {
  const dateParts = dateStr.split('-').map(Number);
  const timeParts = timeStr.split(':').map(Number);
  if (dateParts.length !== 3 || timeParts.length < 2) return Number.NaN;
  const [year, month, day] = dateParts;
  const [hours, minutes] = timeParts;
  if (
    !Number.isFinite(year) ||
    !Number.isFinite(month) ||
    !Number.isFinite(day) ||
    !Number.isFinite(hours) ||
    !Number.isFinite(minutes)
  ) {
    return Number.NaN;
  }
  return new Date(year!, month! - 1, day!, hours!, minutes!, 0, 0).getTime();
}

export function CustomSnoozeModal({ taskName }: CustomSnoozeModalArgs) {
  const { complete, dismiss } = useModalController('customSnoozeModal');
  const [dateStr, setDateStr] = useState(() => toLocalDateInput(defaultTomorrowMorning()));
  const [timeStr, setTimeStr] = useState(() => toLocalTimeInput(defaultTomorrowMorning()));
  const [error, setError] = useState<string | null>(null);

  const applyPreset = (d: Date) => {
    setDateStr(toLocalDateInput(d));
    setTimeStr(toLocalTimeInput(d));
    setError(null);
  };

  const submitCustomSnooze = () => {
    const ms = parseLocalDateTime(dateStr, timeStr);
    if (!Number.isSafeInteger(ms) || ms <= Date.now() + 10_000) {
      setError('Lütfen şu andan ileri bir tarih ve saat seçin.');
      return;
    }
    complete(ms);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    submitCustomSnooze();
  };

  return (
    <form onSubmit={handleSubmit}>
      <Dialog.Header showCloseButton={false}>
        <Dialog.Title className="flex items-center gap-2">
          <CalendarClock className="size-4 text-sky-400" />
          Özel tarih / saat erteleme
        </Dialog.Title>
        <Dialog.Description className="truncate text-xs text-foreground-muted">
          {taskName}
        </Dialog.Description>
      </Dialog.Header>

      <Dialog.Body className="flex flex-col gap-3 pt-0">
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => applyPreset(inMinutes(30))}
            className="cursor-pointer rounded-md border border-white/[0.1] bg-white/[0.04] px-2.5 py-1 text-[11px] text-foreground-muted transition-colors hover:bg-white/[0.09] hover:text-foreground"
          >
            30 dk sonra
          </button>
          <button
            type="button"
            onClick={() => applyPreset(tonightAt20())}
            className="cursor-pointer rounded-md border border-white/[0.1] bg-white/[0.04] px-2.5 py-1 text-[11px] text-foreground-muted transition-colors hover:bg-white/[0.09] hover:text-foreground"
          >
            Bu akşam 20:00
          </button>
          <button
            type="button"
            onClick={() => applyPreset(defaultTomorrowMorning())}
            className="cursor-pointer rounded-md border border-white/[0.1] bg-white/[0.04] px-2.5 py-1 text-[11px] text-foreground-muted transition-colors hover:bg-white/[0.09] hover:text-foreground"
          >
            Yarın 09:30
          </button>
          <button
            type="button"
            onClick={() => applyPreset(nextMondayMorning())}
            className="cursor-pointer rounded-md border border-white/[0.1] bg-white/[0.04] px-2.5 py-1 text-[11px] text-foreground-muted transition-colors hover:bg-white/[0.09] hover:text-foreground"
          >
            Pazartesi 09:00
          </button>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-1 text-[11px] text-foreground-muted">
            <span>Tarih</span>
            <input
              type="date"
              value={dateStr}
              min={toLocalDateInput(new Date())}
              onChange={(e) => {
                setDateStr(e.target.value);
                setError(null);
              }}
              className="h-8 rounded-md border border-white/[0.12] bg-[#0c0c0e] px-2.5 text-xs text-foreground outline-none focus:border-sky-400/70"
              required
            />
          </label>
          <label className="flex flex-col gap-1 text-[11px] text-foreground-muted">
            <span>Saat</span>
            <input
              type="time"
              value={timeStr}
              onChange={(e) => {
                setTimeStr(e.target.value);
                setError(null);
              }}
              className="h-8 rounded-md border border-white/[0.12] bg-[#0c0c0e] px-2.5 text-xs text-foreground outline-none focus:border-sky-400/70"
              required
            />
          </label>
        </div>

        {error && <p className="text-[11px] text-red-400">{error}</p>}
      </Dialog.Body>

      <Dialog.Footer>
        <Button type="button" variant="secondary" onClick={dismiss}>
          İptal
        </Button>
        <ConfirmButton type="submit" variant="primary">
          Ertele
        </ConfirmButton>
      </Dialog.Footer>
    </form>
  );
}

export const customSnoozeModal = defineModal<number>()({
  id: 'customSnoozeModal',
  component: CustomSnoozeModal,
  size: 'sm',
});
