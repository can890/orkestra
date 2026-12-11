import { useCallback, useEffect, useMemo, useState } from 'react';
import { triggerHaptic } from '@/core/native-bridge';
import {
  MAC_UPDATE_REQUIRED_NOTE,
  describeCallError,
  isUnsupportedProcedureError,
  unwrapResult,
  type RemoteApi,
} from '@/core/wire-client';
import { ErrorNote, Loading, shortTime } from './components';
import { BookOpenIcon, CheckIcon, CopyIcon, RefreshIcon, SearchIcon, SparklesIcon, XIcon } from './icons';
import { Button, EmptyState, IconButton, Sheet } from './kit';

type AtlasTab = 'search' | 'history';

type AtlasCardView = {
  conversationId: string;
  projectId: string | null;
  title: string;
  tags: string[];
  text: string;
  writtenAt: number;
  trigger: 'auto' | 'manual';
};

type AtlasStatusView = {
  cliAvailable: boolean;
  cliMessage: string | null;
  lastError: string | null;
  recentCards: AtlasCardView[];
};

type SearchBlock = {
  id: string;
  heading: string;
  body: string;
};

const callRemote = (api: RemoteApi, path: string, input?: unknown) =>
  (api.call as (p: string, i: unknown) => Promise<unknown>)(path, input);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseAtlasStatus(raw: unknown): AtlasStatusView {
  const rec = isRecord(raw) ? raw : {};
  const cli = isRecord(rec['cli']) ? rec['cli'] : {};
  const lastErr = isRecord(rec['lastError']) ? rec['lastError'] : null;
  const rawCards = Array.isArray(rec['recentCards']) ? rec['recentCards'] : [];
  const recentCards: AtlasCardView[] = [];
  for (const item of rawCards) {
    if (!isRecord(item)) continue;
    const text = typeof item['text'] === 'string' ? item['text'].trim() : '';
    const title = typeof item['title'] === 'string' ? item['title'].trim() : '';
    if (!text && !title) continue;
    const tags = Array.isArray(item['tags'])
      ? item['tags'].filter((t): t is string => typeof t === 'string' && t.trim() !== '')
      : [];
    recentCards.push({
      conversationId: typeof item['conversationId'] === 'string' ? item['conversationId'] : '',
      projectId: typeof item['projectId'] === 'string' ? item['projectId'] : null,
      title: title || 'Oturum kartı',
      tags,
      text,
      writtenAt: typeof item['writtenAt'] === 'number' ? item['writtenAt'] : 0,
      trigger: item['trigger'] === 'manual' ? 'manual' : 'auto',
    });
  }
  return {
    cliAvailable: cli['available'] !== false,
    cliMessage: typeof cli['message'] === 'string' && cli['message'].trim() ? cli['message'] : null,
    lastError: lastErr && typeof lastErr['message'] === 'string' ? lastErr['message'] : null,
    recentCards,
  };
}

function parseSearchBlocks(raw: unknown): SearchBlock[] {
  if (Array.isArray(raw)) {
    return raw
      .map((item, idx): SearchBlock | null => {
        if (typeof item === 'string' && item.trim()) {
          const lines = item.trim().split('\n');
          return {
            id: `hit-${idx}`,
            heading: lines[0]?.replace(/^#+\s*/, '').trim() || `Sonuç ${idx + 1}`,
            body: lines.slice(1).join('\n').trim() || lines[0] || '',
          };
        }
        if (isRecord(item)) {
          const title =
            (typeof item['title'] === 'string' && item['title'].trim()) ||
            (typeof item['path'] === 'string' && item['path'].trim()) ||
            `Sonuç ${idx + 1}`;
          const body =
            (typeof item['snippet'] === 'string' && item['snippet'].trim()) ||
            (typeof item['text'] === 'string' && item['text'].trim()) ||
            (typeof item['content'] === 'string' && item['content'].trim()) ||
            '';
          return { id: `hit-${idx}`, heading: title, body };
        }
        return null;
      })
      .filter((b): b is SearchBlock => b !== null);
  }

  if (typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed || /^\(no matches\)$/i.test(trimmed)) return [];

  const chunks = trimmed
    .split(/\n{2,}(?=(?:###?\s|---|\d+\.\s|\[|•))|\n---+\n/g)
    .map((part) => part.trim())
    .filter(Boolean);

  if (chunks.length <= 1) {
    const paragraphs = trimmed.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
    return paragraphs.map((chunk, idx) => {
      const lines = chunk.split('\n');
      const first = (lines[0] ?? '').replace(/^#+\s*/, '').trim();
      const rest = lines.slice(1).join('\n').trim();
      return {
        id: `hit-${idx}`,
        heading: rest ? first : `Eşleşme ${idx + 1}`,
        body: rest || first,
      };
    });
  }

  return chunks.map((chunk, idx) => {
    const lines = chunk.split('\n');
    const first = (lines[0] ?? '').replace(/^#+\s*/, '').trim();
    const rest = lines.slice(1).join('\n').trim();
    return {
      id: `hit-${idx}`,
      heading: first || `Sonuç ${idx + 1}`,
      body: rest || chunk,
    };
  });
}

export function AtlasSheet(props: {
  open: boolean;
  onClose: () => void;
  api: RemoteApi;
  projectId?: string | null;
  projectName?: string | null;
  conversationId?: string | null;
}) {
  const [tab, setTab] = useState<AtlasTab>('search');
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [searchBlocks, setSearchBlocks] = useState<SearchBlock[]>([]);

  const [status, setStatus] = useState<AtlasStatusView | null>(null);
  const [projectHistory, setProjectHistory] = useState<string | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(false);

  const [cardWritten, setCardWritten] = useState(false);
  const [writingCard, setWritingCard] = useState(false);
  const [cardNote, setCardNote] = useState<string | null>(null);
  const [expandedCardId, setExpandedCardId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    setLoadingOverview(true);
    setError(null);
    try {
      const statusRaw = unwrapResult(await callRemote(props.api, 'atlas.getStatus', {}));
      const parsedStatus = parseAtlasStatus(statusRaw);
      setStatus(parsedStatus);

      if (props.conversationId) {
        const alreadyInRecent = parsedStatus.recentCards.some(
          (card) => card.conversationId === props.conversationId
        );
        if (alreadyInRecent) {
          setCardWritten(true);
        } else {
          try {
            const convState = unwrapResult(
              await callRemote(props.api, 'atlas.conversationState', {
                conversationId: props.conversationId,
              })
            );
            if (isRecord(convState) && convState['written'] === true) {
              setCardWritten(true);
            }
          } catch {
            // conversationState uzak yüzeyde yoksa sessizce geç.
          }
        }
      }

      if (props.projectId) {
        try {
          const histRaw = unwrapResult(
            await callRemote(props.api, 'atlas.projectHistory', {
              projectId: props.projectId,
            })
          );
          setProjectHistory(typeof histRaw === 'string' && histRaw.trim() ? histRaw.trim() : null);
        } catch {
          setProjectHistory(null);
        }
      } else {
        setProjectHistory(null);
      }
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setLoadingOverview(false);
    }
  }, [props.api, props.projectId, props.conversationId]);

  useEffect(() => {
    if (!props.open) return;
    setError(null);
    setCardNote(null);
    setCardWritten(false);
    void loadOverview();
  }, [props.open, loadOverview]);

  async function runSearch(): Promise<void> {
    const clean = query.trim();
    if (!clean || searching) return;
    triggerHaptic('light');
    setSearching(true);
    setHasSearched(true);
    setError(null);
    try {
      const raw = unwrapResult(
        await callRemote(props.api, 'atlas.search', {
          query: clean,
          limit: 8,
        })
      );
      setSearchBlocks(parseSearchBlocks(raw));
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
      setSearchBlocks([]);
    } finally {
      setSearching(false);
    }
  }

  async function handleWriteCard(): Promise<void> {
    if (!props.conversationId || writingCard || cardWritten) return;
    triggerHaptic('medium');
    setWritingCard(true);
    setError(null);
    setCardNote(null);
    try {
      unwrapResult(
        await callRemote(props.api, 'atlas.writeCard', {
          conversationId: props.conversationId,
        })
      );
      setCardWritten(true);
      setCardNote('Bu sohbet için Atlas oturum kartı kaydedildi.');
      void loadOverview();
    } catch (cause) {
      const msg = isUnsupportedProcedureError(cause)
        ? MAC_UPDATE_REQUIRED_NOTE
        : describeCallError(cause);
      if (/already-written|zaten/i.test(msg)) {
        setCardWritten(true);
        setCardNote('Bu sohbet için Atlas kartı zaten yazılmış.');
      } else {
        setError(msg);
      }
    } finally {
      setWritingCard(false);
    }
  }

  async function copyBlock(id: string, text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      triggerHaptic('light');
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1600);
    } catch {
      // yoksay
    }
  }

  const recentCards = useMemo(() => status?.recentCards ?? [], [status]);

  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      size="full"
      title="Atlas Hafızası"
      subtitle={props.projectName ? `${props.projectName} · kişisel not ve oturum kartları` : 'Notlar, proje geçmişi ve oturum kartları'}
      headerAction={
        <IconButton label="Yenile" onClick={() => void loadOverview()}>
          <RefreshIcon size={18} />
        </IconButton>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingBottom: 12 }}>
        <div className="cv-seg" role="tablist" aria-label="Atlas görünümü">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'search'}
            className={`cv-seg-btn${tab === 'search' ? ' is-active' : ''}`}
            onClick={() => setTab('search')}
          >
            Arama
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'history'}
            className={`cv-seg-btn${tab === 'history' ? ' is-active' : ''}`}
            onClick={() => setTab('history')}
          >
            Proje & Kartlar{recentCards.length > 0 ? ` · ${recentCards.length}` : ''}
          </button>
        </div>

        <ErrorNote message={error} />

        {status && !status.cliAvailable ? (
          <div
            role="note"
            style={{
              padding: '10px 12px',
              borderRadius: 'var(--sv-r-md)',
              border: '1px solid var(--sv-warn-line)',
              background: 'var(--sv-warn-soft)',
              color: 'var(--sv-warn)',
              fontSize: '13px',
            }}
          >
            {status.cliMessage || 'Masaüstünde Atlas CLI bulunamadı veya etkin değil.'}
          </div>
        ) : null}

        {tab === 'search' ? (
          <>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void runSearch();
              }}
              style={{ display: 'flex', gap: 8, alignItems: 'center' }}
            >
              <div className="sv-search" style={{ flex: 1 }}>
                <SearchIcon size={17} />
                <input
                  type="search"
                  value={query}
                  placeholder="Atlas notlarında ara…"
                  aria-label="Atlas notlarında ara"
                  onChange={(event) => setQuery(event.target.value)}
                />
                {query ? (
                  <IconButton label="Temizle" onClick={() => setQuery('')}>
                    <XIcon size={16} />
                  </IconButton>
                ) : null}
              </div>
              <Button
                variant="primary"
                size="md"
                type="submit"
                busy={searching}
                disabled={!query.trim()}
                style={{ height: 44, flexShrink: 0 }}
              >
                Ara
              </Button>
            </form>

            {searching ? <Loading label="Atlas taranıyor…" /> : null}

            {!searching && hasSearched && searchBlocks.length === 0 && !error ? (
              <EmptyState icon={<BookOpenIcon size={28} />} title="Sonuç bulunamadı">
                Farklı bir anahtar kelimeyle tekrar deneyebilirsin.
              </EmptyState>
            ) : null}

            {!searching && !hasSearched ? (
              <EmptyState icon={<SearchIcon size={28} />} title="Atlas FTS5 Arama">
                Geçmiş kararları, proje notlarını ve oturum kartlarını anında ara.
              </EmptyState>
            ) : null}

            {searchBlocks.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {searchBlocks.map((block) => (
                  <article
                    key={block.id}
                    style={{
                      padding: '12px 14px',
                      borderRadius: 'var(--sv-r-md)',
                      border: '1px solid var(--sv-line)',
                      background: 'var(--sv-surface-2)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                      }}
                    >
                      <strong
                        style={{
                          fontSize: '14px',
                          color: 'var(--sv-text)',
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {block.heading}
                      </strong>
                      <IconButton
                        label="Metni kopyala"
                        onClick={() => void copyBlock(block.id, `${block.heading}\n${block.body}`)}
                        style={{ width: 32, height: 32 }}
                      >
                        {copiedId === block.id ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
                      </IconButton>
                    </div>
                    <p
                      style={{
                        margin: 0,
                        fontSize: '13.5px',
                        lineHeight: 1.5,
                        color: 'var(--sv-text-2)',
                        whiteSpace: 'pre-wrap',
                        overflowWrap: 'anywhere',
                      }}
                    >
                      {block.body}
                    </p>
                  </article>
                ))}
              </div>
            ) : null}
          </>
        ) : (
          <>
            {props.conversationId ? (
              <div
                style={{
                  padding: '12px 14px',
                  borderRadius: 'var(--sv-r-md)',
                  border: '1px solid var(--sv-line)',
                  background: 'var(--sv-surface-2)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <span style={{ fontSize: '13.5px', fontWeight: 650, color: 'var(--sv-text)' }}>
                    Aktif Sohbet Kartı
                  </span>
                  {cardWritten ? (
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        padding: '3px 10px',
                        borderRadius: 'var(--sv-r-full)',
                        background: 'var(--sv-ok-soft)',
                        border: '1px solid var(--sv-ok-line)',
                        color: 'var(--sv-ok)',
                        fontSize: '12px',
                        fontWeight: 700,
                      }}
                    >
                      <CheckIcon size={13} />
                      Kart yazıldı
                    </span>
                  ) : null}
                </div>
                {!cardWritten ? (
                  <Button
                    variant="primary"
                    size="md"
                    block
                    busy={writingCard}
                    leading={<SparklesIcon size={16} />}
                    onClick={() => void handleWriteCard()}
                  >
                    Bu Sohbetten Atlas Kartı Yaz
                  </Button>
                ) : null}
                {cardNote ? (
                  <p style={{ margin: 0, fontSize: '12.5px', color: 'var(--sv-ok)' }}>{cardNote}</p>
                ) : null}
              </div>
            ) : null}

            {loadingOverview && !status ? <Loading label="Atlas geçmişi yükleniyor…" /> : null}

            {projectHistory ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <span className="sv-label">
                  {props.projectName ? `${props.projectName} — Proje Geçmişi` : 'Proje Geçmişi'}
                </span>
                <div
                  style={{
                    padding: '12px 14px',
                    borderRadius: 'var(--sv-r-md)',
                    border: '1px solid var(--sv-line)',
                    background: 'var(--sv-surface-2)',
                    fontSize: '13.5px',
                    lineHeight: 1.5,
                    color: 'var(--sv-text-2)',
                    whiteSpace: 'pre-wrap',
                    overflowWrap: 'anywhere',
                    maxHeight: 240,
                    overflowY: 'auto',
                  }}
                >
                  {projectHistory}
                </div>
              </div>
            ) : null}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <span className="sv-label">Son Oturum Kartları</span>
              {!loadingOverview && recentCards.length === 0 ? (
                <EmptyState icon={<BookOpenIcon size={28} />} title="Henüz oturum kartı yok">
                  Sohbet tamamlandığında veya yukarıdan elle tetiklediğinde özet kartları burada görünür.
                </EmptyState>
              ) : null}
              {recentCards.map((card, idx) => {
                const key = `${card.conversationId || 'card'}-${card.writtenAt}-${idx}`;
                const expanded = expandedCardId === key;
                return (
                  <article
                    key={key}
                    style={{
                      padding: '12px 14px',
                      borderRadius: 'var(--sv-r-md)',
                      border: '1px solid var(--sv-line)',
                      background: 'var(--sv-surface-2)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        triggerHaptic('light');
                        setExpandedCardId(expanded ? null : key);
                      }}
                      style={{
                        border: 0,
                        padding: 0,
                        background: 'transparent',
                        color: 'inherit',
                        textAlign: 'left',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 4,
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          width: '100%',
                        }}
                      >
                        <strong
                          style={{
                            fontSize: '14px',
                            color: 'var(--sv-text)',
                            minWidth: 0,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {card.title}
                        </strong>
                        {card.writtenAt > 0 ? (
                          <span style={{ fontSize: '11.5px', color: 'var(--sv-faint)', flexShrink: 0 }}>
                            {shortTime(new Date(card.writtenAt).toISOString())}
                          </span>
                        ) : null}
                      </div>
                      {card.tags.length > 0 ? (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                          {card.tags.map((tag) => (
                            <span
                              key={tag}
                              style={{
                                padding: '2px 8px',
                                borderRadius: 'var(--sv-r-full)',
                                background: 'var(--sv-surface-3)',
                                color: 'var(--sv-muted)',
                                fontSize: '11.5px',
                                fontWeight: 600,
                              }}
                            >
                              #{tag}
                            </span>
                          ))}
                        </div>
                      ) : null}
                      <p
                        style={{
                          margin: '2px 0 0',
                          fontSize: '13px',
                          lineHeight: 1.45,
                          color: 'var(--sv-text-2)',
                          whiteSpace: expanded ? 'pre-wrap' : 'normal',
                          overflow: 'hidden',
                          display: expanded ? 'block' : '-webkit-box',
                          WebkitLineClamp: expanded ? undefined : 3,
                          WebkitBoxOrient: 'vertical',
                        }}
                      >
                        {card.text}
                      </p>
                    </button>
                  </article>
                );
              })}
            </div>
          </>
        )}
      </div>
    </Sheet>
  );
}
