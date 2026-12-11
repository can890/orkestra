import { useCallback, useEffect, useMemo, useState } from 'react';
import { triggerHaptic } from '@/core/native-bridge';
import {
  MAC_UPDATE_REQUIRED_NOTE,
  describeCallError,
  isUnsupportedProcedureError,
  unwrapResult,
  type RemoteApi,
} from '@/core/wire-client';
import { ErrorNote, Loading } from './components';
import { BookOpenIcon, PlusIcon, SearchIcon, TrashIcon, XIcon } from './icons';
import { Button, EmptyState, IconButton, Sheet } from './kit';

export type MobilePromptTemplate = {
  id: string;
  title: string;
  prompt: string;
  description?: string;
};

const callRemote = (api: RemoteApi, path: string, input?: unknown) =>
  (api.call as (p: string, i: unknown) => Promise<unknown>)(path, input);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePromptList(raw: unknown): MobilePromptTemplate[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw['prompts'])
      ? raw['prompts']
      : [];
  const out: MobilePromptTemplate[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const id = typeof item['id'] === 'string' && item['id'].trim() ? item['id'].trim() : '';
    const title = typeof item['title'] === 'string' ? item['title'].trim() : '';
    const prompt =
      typeof item['prompt'] === 'string'
        ? item['prompt']
        : typeof item['content'] === 'string'
          ? item['content']
          : '';
    if (!id || !title || !prompt.trim()) continue;
    const description =
      typeof item['description'] === 'string' && item['description'].trim()
        ? item['description'].trim()
        : undefined;
    out.push({
      id,
      title,
      prompt,
      ...(description ? { description } : {}),
    });
  }
  return out;
}

function makeTemplateId(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const rand = Math.random().toString(36).slice(2, 8);
  return `${slug || 'prompt'}-${rand}`;
}

/**
 * Kayıtlı istem şablonlarını masaüstünden çeker.
 * `ChatScreen` içindeki `/` menüsü de bu yardımcı fonksiyonu doğrudan kullanabilir.
 */
export async function fetchPromptLibrary(api: RemoteApi): Promise<MobilePromptTemplate[]> {
  const raw = unwrapResult(await callRemote(api, 'promptLibrary.get', undefined));
  return parsePromptList(raw);
}

export function PromptLibrarySheet(props: {
  open: boolean;
  onClose: () => void;
  api: RemoteApi;
  onPick?: (content: string) => void;
}) {
  const [templates, setTemplates] = useState<MobilePromptTemplate[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');

  // Inline oluşturma / düzenleme formu
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftDescription, setDraftDescription] = useState('');
  const [draftPrompt, setDraftPrompt] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const loadTemplates = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await fetchPromptLibrary(props.api);
      setTemplates(list);
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setLoading(false);
    }
  }, [props.api]);

  useEffect(() => {
    if (!props.open) return;
    setFormOpen(false);
    setEditingId(null);
    setConfirmDeleteId(null);
    setError(null);
    void loadTemplates();
  }, [props.open, loadTemplates]);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return templates;
    return templates.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.prompt.toLowerCase().includes(q) ||
        (item.description?.toLowerCase().includes(q) ?? false)
    );
  }, [templates, filter]);

  function openNewForm(): void {
    triggerHaptic('light');
    setEditingId(null);
    setDraftTitle('');
    setDraftDescription('');
    setDraftPrompt('');
    setConfirmDeleteId(null);
    setFormOpen(true);
  }

  function openEditForm(item: MobilePromptTemplate): void {
    triggerHaptic('light');
    setEditingId(item.id);
    setDraftTitle(item.title);
    setDraftDescription(item.description ?? '');
    setDraftPrompt(item.prompt);
    setConfirmDeleteId(null);
    setFormOpen(true);
  }

  async function persistTemplates(next: MobilePromptTemplate[]): Promise<boolean> {
    setSaving(true);
    setError(null);
    try {
      const payload = next.map((item) => ({
        id: item.id,
        title: item.title,
        prompt: item.prompt,
      }));
      unwrapResult(await callRemote(props.api, 'promptLibrary.update', { prompts: payload }));
      setTemplates(next);
      return true;
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveForm(): Promise<void> {
    const title = draftTitle.trim();
    const prompt = draftPrompt.trim();
    const description = draftDescription.trim();
    if (!title || !prompt || saving) return;

    triggerHaptic('medium');
    const nextItem: MobilePromptTemplate = {
      id: editingId ?? makeTemplateId(title),
      title,
      prompt,
      ...(description ? { description } : {}),
    };

    const nextList = editingId
      ? templates.map((item) => (item.id === editingId ? nextItem : item))
      : [nextItem, ...templates];

    const ok = await persistTemplates(nextList);
    if (ok) {
      setFormOpen(false);
      setEditingId(null);
      setDraftTitle('');
      setDraftDescription('');
      setDraftPrompt('');
    }
  }

  async function handleDelete(id: string): Promise<void> {
    if (saving) return;
    triggerHaptic('warning');
    const nextList = templates.filter((item) => item.id !== id);
    const ok = await persistTemplates(nextList);
    if (ok) {
      setConfirmDeleteId(null);
      if (editingId === id) {
        setFormOpen(false);
        setEditingId(null);
      }
    }
  }

  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      size="full"
      title="İstem Kütüphanesi"
      subtitle="Hazır şablonları tek dokunuşla sohbete aktar"
      headerAction={
        <Button
          variant={formOpen ? 'secondary' : 'primary'}
          size="sm"
          leading={formOpen ? <XIcon size={15} /> : <PlusIcon size={15} />}
          onClick={() => (formOpen ? setFormOpen(false) : openNewForm())}
        >
          {formOpen ? 'Kapat' : 'Yeni'}
        </Button>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingBottom: 12 }}>
        <ErrorNote message={error} />

        {formOpen ? (
          <div
            style={{
              padding: 14,
              borderRadius: 'var(--sv-r-lg)',
              border: '1px solid var(--sv-line-strong)',
              background: 'var(--sv-surface-2)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <strong style={{ fontSize: '14.5px', color: 'var(--sv-text)' }}>
              {editingId ? 'Şablonu Düzenle' : 'Yeni Şablon Ekle'}
            </strong>
            <div>
              <span className="sv-label">Başlık</span>
              <input
                type="text"
                className="sv-field"
                value={draftTitle}
                placeholder="Örn: Kod inceleme özeti"
                onChange={(event) => setDraftTitle(event.target.value)}
              />
            </div>
            <div>
              <span className="sv-label">Açıklama (isteğe bağlı)</span>
              <input
                type="text"
                className="sv-field"
                value={draftDescription}
                placeholder="Kısa not…"
                onChange={(event) => setDraftDescription(event.target.value)}
              />
            </div>
            <div>
              <span className="sv-label">İstem metni</span>
              <textarea
                className="sv-field"
                rows={4}
                value={draftPrompt}
                placeholder="Sohbet kutusuna doldurulacak hazır istemi yaz…"
                onChange={(event) => setDraftPrompt(event.target.value)}
              />
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <Button
                variant="primary"
                size="md"
                block
                busy={saving}
                disabled={!draftTitle.trim() || !draftPrompt.trim()}
                onClick={() => void handleSaveForm()}
              >
                {editingId ? 'Güncelle' : 'Kaydet'}
              </Button>
              <Button
                variant="secondary"
                size="md"
                disabled={saving}
                onClick={() => {
                  setFormOpen(false);
                  setEditingId(null);
                }}
              >
                Vazgeç
              </Button>
            </div>
          </div>
        ) : null}

        {templates.length > 0 ? (
          <div className="sv-search">
            <SearchIcon size={17} />
            <input
              type="search"
              value={filter}
              placeholder="Şablon ara…"
              aria-label="Şablon ara"
              onChange={(event) => setFilter(event.target.value)}
            />
            {filter ? (
              <IconButton label="Aramayı temizle" onClick={() => setFilter('')}>
                <XIcon size={16} />
              </IconButton>
            ) : null}
          </div>
        ) : null}

        {loading && templates.length === 0 ? <Loading label="Şablonlar yükleniyor…" /> : null}

        {!loading && !error && filtered.length === 0 ? (
          <EmptyState icon={<BookOpenIcon size={28} />} title={filter ? 'Eşleşen şablon yok' : 'Kayıtlı şablon yok'}>
            {filter
              ? 'Arama terimini değiştirerek tekrar dene.'
              : 'Sağ üstteki + Yeni düğmesiyle sık kullandığın istemleri ekleyebilirsin.'}
          </EmptyState>
        ) : null}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {filtered.map((item) => {
            const confirming = confirmDeleteId === item.id;
            return (
              <article
                key={item.id}
                style={{
                  borderRadius: 'var(--sv-r-lg)',
                  border: '1px solid var(--sv-line)',
                  background: 'var(--sv-surface-2)',
                  overflow: 'hidden',
                }}
              >
                <button
                  type="button"
                  onClick={() => {
                    triggerHaptic('light');
                    props.onPick?.(item.prompt);
                    props.onClose();
                  }}
                  style={{
                    width: '100%',
                    border: 0,
                    background: 'transparent',
                    color: 'inherit',
                    textAlign: 'left',
                    padding: '12px 14px 10px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                  }}
                >
                  <strong style={{ fontSize: '15px', color: 'var(--sv-text)' }}>{item.title}</strong>
                  {item.description ? (
                    <span style={{ fontSize: '12.5px', color: 'var(--sv-live)' }}>
                      {item.description}
                    </span>
                  ) : null}
                  <p
                    style={{
                      margin: 0,
                      fontSize: '13px',
                      lineHeight: 1.45,
                      color: 'var(--sv-muted)',
                      overflow: 'hidden',
                      display: '-webkit-box',
                      WebkitLineClamp: 3,
                      WebkitBoxOrient: 'vertical',
                      whiteSpace: 'pre-wrap',
                    }}
                  >
                    {item.prompt}
                  </p>
                </button>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'flex-end',
                    gap: 8,
                    padding: '8px 12px',
                    borderTop: '1px solid var(--sv-line)',
                  }}
                >
                  {confirming ? (
                    <>
                      <Button
                        variant="danger"
                        size="sm"
                        busy={saving}
                        leading={<TrashIcon size={14} />}
                        onClick={() => void handleDelete(item.id)}
                      >
                        Evet, Sil
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={saving}
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        Vazgeç
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={saving}
                        onClick={() => openEditForm(item)}
                      >
                        Düzenle
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={saving}
                        leading={<TrashIcon size={14} />}
                        onClick={() => {
                          triggerHaptic('light');
                          setConfirmDeleteId(item.id);
                        }}
                        style={{ color: 'var(--sv-danger)' }}
                      >
                        Sil
                      </Button>
                    </>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </div>
    </Sheet>
  );
}
