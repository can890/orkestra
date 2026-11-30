import { Button, Input, Popover } from '@orkestra/ui/react/primitives';
import { Pause, Play, Repeat, Timer, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  DEFAULT_LOOP_MAX_RUNS,
  formatLoopCountdown,
  formatLoopInterval,
  parseLoopDurationMs,
  type ConversationLoopEntry,
  type ConversationLoopKind,
} from '@core/features/conversations/api/conversation-loop';

const QUICK_INTERVALS: Array<{ label: string; ms: number }> = [
  { label: '1 dk', ms: 60_000 },
  { label: '5 dk', ms: 300_000 },
  { label: '15 dk', ms: 900_000 },
  { label: '30 dk', ms: 1_800_000 },
  { label: '1 sa', ms: 3_600_000 },
];

export interface ConversationLoopPopoverProps {
  loops: readonly ConversationLoopEntry[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultKind?: ConversationLoopKind;
  disabled?: boolean;
  onCreate: (input: {
    kind: ConversationLoopKind;
    intervalMs: number;
    prompt: string;
    maxRuns?: number;
  }) => Promise<boolean>;
  onPause: (id: string) => Promise<void>;
  onResume: (id: string) => Promise<void>;
  onCancel: (id: string) => Promise<void>;
  onTriggerNow: (id: string) => Promise<void>;
}

/**
 * Aynı sohbet içinde tek seferlik zamanlayıcı veya periyodik takip döngüsü kurma menüsü.
 */
export function ConversationLoopPopover({
  loops,
  open,
  onOpenChange,
  defaultKind = 'recurring',
  disabled,
  onCreate,
  onPause,
  onResume,
  onCancel,
  onTriggerNow,
}: ConversationLoopPopoverProps) {
  const [kind, setKind] = useState<ConversationLoopKind>(defaultKind);
  const [intervalMs, setIntervalMs] = useState<number>(300_000);
  const [customInterval, setCustomInterval] = useState('');
  const [maxRuns, setMaxRuns] = useState(String(DEFAULT_LOOP_MAX_RUNS));
  const [prompt, setPrompt] = useState('');
  const [intervalError, setIntervalError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setKind(defaultKind);
      setIntervalError(null);
    }
  }, [open, defaultKind]);

  const activeLoops = loops.filter((l) => l.status === 'active' || l.status === 'paused');

  const handleSubmit = async () => {
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt || busy) return;
    const resolvedInterval = customInterval.trim()
      ? parseLoopDurationMs(customInterval.trim())
      : intervalMs;
    if (!resolvedInterval) {
      setIntervalError('Geçerli bir süre girin (en az 15sn; ör. 30sn, 5dk, 1sa).');
      return;
    }
    setIntervalError(null);

    const parsedMax = Number(maxRuns);
    const resolvedMax =
      kind === 'once'
        ? 1
        : Number.isFinite(parsedMax) && parsedMax >= 1
          ? Math.min(100, Math.round(parsedMax))
          : DEFAULT_LOOP_MAX_RUNS;

    setBusy(true);
    try {
      const ok = await onCreate({
        kind,
        intervalMs: resolvedInterval,
        prompt: trimmedPrompt,
        maxRuns: resolvedMax,
      });
      if (ok) {
        setPrompt('');
        setCustomInterval('');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            icon={activeLoops.length === 0}
            disabled={disabled}
            aria-label="Sohbet zamanlayıcı ve döngü (/loop, /timer)"
            title="Sohbet içi zamanlayıcı ve döngü (/loop, /timer)"
          >
            <Repeat
              className={`size-3.5 ${activeLoops.length > 0 ? 'text-sky-400' : ''}`}
              aria-hidden="true"
            />
            {activeLoops.length > 0 && (
              <span className="text-[11px] text-sky-400 tabular-nums">{activeLoops.length}</span>
            )}
          </Button>
        }
      />
      <Popover.Content
        align="end"
        side="top"
        className="flex w-[360px] max-w-[88vw] flex-col gap-3 p-3 text-xs"
      >
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="font-semibold text-foreground">Sohbet içi zamanlayıcı</div>
            <div className="text-[11px] text-foreground-muted">
              Aynı sohbeti belirtilen sürede uyandırıp mesaj gönderir.
            </div>
          </div>
        </div>

        <div className="flex gap-1 rounded-md bg-foreground/[0.05] p-0.5">
          <button
            type="button"
            onClick={() => setKind('recurring')}
            className={`flex flex-1 cursor-pointer items-center justify-center gap-1 rounded px-2 py-1 text-[11px] font-medium transition-colors ${
              kind === 'recurring'
                ? 'bg-background text-foreground shadow-xs'
                : 'text-foreground-muted hover:text-foreground'
            }`}
          >
            <Repeat className="size-3" aria-hidden="true" />
            Periyodik döngü
          </button>
          <button
            type="button"
            onClick={() => setKind('once')}
            className={`flex flex-1 cursor-pointer items-center justify-center gap-1 rounded px-2 py-1 text-[11px] font-medium transition-colors ${
              kind === 'once'
                ? 'bg-background text-foreground shadow-xs'
                : 'text-foreground-muted hover:text-foreground'
            }`}
          >
            <Timer className="size-3" aria-hidden="true" />
            Tek seferlik
          </button>
        </div>

        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
          }}
        >
          <div className="flex flex-wrap items-center gap-1">
            {QUICK_INTERVALS.map((preset) => (
              <button
                key={preset.ms}
                type="button"
                onClick={() => {
                  setIntervalMs(preset.ms);
                  setCustomInterval('');
                }}
                className={`cursor-pointer rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                  !customInterval && intervalMs === preset.ms
                    ? 'border-sky-400/50 bg-sky-500/15 text-sky-200'
                    : 'border-border/70 bg-foreground/[0.03] text-foreground-muted hover:text-foreground'
                }`}
              >
                {preset.label}
              </button>
            ))}
            <Input
              value={customInterval}
              onChange={(event) => {
                setCustomInterval(event.target.value);
                if (intervalError) setIntervalError(null);
              }}
              placeholder="Özel (ör. 30sn)"
              className="h-6 w-24 text-[11px]"
            />
          </div>
          {intervalError && (
            <div className="text-[11px] text-rose-400" role="alert">
              {intervalError}
            </div>
          )}

          <Input
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder={
              kind === 'recurring'
                ? 'Örn: Derleme veya dağıtım bitti mi kontrol et'
                : 'Örn: Testleri tekrar çalıştırıp sonucu bildir'
            }
            className="h-8 text-xs"
            disabled={busy}
          />

          <div className="flex items-center justify-between gap-2">
            {kind === 'recurring' ? (
              <label className="flex items-center gap-1.5 text-[11px] text-foreground-muted">
                <span>En fazla tekrar:</span>
                <Input
                  value={maxRuns}
                  onChange={(event) => setMaxRuns(event.target.value)}
                  className="h-6 w-14 text-center text-[11px] tabular-nums"
                />
              </label>
            ) : (
              <span className="text-[11px] text-foreground-muted">1 kez çalışır ve kapanır</span>
            )}
            <Button type="submit" variant="primary" size="xs" disabled={busy || !prompt.trim()}>
              Başlat
            </Button>
          </div>
        </form>

        {activeLoops.length > 0 && (
          <div className="flex flex-col gap-1.5 border-t border-border/70 pt-2">
            <div className="text-[11px] font-medium text-foreground-muted">Aktif görevler</div>
            {activeLoops.map((entry) => (
              <div
                key={entry.id}
                className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-foreground/[0.03] px-2 py-1.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-foreground">{entry.prompt}</div>
                  <div className="text-[10px] text-foreground-muted">
                    {entry.kind === 'once' ? 'Tek sefer' : `Her ${formatLoopInterval(entry.intervalMs)}`}
                    {` · ${entry.runCount}/${entry.maxRuns}`}
                    {entry.status === 'paused' ? ' · Duraklatıldı' : ''}
                    {entry.lastResult === 'deferred-busy' ? ' · Meşgul, ertelendi' : ''}
                    {entry.lastResult === 'error'
                      ? ` · Hata: ${entry.lastError ?? 'Gönderilemedi'}`
                      : ''}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    icon
                    title="Şimdi çalıştır"
                    aria-label="Şimdi çalıştır"
                    onClick={() => void onTriggerNow(entry.id)}
                  >
                    <Play className="size-3" />
                  </Button>
                  {entry.status === 'active' ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      icon
                      title="Duraklat"
                      aria-label="Duraklat"
                      onClick={() => void onPause(entry.id)}
                    >
                      <Pause className="size-3" />
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      icon
                      title="Sürdür"
                      aria-label="Sürdür"
                      onClick={() => void onResume(entry.id)}
                    >
                      <Play className="size-3 text-emerald-400" />
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    icon
                    title="İptal et"
                    aria-label="İptal et"
                    onClick={() => void onCancel(entry.id)}
                  >
                    <X className="size-3" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Popover.Content>
    </Popover.Root>
  );
}

/**
 * Mesaj kutusunun üstünde aktif döngü/zamanlayıcı geri sayım şeridini gösterir.
 */
export function ConversationLoopBanner({
  loops,
  onPause,
  onResume,
  onCancel,
  onTriggerNow,
}: {
  loops: readonly ConversationLoopEntry[];
  onPause: (id: string) => Promise<void>;
  onResume: (id: string) => Promise<void>;
  onCancel: (id: string) => Promise<void>;
  onTriggerNow: (id: string) => Promise<void>;
}) {
  const active = loops.filter((item) => item.status === 'active' || item.status === 'paused');
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (active.length === 0) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [active.length]);

  if (active.length === 0) return null;

  return (
    <div className="flex flex-col gap-1">
      {active.map((entry) => {
        const countdown =
          entry.status === 'active' && entry.nextRunAt !== null
            ? formatLoopCountdown(entry.nextRunAt - now)
            : 'Duraklatıldı';
        return (
          <div
            key={entry.id}
            className="flex items-center justify-between gap-2 rounded-md border border-sky-500/30 bg-sky-500/10 px-2.5 py-1 text-[11px]"
          >
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              {entry.kind === 'once' ? (
                <Timer className="size-3 shrink-0 text-sky-400" aria-hidden="true" />
              ) : (
                <Repeat className="size-3 shrink-0 text-sky-400" aria-hidden="true" />
              )}
              <span className="shrink-0 font-medium text-sky-200 tabular-nums">{countdown}</span>
              <span className="min-w-0 truncate text-foreground" title={entry.prompt}>
                {entry.prompt}
              </span>
              <span className="shrink-0 text-[10px] text-foreground-muted tabular-nums">
                ({entry.runCount}/{entry.maxRuns})
              </span>
              {entry.lastResult === 'deferred-busy' && (
                <span className="shrink-0 rounded bg-amber-500/20 px-1 py-0.5 text-[10px] text-amber-300">
                  Meşgul, ertelendi
                </span>
              )}
              {entry.lastResult === 'error' && (
                <span
                  className="shrink-0 rounded bg-rose-500/20 px-1 py-0.5 text-[10px] text-rose-300"
                  title={entry.lastError ?? 'Son gönderim başarısız oldu'}
                >
                  Hata
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={() => void onTriggerNow(entry.id)}
                className="cursor-pointer rounded px-1.5 py-0.5 text-[10px] text-sky-200 hover:bg-sky-500/20"
              >
                Şimdi
              </button>
              <button
                type="button"
                onClick={() =>
                  void (entry.status === 'active' ? onPause(entry.id) : onResume(entry.id))
                }
                className="cursor-pointer rounded px-1.5 py-0.5 text-[10px] text-foreground-muted hover:bg-foreground/10 hover:text-foreground"
              >
                {entry.status === 'active' ? 'Duraklat' : 'Sürdür'}
              </button>
              <button
                type="button"
                onClick={() => void onCancel(entry.id)}
                aria-label="Zamanlayıcıyı iptal et"
                className="cursor-pointer rounded p-0.5 text-foreground-muted hover:bg-foreground/10 hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
