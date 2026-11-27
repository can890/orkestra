import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { triggerHaptic } from '@/core/native-bridge';
import {
  fetchReviewFiles,
  fetchReviewHunks,
  listReviewPullRequests,
  setReviewViewed,
  type ReviewFile,
  type ReviewPullRequest,
} from '@/core/pull-request-review';
import {
  describeCallError,
  fetchChangedFiles,
  fetchFileHunks,
  type MobileGitChange,
  type MobileGitDiffHunk,
  type RemoteApi,
} from '@/core/wire-client';
import { Empty, ErrorNote, Loading } from './components';
import {
  CheckIcon,
  ChevronLeftIcon,
  CopyIcon,
  FileCodeIcon,
  MessageSquareIcon,
  RefreshIcon,
  SearchIcon,
  XIcon,
} from './icons';
import { Button, IconButton, Sheet } from './kit';
import { pushOverlayBack } from './overlay-back';

type DiffScopeTab = 'unstaged' | 'staged' | 'pr';

const STATUS_BADGE: Readonly<Record<string, { label: string; cls: string }>> = {
  added: { label: 'A', cls: 'is-add' },
  modified: { label: 'M', cls: 'is-mod' },
  deleted: { label: 'D', cls: 'is-del' },
  renamed: { label: 'R', cls: 'is-mod' },
};

export function MobileDiffSheet(props: {
  api: RemoteApi;
  workspaceId: string;
  onAskAboutFile?: (filePath: string) => void;
  onClose: () => void;
}) {
  const [scope, setScope] = useState<DiffScopeTab>('unstaged');
  const [unstagedFiles, setUnstagedFiles] = useState<MobileGitChange[]>([]);
  const [stagedFiles, setStagedFiles] = useState<MobileGitChange[]>([]);
  const [loadingFiles, setLoadingFiles] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [fileFilter, setFileFilter] = useState('');

  const [selectedFile, setSelectedFile] = useState<MobileGitChange | null>(null);
  const [hunks, setHunks] = useState<MobileGitDiffHunk[]>([]);
  const [loadingHunks, setLoadingHunks] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [pullRequests, setPullRequests] = useState<ReviewPullRequest[]>([]);
  const [reviewUrl, setReviewUrl] = useState('');
  const [reviewAccount, setReviewAccount] = useState('');
  const reviewWriteVersion = useRef(0);
  const [reviewFiles, setReviewFiles] = useState<ReviewFile[]>([]);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewRefresh, setReviewRefresh] = useState(0);
  const [savingReview, setSavingReview] = useState(false);
  const reviewFile =
    scope === 'pr' && selectedFile
      ? reviewFiles.find((file) => file.path === selectedFile.path)
      : undefined;
  const reviewRevision = reviewFile?.revision;
  const patchPath = selectedFile?.path;

  useEffect(() => {
    if (scope !== 'pr') return;
    let active = true;
    setReviewLoading(true);
    setError(null);
    void listReviewPullRequests(props.api, props.workspaceId)
      .then((items) => {
        if (!active) return;
        setPullRequests(items);
        setReviewUrl((current) =>
          items.some(({ url }) => url === current) ? current : (items[0]?.url ?? '')
        );
      })
      .catch((cause) => {
        if (active) setError(describeCallError(cause));
      })
      .finally(() => {
        if (active) setReviewLoading(false);
      });
    return () => {
      active = false;
    };
  }, [scope, props.api, props.workspaceId, reviewRefresh]);

  useEffect(() => {
    if (scope !== 'pr' || !reviewUrl) return;
    let active = true;
    let fetching = false;
    const read = async () => {
      if (fetching) return;
      fetching = true;
      const version = reviewWriteVersion.current;
      try {
        const result = await fetchReviewFiles(props.api, props.workspaceId, reviewUrl);
        if (active && version === reviewWriteVersion.current) {
          setReviewAccount(result.account);
          setReviewFiles(result.files);
        }
      } catch (cause) {
        if (active) setError(describeCallError(cause));
      } finally {
        fetching = false;
        if (active) setReviewLoading(false);
      }
    };
    setReviewLoading(true);
    void read();
    const timer = setInterval(() => void read(), 30_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [scope, props.api, props.workspaceId, reviewUrl, reviewRefresh]);

  async function toggleReview(file: ReviewFile) {
    if (savingReview || !reviewAccount) return;
    setSavingReview(true);
    reviewWriteVersion.current += 1;
    setError(null);
    try {
      await setReviewViewed(props.api, props.workspaceId, reviewUrl, file, reviewAccount);
      reviewWriteVersion.current += 1;
      setReviewFiles((current) =>
        current.map((value) =>
          value.path === file.path && value.revision === file.revision
            ? { ...value, viewed: !file.viewed }
            : value
        )
      );
    } catch (cause) {
      setError(describeCallError(cause));
    } finally {
      setSavingReview(false);
    }
  }

  const loadFiles = useCallback(async () => {
    setLoadingFiles(true);
    setError(null);
    try {
      const [unstaged, staged] = await Promise.all([
        fetchChangedFiles(props.api, props.workspaceId, 'working-vs-index'),
        fetchChangedFiles(props.api, props.workspaceId, 'staged-vs-head'),
      ]);
      setUnstagedFiles(unstaged);
      setStagedFiles(staged);
    } catch (cause) {
      setError(describeCallError(cause));
    } finally {
      setLoadingFiles(false);
    }
  }, [props.api, props.workspaceId]);

  useEffect(() => {
    void loadFiles();
  }, [loadFiles]);

  useEffect(() => {
    if (!patchPath || (scope === 'pr' && !reviewRevision)) {
      setHunks([]);
      setLoadingHunks(false);
      return;
    }
    let active = true;
    setLoadingHunks(true);
    setError(null);
    const patch =
      scope === 'pr'
        ? fetchReviewHunks(props.api, props.workspaceId, reviewUrl, {
            path: patchPath,
            revision: reviewRevision!,
          })
        : fetchFileHunks(props.api, props.workspaceId, patchPath, scope);
    void patch
      .then((nextHunks) => {
        if (active) setHunks(nextHunks);
      })
      .catch((cause) => {
        if (active) setError(describeCallError(cause));
      })
      .finally(() => {
        if (active) setLoadingHunks(false);
      });
    return () => {
      active = false;
    };
  }, [props.api, props.workspaceId, patchPath, scope, reviewUrl, reviewRevision]);

  // Android geri tuşu: dosya açıkken önce listeye döner, sayfayı kapatmaz.
  const hasSelectedFile = selectedFile !== null;
  useEffect(() => {
    if (!hasSelectedFile) return;
    return pushOverlayBack(() => setSelectedFile(null));
  }, [hasSelectedFile]);

  const activeFiles =
    scope === 'pr' ? reviewFiles : scope === 'unstaged' ? unstagedFiles : stagedFiles;
  const unreadFile = reviewFiles.find((file) => !file.viewed);
  const reviewedCount = reviewFiles.filter((file) => file.viewed).length;
  const filesBusy = scope === 'pr' ? reviewLoading : loadingFiles;
  const filteredFiles = useMemo(() => {
    const q = fileFilter.trim().toLowerCase();
    if (!q) return activeFiles;
    return activeFiles.filter((f) => f.path.toLowerCase().includes(q));
  }, [activeFiles, fileFilter]);

  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const f of activeFiles) {
      additions += f.additions;
      deletions += f.deletions;
    }
    return { additions, deletions };
  }, [activeFiles]);

  async function copyText(id: string, text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      triggerHaptic('light');
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
    } catch {
      // yoksay
    }
  }

  return (
    <Sheet
      open
      size="full"
      onClose={props.onClose}
      className={`cv-diff-sheet${selectedFile ? ' is-file' : ''}`}
      title={
        selectedFile ? (
          <button
            type="button"
            className="cv-diff-back"
            onClick={() => setSelectedFile(null)}
            aria-label="Dosya listesine dön"
          >
            <ChevronLeftIcon size={20} />
            <span>{selectedFile.path.split('/').pop()}</span>
          </button>
        ) : (
          'Değişiklikler'
        )
      }
      subtitle={
        selectedFile
          ? selectedFile.path
          : scope === 'pr'
            ? `${reviewedCount} / ${reviewFiles.length} dosya incelendi`
            : `${unstagedFiles.length} hazırlanmamış · ${stagedFiles.length} hazırlanan`
      }
      headerAction={
        selectedFile ? (
          <IconButton
            label="Dosya yolunu kopyala"
            onClick={() => void copyText('path', selectedFile.path)}
          >
            {copiedId === 'path' ? <CheckIcon size={18} /> : <CopyIcon size={18} />}
          </IconButton>
        ) : (
          <IconButton
            label="Değişiklikleri yenile"
            className={filesBusy ? 'cv-spin' : undefined}
            onClick={() =>
              scope === 'pr' ? setReviewRefresh((revision) => revision + 1) : void loadFiles()
            }
          >
            <RefreshIcon size={18} />
          </IconButton>
        )
      }
    >
      {!selectedFile ? (
        <>
          <div className="cv-seg" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={scope === 'unstaged'}
              className={`cv-seg-btn${scope === 'unstaged' ? ' is-active' : ''}`}
              onClick={() => setScope('unstaged')}
            >
              Hazırlanmamış · {unstagedFiles.length}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={scope === 'staged'}
              className={`cv-seg-btn${scope === 'staged' ? ' is-active' : ''}`}
              onClick={() => setScope('staged')}
            >
              Hazırlanan · {stagedFiles.length}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={scope === 'pr'}
              className={`cv-seg-btn${scope === 'pr' ? ' is-active' : ''}`}
              onClick={() => {
                setFileFilter('');
                setScope('pr');
              }}
            >
              PR
            </button>
          </div>

          {scope === 'pr' && pullRequests.length > 0 ? (
            <div className="cv-diff-bar">
              <select
                className="sv-field cv-diff-select"
                aria-label="İncelenecek PR"
                value={reviewUrl}
                onChange={(event) => {
                  setReviewFiles([]);
                  setReviewUrl(event.target.value);
                }}
              >
                {pullRequests.map((pr) => (
                  <option key={pr.url} value={pr.url}>
                    #{pr.number} {pr.title}
                  </option>
                ))}
              </select>
              {unreadFile ? (
                <Button
                  variant="secondary"
                  disabled={reviewLoading}
                  onClick={() => setSelectedFile(unreadFile)}
                >
                  Devam et
                </Button>
              ) : null}
            </div>
          ) : null}

          {activeFiles.length > 0 ? (
            <div className="cv-diff-summary">
              <span>{activeFiles.length} dosya</span>
              <span className="cv-diff-counts">
                {totals.additions > 0 ? <span className="is-add">+{totals.additions}</span> : null}
                {totals.deletions > 0 ? <span className="is-del">-{totals.deletions}</span> : null}
              </span>
            </div>
          ) : null}

          {activeFiles.length > 4 ? (
            <div className="sv-search cv-diff-search">
              <SearchIcon size={17} />
              <input
                type="search"
                value={fileFilter}
                placeholder="Dosya filtrele…"
                aria-label="Dosya filtrele"
                onChange={(e) => setFileFilter(e.target.value)}
              />
              {fileFilter ? (
                <IconButton label="Filtreyi temizle" onClick={() => setFileFilter('')}>
                  <XIcon size={17} />
                </IconButton>
              ) : null}
            </div>
          ) : null}
        </>
      ) : scope === 'pr' && reviewFile ? (
        <div className="cv-diff-bar">
          <Button
            variant="secondary"
            block
            aria-pressed={reviewFile.viewed}
            disabled={savingReview || loadingHunks || !reviewAccount}
            leading={reviewFile.viewed ? <CheckIcon size={17} /> : undefined}
            onClick={() => void toggleReview(reviewFile)}
          >
            {reviewFile.viewed ? 'İncelenmedi olarak işaretle' : 'İncelendi olarak işaretle'}
          </Button>
        </div>
      ) : props.onAskAboutFile ? (
        <div className="cv-diff-bar">
          <Button
            variant="secondary"
            block
            leading={<MessageSquareIcon size={17} />}
            onClick={() => {
              triggerHaptic('light');
              props.onAskAboutFile?.(selectedFile.path);
              props.onClose();
            }}
          >
            Bu dosya hakkında ajana sor
          </Button>
        </div>
      ) : null}

      <ErrorNote message={error} />

      {selectedFile ? (
        loadingHunks ? (
          <Loading label="Diff yükleniyor…" />
        ) : hunks.length === 0 ? (
          <Empty icon={<FileCodeIcon size={28} />} title="Metin diff bulunamadı">
            Dosya ikili olabilir veya bu kapsamda değişiklik içermiyor.
          </Empty>
        ) : (
          <div className="cv-hunks">
            {hunks.map((hunk) => (
              <div key={hunk.id} className="cv-hunk">
                <div className="cv-hunk-head">
                  <span className="cv-hunk-title">{hunk.header}</span>
                  <button
                    type="button"
                    className={`cv-md-copy${copiedId === hunk.id ? ' is-copied' : ''}`}
                    onClick={() =>
                      void copyText(hunk.id, `${hunk.header}\n${hunk.lines.join('\n')}`)
                    }
                  >
                    {copiedId === hunk.id ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                    <span>{copiedId === hunk.id ? 'Kopyalandı' : 'Kopyala'}</span>
                  </button>
                </div>
                <pre className="cv-hunk-code">
                  {hunk.lines.map((line, idx) => {
                    const cls = line.startsWith('+')
                      ? 'is-add'
                      : line.startsWith('-')
                        ? 'is-del'
                        : 'is-ctx';
                    return (
                      <div key={idx} className={`cv-diff-line ${cls}`}>
                        {line || ' '}
                      </div>
                    );
                  })}
                </pre>
              </div>
            ))}
          </div>
        )
      ) : filesBusy ? (
        <Loading label="Değişen dosyalar alınıyor…" />
      ) : filteredFiles.length === 0 ? (
        <Empty icon={<FileCodeIcon size={28} />} title="Değişiklik yok">
          {fileFilter
            ? 'Filtreye uyan dosya bulunamadı.'
            : scope === 'pr'
              ? 'Bu çalışma alanında incelenecek açık PR dosyası yok.'
              : scope === 'unstaged'
                ? 'Çalışma ağacında hazırlanmamış değişiklik yok.'
                : 'Hazırlanan (staged) dosya yok.'}
        </Empty>
      ) : (
        <div className="sv-list cv-diff-files">
          {filteredFiles.map((file) => {
            const badge = STATUS_BADGE[file.status] ?? STATUS_BADGE['modified']!;
            const slash = file.path.lastIndexOf('/');
            return (
              <button
                key={file.path}
                type="button"
                className="cv-diff-file"
                onClick={() => setSelectedFile(file)}
              >
                <span className={`cv-diff-status ${badge.cls}`}>{badge.label}</span>
                <span className="cv-diff-file-main">
                  <span className="cv-diff-file-name">{file.path.slice(slash + 1)}</span>
                  {slash > 0 ? (
                    <span className="cv-diff-file-dir">{file.path.slice(0, slash)}</span>
                  ) : null}
                </span>
                {'viewed' in file && file.viewed ? (
                  <span className="cv-diff-viewed" aria-label="İncelendi">
                    <CheckIcon size={16} />
                  </span>
                ) : null}
                <span className="cv-diff-counts">
                  {file.additions > 0 ? <span className="is-add">+{file.additions}</span> : null}
                  {file.deletions > 0 ? <span className="is-del">-{file.deletions}</span> : null}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </Sheet>
  );
}
