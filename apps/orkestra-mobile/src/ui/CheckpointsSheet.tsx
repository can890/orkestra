import { useCallback, useEffect, useState } from 'react';
import {
  mapCheckpointPreview,
  mapCheckpointRestoreResult,
  mapCheckpoints,
  type CheckpointPreviewView,
  type CheckpointView,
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
import { HistoryIcon, RefreshIcon, RotateCcwIcon } from './icons';
import { Button, EmptyState, Sheet } from './kit';

function formatCheckpointTime(epochMs: number): string {
  if (!epochMs) return '';
  try {
    return new Date(epochMs).toLocaleString('tr-TR', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function changeLabel(kind: 'recreate' | 'overwrite' | 'delete'): string {
  switch (kind) {
    case 'recreate':
      return 'Geri getir';
    case 'delete':
      return 'Sil';
    default:
      return 'Geri yükle';
  }
}

/**
 * Zaman Yolculuğu / Geri Sarma alt sayfası:
 * Her mesaj öncesinde alınan Git anlık görüntülerini listeler, dosya önizlemesi gösterir ve onaylı geri sarar.
 */
export function CheckpointsSheet(props: {
  open: boolean;
  api: RemoteApi;
  conversationId: string;
  onRestored?: (summary: string) => void;
  onClose: () => void;
}) {
  const [items, setItems] = useState<CheckpointView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null);
  const [preview, setPreview] = useState<CheckpointPreviewView | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [confirmSeq, setConfirmSeq] = useState<number | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [doneMsg, setDoneMsg] = useState<string | null>(null);

  const loadList = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const raw = unwrapResult(
        await props.api.call('conversations.checkpoints.list', {
          conversationId: props.conversationId,
        })
      );
      setItems(mapCheckpoints(raw));
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setLoading(false);
    }
  }, [props.api, props.conversationId]);

  useEffect(() => {
    if (!props.open) return;
    setSelectedSeq(null);
    setPreview(null);
    setConfirmSeq(null);
    setDoneMsg(null);
    void loadList();
  }, [props.open, loadList]);

  async function inspectCheckpoint(seq: number): Promise<void> {
    if (selectedSeq === seq && preview) {
      setSelectedSeq(null);
      setPreview(null);
      setConfirmSeq(null);
      return;
    }
    triggerHaptic('light');
    setSelectedSeq(seq);
    setConfirmSeq(null);
    setPreview(null);
    setPreviewLoading(true);
    setError(null);
    try {
      const raw = unwrapResult(
        await props.api.call('conversations.checkpoints.preview', {
          conversationId: props.conversationId,
          seq,
        })
      );
      setPreview(mapCheckpointPreview(raw, seq));
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setPreviewLoading(false);
    }
  }

  async function restoreCheckpoint(seq: number): Promise<void> {
    if (restoring) return;
    triggerHaptic('warning');
    setRestoring(true);
    setError(null);
    try {
      const raw = unwrapResult(
        await props.api.call('conversations.checkpoints.restore', {
          conversationId: props.conversationId,
          seq,
        })
      );
      const res = mapCheckpointRestoreResult(raw);
      const changed = res.recreate + res.overwrite + res.deleteCount;
      const summary = `#${seq} noktasına geri sarıldı (${changed} dosya güncellendi${
        res.safetySeq ? `, güvenlik kaydı #${res.safetySeq}` : ''
      }).`;
      setDoneMsg(summary);
      setConfirmSeq(null);
      setSelectedSeq(null);
      setPreview(null);
      props.onRestored?.(summary);
      void loadList();
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setRestoring(false);
    }
  }

  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      title="Zaman Yolculuğu"
      subtitle="Mesaj öncesi kod anlık görüntülerine güvenle geri sar"
      headerAction={
        <button
          type="button"
          className="sv-icon-btn"
          aria-label="Yenile"
          onClick={() => void loadList()}
        >
          <RefreshIcon size={18} />
        </button>
      }
    >
      <ErrorNote message={error} />
      {doneMsg ? (
        <div className="team-ok-note" role="status">
          {doneMsg}
        </div>
      ) : null}

      {loading && items.length === 0 ? <Loading label="Kayıt noktaları yükleniyor…" /> : null}

      {!loading && !error && items.length === 0 ? (
        <EmptyState icon={<HistoryIcon size={30} />} title="Kayıt noktası yok">
          Bu sohbette dosya değişikliği yapıldıkça otomatik geri sarma noktaları oluşur.
        </EmptyState>
      ) : null}

      <div className="cp-list">
        {items.map((cp) => {
          const isOpen = selectedSeq === cp.seq;
          return (
            <div key={cp.seq} className={`cp-row${isOpen ? ' is-selected' : ''}`}>
              <button
                type="button"
                className="cp-row-btn"
                onClick={() => void inspectCheckpoint(cp.seq)}
              >
                <span className="cp-seq">#{cp.seq}</span>
                <span className="cp-main">
                  <strong>{cp.label || (cp.kind === 'safety' ? 'Güvenlik kaydı' : 'Mesaj öncesi kayıt')}</strong>
                  <span>{formatCheckpointTime(cp.createdAt)}</span>
                </span>
                <span className="cp-action-hint">{isOpen ? 'Kapat' : 'Önizle'}</span>
              </button>

              {isOpen ? (
                <div className="cp-preview">
                  {previewLoading ? <Loading label="Değişiklikler hesaplanıyor…" /> : null}
                  {preview ? (
                    <>
                      <p className="cp-preview-summary">
                        {preview.files.length === 0
                          ? 'Çalışma alanı bu noktayla zaten aynı.'
                          : `${preview.overwrite} geri yükle · ${preview.recreate} geri getir · ${preview.deleteCount} sil`}
                      </p>
                      {preview.files.length > 0 ? (
                        <ul className="cp-preview-files">
                          {preview.files.slice(0, 12).map((f) => (
                            <li key={`${f.change}:${f.path}`}>
                              <span className={`cp-change-tag is-${f.change}`}>
                                {changeLabel(f.change)}
                              </span>
                              <span className="cp-file-path">{f.path}</span>
                            </li>
                          ))}
                          {preview.files.length > 12 ? (
                            <li className="cp-more">+{preview.files.length - 12} dosya daha</li>
                          ) : null}
                        </ul>
                      ) : null}

                      <div className="cp-preview-actions">
                        {confirmSeq === cp.seq ? (
                          <>
                            <Button
                              variant="danger"
                              size="sm"
                              busy={restoring}
                              leading={<RotateCcwIcon size={15} />}
                              onClick={() => void restoreCheckpoint(cp.seq)}
                            >
                              Evet, #{cp.seq} noktasına sar
                            </Button>
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={restoring}
                              onClick={() => setConfirmSeq(null)}
                            >
                              Vazgeç
                            </Button>
                          </>
                        ) : (
                          <Button
                            variant="primary"
                            size="sm"
                            leading={<RotateCcwIcon size={15} />}
                            onClick={() => setConfirmSeq(cp.seq)}
                          >
                            Bu Noktaya Geri Sar
                          </Button>
                        )}
                      </div>
                    </>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </Sheet>
  );
}
