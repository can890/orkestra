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
  MAC_UPDATE_REQUIRED_NOTE,
  describeCallError,
  fetchChangedFiles,
  fetchFileHunks,
  isUnsupportedProcedureError,
  topicOf,
  unwrapResult,
  type MobileGitChange,
  type MobileGitDiffHunk,
  type RemoteApi,
} from '@/core/wire-client';
import { CodeReviewSheet, type RemoteAgentCatalogItem } from './CodeReviewSheet';
import { Empty, ErrorNote, Loading } from './components';
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronLeftIcon,
  CopyIcon,
  FileCodeIcon,
  GitBranchIcon,
  MessageSquareIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  ShieldAlertIcon,
  XIcon,
} from './icons';
import { Button, Chip, IconButton, Sheet } from './kit';
import { pushOverlayBack } from './overlay-back';

type DiffScopeTab = 'unstaged' | 'staged' | 'pr';
type MergeStrategy = 'squash' | 'merge';

type PullRequestMeta = {
  repositoryUrl: string;
  number: number;
  isDraft: boolean;
  headRefName: string | null;
  baseRefName: string | null;
};

const STATUS_BADGE: Readonly<Record<string, { label: string; cls: string }>> = {
  added: { label: 'A', cls: 'is-add' },
  modified: { label: 'M', cls: 'is-mod' },
  deleted: { label: 'D', cls: 'is-del' },
  renamed: { label: 'R', cls: 'is-mod' },
};

const callRemote = (api: RemoteApi, path: string, input?: unknown) =>
  (api.call as (p: string, i: unknown) => Promise<unknown>)(path, input);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deriveRepositoryUrlFromPrUrl(prUrl: string): string | null {
  try {
    const u = new URL(prUrl);
    const cleaned = u.pathname
      .replace(/\/pull\/\d+.*$/i, '')
      .replace(/\/-\/merge_requests\/\d+.*$/i, '')
      .replace(/\/pulls\/\d+.*$/i, '')
      .replace(/\/pull-requests\/\d+.*$/i, '')
      .replace(/\/+$/, '');
    if (!cleaned || cleaned === '/') return null;
    return `${u.origin}${cleaned}`;
  } catch {
    return null;
  }
}

function makeMutationId(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  return `m-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function MobileDiffSheet(props: {
  api: RemoteApi;
  workspaceId: string;
  onAskAboutFile?: (filePath: string) => void;
  onClose: () => void;
  projectId?: string;
  taskId?: string;
  currentProviderId?: string | null;
  catalog?: RemoteAgentCatalogItem[];
  agentNames?: Record<string, string>;
  onOpenConversation?: (conversationId: string, providerId: string, title: string) => void;
}) {
  const [scope, setScope] = useState<DiffScopeTab>('unstaged');
  const [unstagedFiles, setUnstagedFiles] = useState<MobileGitChange[]>([]);
  const [stagedFiles, setStagedFiles] = useState<MobileGitChange[]>([]);
  const [loadingFiles, setLoadingFiles] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [fileFilter, setFileFilter] = useState('');

  const [selectedFile, setSelectedFile] = useState<MobileGitChange | null>(null);
  const [hunks, setHunks] = useState<MobileGitDiffHunk[]>([]);
  const [loadingHunks, setLoadingHunks] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Git eylem durumları
  const [mutatingPath, setMutatingPath] = useState<string | null>(null);
  const [gitBusy, setGitBusy] = useState<'stageAll' | 'commit' | 'push' | null>(null);
  const [commitOpen, setCommitOpen] = useState(false);
  const [commitMessage, setCommitMessage] = useState('');
  const [confirmCommit, setConfirmCommit] = useState(false);
  const [confirmPush, setConfirmPush] = useState(false);

  // Kod inceleme çekmecesi
  const [reviewModalOpen, setReviewModalOpen] = useState(false);

  // PR inceleme + yönetim durumları
  const [pullRequests, setPullRequests] = useState<ReviewPullRequest[]>([]);
  const [reviewUrl, setReviewUrl] = useState('');
  const [reviewAccount, setReviewAccount] = useState('');
  const reviewWriteVersion = useRef(0);
  const [reviewFiles, setReviewFiles] = useState<ReviewFile[]>([]);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewRefresh, setReviewRefresh] = useState(0);
  const [savingReview, setSavingReview] = useState(false);

  const [prMeta, setPrMeta] = useState<PullRequestMeta | null>(null);
  const [prBusy, setPrBusy] = useState<'ready' | 'merge' | 'autoMerge' | 'create' | null>(null);
  const [mergeStrategy, setMergeStrategy] = useState<MergeStrategy>('squash');
  const [confirmMerge, setConfirmMerge] = useState(false);
  const [autoMergeEnabled, setAutoMergeEnabled] = useState(false);

  // Yeni PR oluşturma formu
  const [createPrOpen, setCreatePrOpen] = useState(false);
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [prDraft, setPrDraft] = useState(false);
  const [prRepoUrl, setPrRepoUrl] = useState('');
  const [prHeadBranch, setPrHeadBranch] = useState('');
  const [prBaseBranch, setPrBaseBranch] = useState('main');

  const reviewFile =
    scope === 'pr' && selectedFile
      ? reviewFiles.find((file) => file.path === selectedFile.path)
      : undefined;
  const reviewRevision = reviewFile?.revision;
  const patchPath = selectedFile?.path;
  const activePr = useMemo(
    () => pullRequests.find((pr) => pr.url === reviewUrl) ?? null,
    [pullRequests, reviewUrl]
  );

  // Çalışma alanı dal adı ve uzak depo URL'sini (varsa) canlı konudan sessizce öğren.
  useEffect(() => {
    const subs: Array<{ dispose(): void }> = [];
    const headSub = props.api.live<unknown>(
      topicOf('sourceControl.checkout.model.head', { workspaceId: props.workspaceId }),
      (value) => {
        if (!isRecord(value)) return;
        const ref = typeof value['ref'] === 'string' ? value['ref'] : '';
        const branch = ref.replace(/^refs\/heads\//, '').trim();
        if (branch) setPrHeadBranch((prev) => prev || branch);
      }
    );
    void headSub.ready.catch(() => {});
    subs.push(headSub);

    if (props.projectId) {
      const remSub = props.api.live<unknown>(
        topicOf('sourceControl.repository.model.remotes', { projectId: props.projectId }),
        (value) => {
          if (!isRecord(value) || !Array.isArray(value['remotes'])) return;
          const origin =
            value['remotes'].find((r) => isRecord(r) && r['name'] === 'origin') ??
            value['remotes'][0];
          if (isRecord(origin) && typeof origin['url'] === 'string' && origin['url'].trim()) {
            setPrRepoUrl((prev) => prev || origin['url'] as string);
          }
        }
      );
      void remSub.ready.catch(() => {});
      subs.push(remSub);
    }
    return () => {
      for (const s of subs) s.dispose();
    };
  }, [props.api, props.workspaceId, props.projectId]);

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
    if (scope !== 'pr' || !reviewUrl) {
      setPrMeta(null);
      return;
    }
    const repoUrl = deriveRepositoryUrlFromPrUrl(reviewUrl);
    const prObj = pullRequests.find((item) => item.url === reviewUrl);
    if (repoUrl && prObj) {
      setPrMeta({
        repositoryUrl: repoUrl,
        number: prObj.number,
        isDraft: false,
        headRefName: null,
        baseRefName: null,
      });
      setConfirmMerge(false);
      void callRemote(props.api, 'pullRequests.getPullRequestByUrl', {
        repositoryUrl: repoUrl,
        url: reviewUrl,
      })
        .then((raw) => {
          const data = unwrapResult(raw);
          if (isRecord(data) && isRecord(data['pr'])) {
            const pr = data['pr'];
            setPrMeta({
              repositoryUrl:
                typeof pr['repositoryUrl'] === 'string' ? pr['repositoryUrl'] : repoUrl,
              number: prObj.number,
              isDraft: pr['isDraft'] === true,
              headRefName: typeof pr['headRefName'] === 'string' ? pr['headRefName'] : null,
              baseRefName: typeof pr['baseRefName'] === 'string' ? pr['baseRefName'] : null,
            });
          }
        })
        .catch(() => {
          // Eski masaüstünde getPullRequestByUrl kapalıysa türetilen temel bilgiyle devam et.
        });
    }
  }, [scope, reviewUrl, pullRequests, props.api]);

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

  async function toggleFileStage(filePath: string, action: 'stage' | 'unstage'): Promise<void> {
    if (mutatingPath || gitBusy) return;
    triggerHaptic('light');
    setMutatingPath(filePath);
    setError(null);
    setStatusNote(null);
    try {
      unwrapResult(
        await callRemote(props.api, `sourceControl.checkout.model.${action}`, {
          key: { workspaceId: props.workspaceId },
          input: { paths: [filePath] },
          mutationId: makeMutationId(),
        })
      );
      await loadFiles();
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setMutatingPath(null);
    }
  }

  async function handleStageAll(): Promise<void> {
    if (gitBusy) return;
    triggerHaptic('light');
    setGitBusy('stageAll');
    setError(null);
    setStatusNote(null);
    try {
      unwrapResult(
        await callRemote(props.api, 'sourceControl.checkout.model.stageAll', {
          key: { workspaceId: props.workspaceId },
          input: {},
          mutationId: makeMutationId(),
        })
      );
      setStatusNote('Tüm değişiklikler hazırlandı (staged).');
      await loadFiles();
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setGitBusy(null);
    }
  }

  async function handleCommit(): Promise<void> {
    const clean = commitMessage.trim();
    if (!clean || gitBusy) return;
    triggerHaptic('medium');
    setGitBusy('commit');
    setError(null);
    setStatusNote(null);
    try {
      unwrapResult(
        await callRemote(props.api, 'sourceControl.checkout.model.commit', {
          key: { workspaceId: props.workspaceId },
          input: { message: clean },
          mutationId: makeMutationId(),
        })
      );
      setCommitMessage('');
      setCommitOpen(false);
      setConfirmCommit(false);
      setStatusNote('Commit başarıyla oluşturuldu.');
      await loadFiles();
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setGitBusy(null);
    }
  }

  async function handlePush(): Promise<void> {
    if (gitBusy) return;
    triggerHaptic('medium');
    setGitBusy('push');
    setError(null);
    setStatusNote(null);
    try {
      unwrapResult(
        await callRemote(props.api, 'sourceControl.checkout.push.start', {
          workspaceId: props.workspaceId,
        })
      );
      setConfirmPush(false);
      setStatusNote('Push işlemi başlatıldı.');
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setGitBusy(null);
    }
  }

  async function handleMarkReady(): Promise<void> {
    if (!prMeta || prBusy) return;
    triggerHaptic('medium');
    setPrBusy('ready');
    setError(null);
    setStatusNote(null);
    try {
      unwrapResult(
        await callRemote(props.api, 'pullRequests.markReadyForReview', {
          repositoryUrl: prMeta.repositoryUrl,
          number: prMeta.number,
        })
      );
      setPrMeta((prev) => (prev ? { ...prev, isDraft: false } : prev));
      setStatusNote(`PR #${prMeta.number} incelemeye hazır duruma alındı.`);
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setPrBusy(null);
    }
  }

  async function handleMergePr(): Promise<void> {
    if (!prMeta || prBusy) return;
    triggerHaptic('warning');
    setPrBusy('merge');
    setError(null);
    setStatusNote(null);
    try {
      unwrapResult(
        await callRemote(props.api, 'pullRequests.mergePullRequest', {
          repositoryUrl: prMeta.repositoryUrl,
          number: prMeta.number,
          options: { strategy: mergeStrategy },
        })
      );
      setConfirmMerge(false);
      setStatusNote(`PR #${prMeta.number} birleştirildi.`);
      setReviewRefresh((rev) => rev + 1);
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setPrBusy(null);
    }
  }

  async function handleToggleAutoMerge(): Promise<void> {
    if (!prMeta || prBusy) return;
    const nextEnabled = !autoMergeEnabled;
    triggerHaptic('light');
    setPrBusy('autoMerge');
    setError(null);
    setStatusNote(null);
    try {
      unwrapResult(
        await callRemote(props.api, 'pullRequests.setPullRequestAutoMerge', {
          repositoryUrl: prMeta.repositoryUrl,
          number: prMeta.number,
          enabled: nextEnabled,
          strategy: mergeStrategy,
        })
      );
      setAutoMergeEnabled(nextEnabled);
      setStatusNote(nextEnabled ? 'Auto-Merge etkinleştirildi.' : 'Auto-Merge kapatıldı.');
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setPrBusy(null);
    }
  }

  async function handleCreatePr(): Promise<void> {
    const title = prTitle.trim();
    const repositoryUrl = prRepoUrl.trim();
    const head = prHeadBranch.trim();
    const base = prBaseBranch.trim() || 'main';
    if (!title || !repositoryUrl || !head || prBusy) return;

    triggerHaptic('medium');
    setPrBusy('create');
    setError(null);
    setStatusNote(null);
    try {
      const created = unwrapResult(
        await callRemote(props.api, 'pullRequests.createPullRequest', {
          repositoryUrl,
          head,
          base,
          title,
          ...(prBody.trim() ? { body: prBody.trim() } : {}),
          draft: prDraft,
        })
      );
      const prNum = isRecord(created) && typeof created['number'] === 'number' ? created['number'] : null;
      setCreatePrOpen(false);
      setPrTitle('');
      setPrBody('');
      setPrDraft(false);
      setStatusNote(prNum ? `PR #${prNum} oluşturuldu.` : 'Yeni PR oluşturuldu.');
      setReviewRefresh((rev) => rev + 1);
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setPrBusy(null);
    }
  }

  const activeFiles =
    scope === 'pr' ? reviewFiles : scope === 'unstaged' ? unstagedFiles : stagedFiles;
  const unreadFile = reviewFiles.find((file) => !file.viewed);
  const reviewedCount = reviewFiles.filter((file) => file.viewed).length;
  const filesBusy = scope === 'pr' ? reviewLoading : loadingFiles;
  const hasAnyLocalChanges = unstagedFiles.length > 0 || stagedFiles.length > 0;
  const canCodeReview = Boolean(props.projectId && props.taskId);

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

  const gitFooter =
    !selectedFile && scope !== 'pr' && (hasAnyLocalChanges || commitOpen) ? (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, width: '100%' }}>
        {commitOpen ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <input
              type="text"
              className="sv-field"
              value={commitMessage}
              placeholder="Commit mesajı yaz…"
              aria-label="Commit mesajı"
              onChange={(event) => {
                setCommitMessage(event.target.value);
                setConfirmCommit(false);
              }}
            />
            <div style={{ display: 'flex', gap: 8 }}>
              {confirmCommit ? (
                <>
                  <Button
                    variant="primary"
                    size="sm"
                    block
                    busy={gitBusy === 'commit'}
                    disabled={!commitMessage.trim()}
                    onClick={() => void handleCommit()}
                  >
                    Onayla ve Commit Et
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={gitBusy === 'commit'}
                    onClick={() => setConfirmCommit(false)}
                  >
                    Vazgeç
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    variant="primary"
                    size="sm"
                    block
                    disabled={!commitMessage.trim() || stagedFiles.length === 0}
                    onClick={() => {
                      triggerHaptic('light');
                      setConfirmCommit(true);
                    }}
                  >
                    Commit ({stagedFiles.length})
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setCommitOpen(false);
                      setConfirmCommit(false);
                    }}
                  >
                    Kapat
                  </Button>
                </>
              )}
            </div>
          </div>
        ) : null}

        <div style={{ display: 'flex', gap: 8, alignItems: 'center', width: '100%' }}>
          {unstagedFiles.length > 0 ? (
            <Button
              variant="secondary"
              size="sm"
              busy={gitBusy === 'stageAll'}
              disabled={gitBusy !== null}
              leading={<PlusIcon size={14} />}
              onClick={() => void handleStageAll()}
              style={{ flex: 1 }}
            >
              Tümünü Hazırla
            </Button>
          ) : null}

          <Button
            variant={commitOpen ? 'primary' : 'secondary'}
            size="sm"
            disabled={gitBusy !== null || stagedFiles.length === 0}
            onClick={() => {
              triggerHaptic('light');
              setCommitOpen((prev) => !prev);
              setConfirmCommit(false);
              setConfirmPush(false);
            }}
            style={{ flex: 1 }}
          >
            Commit
          </Button>

          {confirmPush ? (
            <>
              <Button
                variant="primary"
                size="sm"
                busy={gitBusy === 'push'}
                leading={<ArrowUpIcon size={14} />}
                onClick={() => void handlePush()}
                style={{ flex: 1 }}
              >
                Push Onayla
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={gitBusy === 'push'}
                onClick={() => setConfirmPush(false)}
              >
                İptal
              </Button>
            </>
          ) : (
            <Button
              variant="secondary"
              size="sm"
              disabled={gitBusy !== null}
              leading={<ArrowUpIcon size={14} />}
              onClick={() => {
                triggerHaptic('light');
                setConfirmPush(true);
                setCommitOpen(false);
              }}
              style={{ flex: 1 }}
            >
              Push
            </Button>
          )}
        </div>
      </div>
    ) : undefined;

  return (
    <>
      <Sheet
        open
        size="full"
        onClose={props.onClose}
        className={`cv-diff-sheet${selectedFile ? ' is-file' : ''}`}
        footer={gitFooter}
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
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              {canCodeReview ? (
                <Button
                  variant="secondary"
                  size="sm"
                  leading={<ShieldAlertIcon size={14} />}
                  onClick={() => {
                    triggerHaptic('light');
                    setReviewModalOpen(true);
                  }}
                >
                  İncelet
                </Button>
              ) : null}
              <IconButton
                label="Değişiklikleri yenile"
                className={filesBusy ? 'cv-spin' : undefined}
                onClick={() =>
                  scope === 'pr' ? setReviewRefresh((revision) => revision + 1) : void loadFiles()
                }
              >
                <RefreshIcon size={18} />
              </IconButton>
            </div>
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

            {statusNote ? (
              <div
                role="status"
                style={{
                  margin: '8px 0 4px',
                  padding: '9px 12px',
                  borderRadius: 'var(--sv-r-md)',
                  border: '1px solid var(--sv-ok-line)',
                  background: 'var(--sv-ok-soft)',
                  color: 'var(--sv-ok)',
                  fontSize: '13px',
                  fontWeight: 600,
                }}
              >
                {statusNote}
              </div>
            ) : null}

            {scope === 'pr' && pullRequests.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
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

                {prMeta && activePr ? (
                  <div
                    style={{
                      padding: '10px 12px',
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
                        flexWrap: 'wrap',
                      }}
                    >
                      <span style={{ fontSize: '12.5px', fontWeight: 650, color: 'var(--sv-muted)' }}>
                        PR İşlemleri · #{prMeta.number}
                      </span>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ fontSize: '12px', color: 'var(--sv-muted)' }}>Auto-Merge</span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={autoMergeEnabled}
                          aria-label="Auto-Merge anahtarı"
                          disabled={prBusy !== null}
                          className={`sv-switch${autoMergeEnabled ? ' is-on' : ''}`}
                          onClick={() => void handleToggleAutoMerge()}
                        >
                          <span className="sv-switch-knob" />
                        </button>
                      </div>
                    </div>

                    {prMeta.isDraft ? (
                      <Button
                        variant="primary"
                        size="sm"
                        block
                        busy={prBusy === 'ready'}
                        onClick={() => void handleMarkReady()}
                      >
                        Hazıra Çek
                      </Button>
                    ) : (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                        <Chip
                          selected={mergeStrategy === 'squash'}
                          onClick={() => setMergeStrategy('squash')}
                        >
                          Squash
                        </Chip>
                        <Chip
                          selected={mergeStrategy === 'merge'}
                          onClick={() => setMergeStrategy('merge')}
                        >
                          Merge
                        </Chip>
                        {confirmMerge ? (
                          <>
                            <Button
                              variant="danger"
                              size="sm"
                              busy={prBusy === 'merge'}
                              onClick={() => void handleMergePr()}
                              style={{ marginLeft: 'auto' }}
                            >
                              Evet, Birleştir
                            </Button>
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={prBusy === 'merge'}
                              onClick={() => setConfirmMerge(false)}
                            >
                              Vazgeç
                            </Button>
                          </>
                        ) : (
                          <Button
                            variant="primary"
                            size="sm"
                            disabled={prBusy !== null}
                            onClick={() => {
                              triggerHaptic('light');
                              setConfirmMerge(true);
                            }}
                            style={{ marginLeft: 'auto' }}
                          >
                            Birleştir
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            ) : null}

            {scope === 'pr' && !reviewLoading && pullRequests.length === 0 ? (
              <div style={{ margin: '10px 0' }}>
                {createPrOpen ? (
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
                      Yeni Pull Request Aç
                    </strong>
                    <div>
                      <span className="sv-label">PR Başlığı</span>
                      <input
                        type="text"
                        className="sv-field"
                        value={prTitle}
                        placeholder="Örn: Mobil Git ve PR aksiyonlarını ekle"
                        onChange={(event) => setPrTitle(event.target.value)}
                      />
                    </div>
                    <div>
                      <span className="sv-label">Açıklama (isteğe bağlı)</span>
                      <textarea
                        className="sv-field"
                        rows={3}
                        value={prBody}
                        placeholder="Değişikliklerin kısa özeti…"
                        onChange={(event) => setPrBody(event.target.value)}
                      />
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                      <div>
                        <span className="sv-label">Kaynak dal</span>
                        <input
                          type="text"
                          className="sv-field"
                          value={prHeadBranch}
                          placeholder="feature/..."
                          onChange={(event) => setPrHeadBranch(event.target.value)}
                        />
                      </div>
                      <div>
                        <span className="sv-label">Hedef dal</span>
                        <input
                          type="text"
                          className="sv-field"
                          value={prBaseBranch}
                          placeholder="main"
                          onChange={(event) => setPrBaseBranch(event.target.value)}
                        />
                      </div>
                    </div>
                    {!prRepoUrl ? (
                      <div>
                        <span className="sv-label">Depo URL</span>
                        <input
                          type="url"
                          className="sv-field"
                          value={prRepoUrl}
                          placeholder="https://github.com/sahip/depo"
                          onChange={(event) => setPrRepoUrl(event.target.value)}
                        />
                      </div>
                    ) : null}
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <span style={{ fontSize: '13.5px', color: 'var(--sv-text-2)' }}>
                        Taslak (Draft) olarak aç
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={prDraft}
                        aria-label="Taslak olarak aç"
                        className={`sv-switch${prDraft ? ' is-on' : ''}`}
                        onClick={() => setPrDraft((prev) => !prev)}
                      >
                        <span className="sv-switch-knob" />
                      </button>
                    </div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <Button
                        variant="primary"
                        size="md"
                        block
                        busy={prBusy === 'create'}
                        disabled={!prTitle.trim() || !prHeadBranch.trim() || !prRepoUrl.trim()}
                        leading={<GitBranchIcon size={16} />}
                        onClick={() => void handleCreatePr()}
                      >
                        PR Oluştur
                      </Button>
                      <Button
                        variant="secondary"
                        size="md"
                        disabled={prBusy === 'create'}
                        onClick={() => setCreatePrOpen(false)}
                      >
                        Vazgeç
                      </Button>
                    </div>
                  </div>
                ) : (
                  <Button
                    variant="primary"
                    size="md"
                    block
                    leading={<GitBranchIcon size={16} />}
                    onClick={() => {
                      triggerHaptic('light');
                      setCreatePrOpen(true);
                    }}
                  >
                    Yeni PR Aç
                  </Button>
                )}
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
              const isStageable = scope === 'unstaged' || scope === 'staged';
              const rowBusy = mutatingPath === file.path;
              return (
                <div
                  key={file.path}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    borderBottom: '1px solid var(--sv-line)',
                  }}
                >
                  <button
                    type="button"
                    className="cv-diff-file"
                    onClick={() => setSelectedFile(file)}
                    style={{ flex: 1, minWidth: 0, borderBottom: 0 }}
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

                  {isStageable ? (
                    <button
                      type="button"
                      disabled={rowBusy || gitBusy !== null}
                      aria-label={scope === 'unstaged' ? `${file.path} hazırla` : `${file.path} geri al`}
                      title={scope === 'unstaged' ? 'Hazırla (+)' : 'Geri al (−)'}
                      onClick={() =>
                        void toggleFileStage(file.path, scope === 'unstaged' ? 'stage' : 'unstage')
                      }
                      style={{
                        flex: 'none',
                        width: 40,
                        height: 40,
                        marginRight: 6,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        borderRadius: 'var(--sv-r-sm)',
                        border: '1px solid var(--sv-line)',
                        background: 'var(--sv-surface)',
                        color: scope === 'unstaged' ? 'var(--sv-ok)' : 'var(--sv-warn)',
                        fontSize: '18px',
                        fontWeight: 700,
                      }}
                    >
                      {rowBusy ? <span className="spinner xs" aria-hidden="true" /> : scope === 'unstaged' ? '+' : '−'}
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </Sheet>

      {canCodeReview ? (
        <CodeReviewSheet
          open={reviewModalOpen}
          onClose={() => setReviewModalOpen(false)}
          api={props.api}
          projectId={props.projectId!}
          taskId={props.taskId!}
          currentProviderId={props.currentProviderId}
          catalog={props.catalog ?? []}
          agentNames={props.agentNames ?? {}}
          onStarted={(conversationId, providerId, title) => {
            props.onOpenConversation?.(conversationId, providerId, title);
            props.onClose();
          }}
        />
      ) : null}
    </>
  );
}
