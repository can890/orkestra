import { useCallback, useEffect, useRef, useState } from 'react';
import { triggerHaptic } from '@/core/native-bridge';
import {
  MAC_UPDATE_REQUIRED_NOTE,
  describeCallError,
  isUnsupportedProcedureError,
  unwrapResult,
  type RemoteApi,
} from '@/core/wire-client';
import { ErrorNote, Loading } from './components';
import { ListChecksIcon, RefreshIcon, SearchIcon, XIcon } from './icons';
import { Chip, EmptyState, IconButton, Sheet } from './kit';

type ConnectedProvider = {
  id: string;
  label: string;
  detail: string | null;
  supportsIssueContext: boolean;
};

type RemoteIssueItem = {
  provider: string;
  identifier: string;
  displayKey: string;
  title: string;
  url: string;
  status: string | null;
  project: string | null;
  description: string | null;
  context: string | null;
  accountId: string | null;
};

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  github: 'GitHub',
  linear: 'Linear',
  jira: 'Jira',
  notion: 'Notion',
  gitlab: 'GitLab',
  trello: 'Trello',
  asana: 'Asana',
  monday: 'Monday',
  plane: 'Plane',
  plain: 'Plain',
  forgejo: 'Forgejo',
  bitbucket: 'Bitbucket',
  'azure-devops': 'Azure DevOps',
  featurebase: 'Featurebase',
};

const callRemote = (api: RemoteApi, path: string, input?: unknown) =>
  (api.call as (p: string, i: unknown) => Promise<unknown>)(path, input);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseConnections(raw: unknown): ConnectedProvider[] {
  if (!isRecord(raw)) return [];
  const out: ConnectedProvider[] = [];
  for (const [providerId, status] of Object.entries(raw)) {
    if (!isRecord(status) || status['connected'] !== true) continue;
    const caps = isRecord(status['capabilities']) ? status['capabilities'] : {};
    const label =
      (typeof status['displayName'] === 'string' && status['displayName'].trim()) ||
      PROVIDER_LABELS[providerId] ||
      providerId;
    const detail =
      typeof status['displayDetail'] === 'string' && status['displayDetail'].trim()
        ? status['displayDetail'].trim()
        : null;
    out.push({
      id: providerId,
      label,
      detail,
      supportsIssueContext: caps['supportsIssueContext'] !== false,
    });
  }
  return out;
}

function parseIssueItem(raw: unknown, fallbackProvider: string): RemoteIssueItem | null {
  if (!isRecord(raw)) return null;
  const identifier = typeof raw['identifier'] === 'string' ? raw['identifier'].trim() : '';
  const title = typeof raw['title'] === 'string' ? raw['title'].trim() : '';
  if (!identifier && !title) return null;
  const displayKey =
    (typeof raw['displayIdentifier'] === 'string' && raw['displayIdentifier'].trim()) ||
    identifier ||
    title;
  return {
    provider: typeof raw['provider'] === 'string' && raw['provider'] ? raw['provider'] : fallbackProvider,
    identifier: identifier || displayKey,
    displayKey,
    title: title || displayKey,
    url: typeof raw['url'] === 'string' ? raw['url'] : '',
    status: typeof raw['status'] === 'string' && raw['status'].trim() ? raw['status'].trim() : null,
    project: typeof raw['project'] === 'string' && raw['project'].trim() ? raw['project'].trim() : null,
    description:
      typeof raw['description'] === 'string' && raw['description'].trim()
        ? raw['description'].trim()
        : null,
    context:
      typeof raw['context'] === 'string' && raw['context'].trim() ? raw['context'].trim() : null,
    accountId:
      typeof raw['accountId'] === 'string' && raw['accountId'].trim()
        ? raw['accountId'].trim()
        : null,
  };
}

function buildFallbackContext(issue: RemoteIssueItem): string {
  const lines = [`[${issue.displayKey}] ${issue.title}`];
  if (issue.status) lines.push(`Durum: ${issue.status}`);
  if (issue.url) lines.push(`Bağlantı: ${issue.url}`);
  if (issue.description) lines.push('', issue.description);
  return lines.join('\n');
}

export function IssuesSheet(props: {
  open: boolean;
  onClose: () => void;
  api: RemoteApi;
  projectId?: string | null;
  onSelectIssue: (issue: {
    title: string;
    key: string;
    provider: string;
    contextText: string;
  }) => void;
}) {
  const [providers, setProviders] = useState<ConnectedProvider[]>([]);
  const [selectedProvider, setSelectedProvider] = useState<string>('');
  const [loadingProviders, setLoadingProviders] = useState(false);

  const [query, setQuery] = useState('');
  const [issues, setIssues] = useState<RemoteIssueItem[]>([]);
  const [loadingIssues, setLoadingIssues] = useState(false);
  const [pickingId, setPickingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);

  const loadConnections = useCallback(async () => {
    setLoadingProviders(true);
    setError(null);
    try {
      const raw = unwrapResult(await callRemote(props.api, 'issues.checkAllConnections', undefined));
      const connected = parseConnections(raw);
      setProviders(connected);
      setSelectedProvider((prev) =>
        connected.some((item) => item.id === prev) ? prev : (connected[0]?.id ?? '')
      );
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
      setProviders([]);
      setSelectedProvider('');
    } finally {
      setLoadingProviders(false);
    }
  }, [props.api]);

  useEffect(() => {
    if (!props.open) return;
    setQuery('');
    setPickingId(null);
    void loadConnections();
  }, [props.open, loadConnections]);

  const loadIssues = useCallback(
    async (provider: string, searchTerm: string) => {
      if (!provider) {
        setIssues([]);
        return;
      }
      const seq = ++requestSeq.current;
      setLoadingIssues(true);
      setError(null);
      try {
        const clean = searchTerm.trim();
        const baseOpts: Record<string, unknown> = {
          limit: 25,
          ...(props.projectId ? { projectId: props.projectId } : {}),
        };
        const raw = clean
          ? unwrapResult(
              await callRemote(props.api, 'issues.searchIssues', {
                provider,
                options: { ...baseOpts, searchTerm: clean },
              })
            )
          : unwrapResult(
              await callRemote(props.api, 'issues.listIssues', {
                provider,
                options: baseOpts,
              })
            );
        if (seq !== requestSeq.current) return;
        const list = Array.isArray(raw) ? raw : [];
        setIssues(
          list
            .map((entry) => parseIssueItem(entry, provider))
            .filter((item): item is RemoteIssueItem => item !== null)
        );
      } catch (cause) {
        if (seq !== requestSeq.current) return;
        setError(
          isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
        );
        setIssues([]);
      } finally {
        if (seq === requestSeq.current) setLoadingIssues(false);
      }
    },
    [props.api, props.projectId]
  );

  useEffect(() => {
    if (!props.open || !selectedProvider) return;
    const timer = setTimeout(() => {
      void loadIssues(selectedProvider, query);
    }, query.trim() ? 260 : 0);
    return () => clearTimeout(timer);
  }, [props.open, selectedProvider, query, loadIssues]);

  async function handlePick(item: RemoteIssueItem): Promise<void> {
    if (pickingId) return;
    triggerHaptic('medium');
    setPickingId(item.identifier);
    setError(null);
    try {
      const providerMeta = providers.find((p) => p.id === item.provider);
      let contextText = item.context || buildFallbackContext(item);
      if (providerMeta?.supportsIssueContext !== false) {
        try {
          const raw = unwrapResult(
            await callRemote(props.api, 'issues.getIssueContext', {
              provider: item.provider,
              options: {
                identifier: item.identifier,
                ...(item.url ? { issueUrl: item.url } : {}),
                ...(item.accountId ? { accountId: item.accountId } : {}),
                ...(props.projectId ? { projectId: props.projectId } : {}),
              },
            })
          );
          const detailed = parseIssueItem(raw, item.provider);
          if (detailed?.context) contextText = detailed.context;
          else if (detailed) contextText = buildFallbackContext(detailed);
        } catch {
          // Bağlam çekilemezse temel görev özetiyle devam et.
        }
      }
      props.onSelectIssue({
        title: item.title,
        key: item.displayKey,
        provider: item.provider,
        contextText,
      });
      props.onClose();
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setPickingId(null);
    }
  }

  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      size="full"
      title="Görev Bağla"
      subtitle="GitHub, Linear, Jira veya Notion kaydını sohbete ekle"
      headerAction={
        <IconButton
          label="Yenile"
          onClick={() => {
            if (selectedProvider) void loadIssues(selectedProvider, query);
            else void loadConnections();
          }}
        >
          <RefreshIcon size={18} />
        </IconButton>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingBottom: 12 }}>
        <ErrorNote message={error} />

        {loadingProviders && providers.length === 0 ? (
          <Loading label="Bağlı sağlayıcılar kontrol ediliyor…" />
        ) : null}

        {!loadingProviders && providers.length === 0 && !error ? (
          <EmptyState icon={<ListChecksIcon size={28} />} title="Bağlı görev kaynağı yok">
            Masaüstü Sovra’da Ayarlar → Entegrasyonlar bölümünden GitHub, Linear, Jira veya Notion
            bağlayınca görevlerin burada görünür.
          </EmptyState>
        ) : null}

        {providers.length > 0 ? (
          <>
            <div className="sv-chip-bar" role="radiogroup" aria-label="Görev sağlayıcıları">
              {providers.map((provider) => (
                <Chip
                  key={provider.id}
                  selected={selectedProvider === provider.id}
                  onClick={() => {
                    setSelectedProvider(provider.id);
                    setQuery('');
                  }}
                >
                  {provider.label}
                </Chip>
              ))}
            </div>

            <div className="sv-search">
              <SearchIcon size={17} />
              <input
                type="search"
                value={query}
                placeholder="Görev veya numara ara…"
                aria-label="Görev ara"
                onChange={(event) => setQuery(event.target.value)}
              />
              {query ? (
                <IconButton label="Aramayı temizle" onClick={() => setQuery('')}>
                  <XIcon size={16} />
                </IconButton>
              ) : null}
            </div>

            {loadingIssues ? <Loading label="Görevler alınıyor…" /> : null}

            {!loadingIssues && !error && issues.length === 0 ? (
              <EmptyState icon={<ListChecksIcon size={28} />} title="Görev bulunamadı">
                {query.trim()
                  ? 'Arama kriterine uyan açık kayıt yok.'
                  : 'Bu sağlayıcıda listelenecek görev bulunamadı.'}
              </EmptyState>
            ) : null}

            {issues.length > 0 ? (
              <div className="sv-list">
                {issues.map((issue) => {
                  const busy = pickingId === issue.identifier;
                  return (
                    <button
                      key={`${issue.provider}:${issue.identifier}`}
                      type="button"
                      className="sv-row is-pressable"
                      disabled={pickingId !== null}
                      onClick={() => void handlePick(issue)}
                    >
                      <span className="sv-row-main">
                        <span className="sv-row-title">{issue.title}</span>
                        <span className="sv-row-sub">
                          <span className="mono">{issue.displayKey}</span>
                          {issue.status ? <span>· {issue.status}</span> : null}
                          {issue.project ? <span>· {issue.project}</span> : null}
                        </span>
                      </span>
                      <span className="sv-row-trailing">
                        {busy ? <span className="spinner xs" aria-hidden="true" /> : 'Bağla'}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </Sheet>
  );
}
