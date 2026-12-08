import { useCallback, useEffect, useState } from 'react';
import {
  mapConversationLoop,
  mapConversationLoops,
  type ConversationLoopView,
} from '@/core/mappers';
import { triggerHaptic } from '@/core/native-bridge';
import {
  MAC_UPDATE_REQUIRED_NOTE,
  describeCallError,
  isUnsupportedProcedureError,
  unwrapResult,
  type RemoteApi,
} from '@/core/wire-client';
import { ErrorNote, Loading } from './components';
import { PauseIcon, PlayIcon, PlusIcon, RefreshIcon, RepeatIcon, XIcon, ZapIcon } from './icons';
import { Button, Chip, EmptyState, Sheet } from './kit';

const INTERVAL_OPTIONS: readonly { label: string; ms: number }[] = [
  { label: '2 dk', ms: 2 * 60_000 },
  { label: '5 dk', ms: 5 * 60_000 },
  { label: '15 dk', ms: 15 * 60_000 },
  { label: '30 dk', ms: 30 * 60_000 },
  { label: '1 sa', ms: 60 * 60_000 },
];

function formatInterval(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000} sa`;
  if (ms % 60_000 === 0) return `${ms / 60_000} dk`;
  return `${Math.round(ms / 1_000)} sn`;
}

function loopStatusLabel(status: ConversationLoopView['status']): string {
  switch (status) {
    case 'active':
      return 'Aktif';
    case 'paused':
      return 'Duraklatıldı';
    case 'completed':
      return 'Tamamlandı';
    case 'cancelled':
      return 'İptal edildi';
  }
}

/**
 * Otomatik Döngüler alt sayfası:
 * Mevcut döngüleri yönetir (Duraklat / Devam / Şimdi Çalıştır / İptal) ve yeni periyodik görev oluşturur.
 */
export function LoopsSheet(props: {
  open: boolean;
  api: RemoteApi;
  conversationId: string;
  onLoopsChanged?: (activeCount: number) => void;
  onClose: () => void;
}) {
  const [loops, setLoops] = useState<ConversationLoopView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [intervalMs, setIntervalMs] = useState(5 * 60_000);
  const [kind, setKind] = useState<'recurring' | 'once'>('recurring');
  const [prompt, setPrompt] = useState('');
  const [creating, setCreating] = useState(false);

  const syncCount = useCallback(
    (list: ConversationLoopView[]) => {
      props.onLoopsChanged?.(list.filter((l) => l.status === 'active').length);
    },
    [props]
  );

  const loadLoops = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const raw = unwrapResult(
        await props.api.call('conversations.loops.list', {
          conversationId: props.conversationId,
        })
      );
      const mapped = mapConversationLoops(raw);
      setLoops(mapped);
      syncCount(mapped);
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setLoading(false);
    }
  }, [props.api, props.conversationId, syncCount]);

  useEffect(() => {
    if (!props.open) return;
    void loadLoops();
  }, [props.open, loadLoops]);

  async function mutateLoop(
    id: string,
    action: 'pause' | 'resume' | 'cancel' | 'triggerNow'
  ): Promise<void> {
    if (busyId) return;
    triggerHaptic('light');
    setBusyId(id);
    setError(null);
    try {
      const path =
        action === 'pause'
          ? 'conversations.loops.pause'
          : action === 'resume'
            ? 'conversations.loops.resume'
            : action === 'cancel'
              ? 'conversations.loops.cancel'
              : 'conversations.loops.triggerNow';
      const raw = unwrapResult(await props.api.call(path, { id }));
      const updated = mapConversationLoop(raw);
      if (updated) {
        setLoops((prev) => {
          const next = prev.map((item) => (item.id === id ? updated : item));
          syncCount(next);
          return next;
        });
      } else {
        await loadLoops();
      }
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setBusyId(null);
    }
  }

  async function createLoop(): Promise<void> {
    const clean = prompt.trim();
    if (!clean || creating) return;
    triggerHaptic('medium');
    setCreating(true);
    setError(null);
    try {
      const raw = unwrapResult(
        await props.api.call('conversations.loops.create', {
          conversationId: props.conversationId,
          kind,
          intervalMs,
          prompt: clean,
          maxRuns: kind === 'once' ? 1 : 20,
        })
      );
      const created = mapConversationLoop(raw);
      setPrompt('');
      if (created) {
        setLoops((prev) => {
          const next = [created, ...prev];
          syncCount(next);
          return next;
        });
      } else {
        await loadLoops();
      }
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setCreating(false);
    }
  }

  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      title="Otomatik Döngüler"
      subtitle="Belirli aralıklarla ajana otomatik kontrol veya görev gönder"
      headerAction={
        <button
          type="button"
          className="sv-icon-btn"
          aria-label="Yenile"
          onClick={() => void loadLoops()}
        >
          <RefreshIcon size={18} />
        </button>
      }
    >
      <ErrorNote message={error} />

      <div className="loop-form">
        <span className="sv-label">Yeni döngü oluştur</span>
        <div className="sv-chip-bar" role="radiogroup" aria-label="Tekrar aralığı">
          {INTERVAL_OPTIONS.map((opt) => (
            <Chip
              key={opt.ms}
              selected={intervalMs === opt.ms}
              onClick={() => setIntervalMs(opt.ms)}
            >
              {opt.label}
            </Chip>
          ))}
        </div>
        <div className="sv-chip-bar" role="radiogroup" aria-label="Döngü türü">
          <Chip selected={kind === 'recurring'} onClick={() => setKind('recurring')}>
            Tekrarlı
          </Chip>
          <Chip selected={kind === 'once'} onClick={() => setKind('once')}>
            Tek sefer
          </Chip>
        </div>
        <textarea
          className="sv-field loop-input"
          rows={2}
          value={prompt}
          placeholder="Örn: Derleme durumunu ve test çıktılarını kontrol et…"
          onChange={(event) => setPrompt(event.target.value)}
        />
        <Button
          variant="primary"
          size="md"
          block
          busy={creating}
          disabled={!prompt.trim()}
          leading={<PlusIcon size={16} />}
          onClick={() => void createLoop()}
        >
          Döngüyü Başlat ({formatInterval(intervalMs)})
        </Button>
      </div>

      {loading && loops.length === 0 ? <Loading label="Döngüler yükleniyor…" /> : null}

      {!loading && !error && loops.length === 0 ? (
        <EmptyState icon={<RepeatIcon size={28} />} title="Aktif döngü yok">
          Yukarıdan aralık ve talimat belirleyerek otomatik takip başlatabilirsin.
        </EmptyState>
      ) : null}

      <div className="loop-list">
        {loops.map((loop) => {
          const busy = busyId === loop.id;
          const isEnded = loop.status === 'completed' || loop.status === 'cancelled';
          return (
            <article key={loop.id} className="loop-card">
              <div className="loop-card-head">
                <strong>
                  {formatInterval(loop.intervalMs)} · {loop.kind === 'once' ? 'Tek sefer' : 'Tekrarlı'}
                </strong>
                <span className={`loop-status is-${loop.status}`}>
                  {loopStatusLabel(loop.status)} · {loop.runCount}/{loop.maxRuns}
                </span>
              </div>
              <p className="loop-prompt">{loop.prompt}</p>
              {loop.lastError ? <p className="team-worker-err">{loop.lastError}</p> : null}
              {!isEnded ? (
                <div className="loop-actions">
                  {loop.status === 'active' ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      busy={busy}
                      leading={<PauseIcon size={13} />}
                      onClick={() => void mutateLoop(loop.id, 'pause')}
                    >
                      Duraklat
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      size="sm"
                      busy={busy}
                      leading={<PlayIcon size={13} />}
                      onClick={() => void mutateLoop(loop.id, 'resume')}
                    >
                      Devam
                    </Button>
                  )}
                  <Button
                    variant="secondary"
                    size="sm"
                    busy={busy}
                    leading={<ZapIcon size={14} />}
                    onClick={() => void mutateLoop(loop.id, 'triggerNow')}
                  >
                    Şimdi Çalıştır
                  </Button>
                  <Button
                    variant="danger"
                    size="sm"
                    busy={busy}
                    leading={<XIcon size={14} />}
                    onClick={() => void mutateLoop(loop.id, 'cancel')}
                  >
                    İptal
                  </Button>
                </div>
              ) : null}
            </article>
          );
        })}
      </div>
    </Sheet>
  );
}
