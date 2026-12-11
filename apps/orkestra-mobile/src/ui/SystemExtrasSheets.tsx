import { useCallback, useEffect, useMemo, useState } from 'react';
import { triggerHaptic } from '@/core/native-bridge';
import {
  MAC_UPDATE_REQUIRED_NOTE,
  describeCallError,
  isUnsupportedProcedureError,
  unwrapResult,
  type RemoteApi,
} from '@/core/wire-client';
import { ErrorNote, Loading, formatTokens, providerDisplayName, shortTime } from './components';
import {
  AlertCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CopyIcon,
  ExternalLinkIcon,
  GaugeIcon,
  GlobeIcon,
  RefreshIcon,
  ServerIcon,
  ShareIcon,
  ShieldAlertIcon,
  SquareStopIcon,
  TrashIcon,
  WrenchIcon,
} from './icons';
import { Button, Chip, EmptyState, IconButton, Section, Sheet, StatusDot } from './kit';

const callRemote = (api: RemoteApi, path: string, input?: unknown) =>
  (api.call as (p: string, i: unknown) => Promise<unknown>)(path, input);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const digits = idx === 0 || value >= 10 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[idx]}`;
}

function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '$0.00';
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(2)}`;
}

function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

// ============================================================================
// 1. PreviewServersSheet — Çalışan Geliştirme / Önizleme Sunucuları
// ============================================================================

type PreviewServerView = {
  id: string;
  kind: 'direct' | 'forwarded';
  protocol: string;
  host: string;
  port: number | null;
  urlPath: string;
  statusKind: string;
  statusMessage: string | null;
};

function parsePreviewServers(raw: unknown): PreviewServerView[] {
  if (!Array.isArray(raw)) return [];
  const out: PreviewServerView[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item['id'] !== 'string') continue;
    const kind = item['kind'] === 'forwarded' ? 'forwarded' : 'direct';
    const protocol = typeof item['protocol'] === 'string' ? item['protocol'] : 'http:';
    const host =
      kind === 'direct' && typeof item['host'] === 'string' ? item['host'] : '127.0.0.1';
    const port =
      kind === 'direct' && typeof item['port'] === 'number'
        ? item['port']
        : typeof item['localPort'] === 'number'
          ? item['localPort']
          : typeof item['remotePort'] === 'number'
            ? item['remotePort']
            : null;
    const urlPath = typeof item['urlPath'] === 'string' ? item['urlPath'] : '';
    const status = isRecord(item['status']) ? item['status'] : {};
    const statusKind = typeof status['kind'] === 'string' ? status['kind'] : 'ready';
    const statusMessage =
      typeof status['message'] === 'string' && status['message'].trim()
        ? status['message'].trim()
        : null;
    out.push({
      id: item['id'],
      kind,
      protocol,
      host,
      port,
      urlPath,
      statusKind,
      statusMessage,
    });
  }
  return out;
}

function resolveReachablePreviewUrl(
  server: PreviewServerView,
  hostAddresses?: readonly string[]
): string | null {
  if (server.port === null) return null;
  const preferredHost = hostAddresses?.find((addr) => Boolean(addr && addr.trim()))?.trim();
  const isLoopback =
    server.host === 'localhost' || server.host === '127.0.0.1' || server.host === '::1';
  const targetHost =
    isLoopback && preferredHost
      ? preferredHost.includes(':') && !preferredHost.startsWith('[')
        ? `[${preferredHost}]`
        : preferredHost
      : server.host === '::1'
        ? '[::1]'
        : server.host;
  return `${server.protocol}//${targetHost}:${server.port}${server.urlPath}`;
}

function previewStatusLabel(kind: string): { text: string; dot: 'ok' | 'working' | 'warn' | 'danger' } {
  switch (kind) {
    case 'ready':
      return { text: 'Hazır', dot: 'ok' };
    case 'starting':
    case 'reconnecting':
      return { text: 'Başlatılıyor', dot: 'working' };
    case 'not-listening':
      return { text: 'Port bekleniyor', dot: 'warn' };
    case 'failed':
      return { text: 'Hata', dot: 'danger' };
    default:
      return { text: kind, dot: 'ok' };
  }
}

export function PreviewServersSheet(props: {
  open: boolean;
  onClose: () => void;
  api: RemoteApi;
  projectId: string;
  workspaceId: string;
  hostAddresses?: readonly string[];
}) {
  const [servers, setServers] = useState<PreviewServerView[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadServers = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const raw = unwrapResult(
        await callRemote(props.api, 'previewServers.listForWorkspace', {
          projectId: props.projectId,
          workspaceId: props.workspaceId,
        })
      );
      setServers(parsePreviewServers(raw));
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setLoading(false);
    }
  }, [props.api, props.projectId, props.workspaceId]);

  useEffect(() => {
    if (!props.open) return;
    void loadServers();
  }, [props.open, loadServers]);

  async function mutateServer(id: string, action: 'restart' | 'stop'): Promise<void> {
    if (busyId) return;
    triggerHaptic(action === 'stop' ? 'warning' : 'light');
    setBusyId(id);
    setError(null);
    try {
      unwrapResult(await callRemote(props.api, `previewServers.${action}`, { id }));
      await loadServers();
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setBusyId(null);
    }
  }

  async function copyUrl(id: string, url: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(url);
      triggerHaptic('light');
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1600);
    } catch {
      // yoksay
    }
  }

  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      title="Önizleme Sunucuları"
      subtitle="Bu çalışma alanındaki canlı yerel/tünel sunucularını telefonda aç"
      headerAction={
        <IconButton label="Yenile" onClick={() => void loadServers()}>
          <RefreshIcon size={18} />
        </IconButton>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingBottom: 10 }}>
        <ErrorNote message={error} />
        {loading && servers.length === 0 ? <Loading label="Sunucular taranıyor…" /> : null}

        {!loading && !error && servers.length === 0 ? (
          <EmptyState icon={<GlobeIcon size={28} />} title="Çalışan önizleme sunucusu yok">
            Ajan bir geliştirme sunucusu başlattığında burada otomatik görünür.
          </EmptyState>
        ) : null}

        {servers.map((server) => {
          const url = resolveReachablePreviewUrl(server, props.hostAddresses);
          const badge = previewStatusLabel(server.statusKind);
          const busy = busyId === server.id;
          return (
            <article
              key={server.id}
              style={{
                padding: '12px 14px',
                borderRadius: 'var(--sv-r-lg)',
                border: '1px solid var(--sv-line)',
                background: 'var(--sv-surface-2)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <StatusDot status={badge.dot} />
                <strong style={{ fontSize: '14.5px', color: 'var(--sv-text)', flex: 1 }}>
                  Port {server.port ?? '—'}
                </strong>
                <span style={{ fontSize: '12px', color: 'var(--sv-muted)', fontWeight: 600 }}>
                  {badge.text}
                </span>
              </div>

              {url ? (
                <div
                  className="mono"
                  style={{
                    fontSize: '12.5px',
                    color: 'var(--sv-live)',
                    wordBreak: 'break-all',
                  }}
                >
                  {url}
                </div>
              ) : null}

              {server.statusMessage ? (
                <p style={{ margin: 0, fontSize: '12.5px', color: 'var(--sv-danger)' }}>
                  {server.statusMessage}
                </p>
              ) : null}

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {url ? (
                  <a
                    href={url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="sv-btn is-primary is-sm"
                    style={{ textDecoration: 'none' }}
                  >
                    <ExternalLinkIcon size={14} />
                    <span>Tarayıcıda Aç</span>
                  </a>
                ) : null}
                {url ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    leading={copiedId === server.id ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                    onClick={() => void copyUrl(server.id, url)}
                  >
                    {copiedId === server.id ? 'Kopyalandı' : 'Kopyala'}
                  </Button>
                ) : null}
                <Button
                  variant="secondary"
                  size="sm"
                  busy={busy}
                  leading={<RefreshIcon size={14} />}
                  onClick={() => void mutateServer(server.id, 'restart')}
                >
                  Yeniden Başlat
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  busy={busy}
                  leading={<SquareStopIcon size={14} />}
                  onClick={() => void mutateServer(server.id, 'stop')}
                >
                  Durdur
                </Button>
              </div>
            </article>
          );
        })}
      </div>
    </Sheet>
  );
}

// ============================================================================
// 2. ArtifactSharesSheet — Yerel Ağ Paylaşımları
// ============================================================================

export type QuickShareArtifact = {
  name: string;
  content: string;
  entry?: string;
  filename?: string;
};

type ArtifactShareView = {
  id: string;
  name: string;
  createdAt: number;
  sizeBytes: number;
  urls: string[];
};

function parseArtifactShares(raw: unknown): ArtifactShareView[] {
  if (!Array.isArray(raw)) return [];
  const out: ArtifactShareView[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item['id'] !== 'string') continue;
    out.push({
      id: item['id'],
      name: typeof item['name'] === 'string' && item['name'].trim() ? item['name'] : 'Paylaşım',
      createdAt: typeof item['createdAt'] === 'number' ? item['createdAt'] : 0,
      sizeBytes: typeof item['sizeBytes'] === 'number' ? item['sizeBytes'] : 0,
      urls: Array.isArray(item['urls'])
        ? item['urls'].filter((u): u is string => typeof u === 'string' && u.trim() !== '')
        : [],
    });
  }
  return out;
}

export function ArtifactSharesSheet(props: {
  open: boolean;
  onClose: () => void;
  api: RemoteApi;
  quickArtifact?: QuickShareArtifact | null;
}) {
  const [shares, setShares] = useState<ArtifactShareView[]>([]);
  const [loading, setLoading] = useState(false);
  const [sharingQuick, setSharingQuick] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadShares = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const raw = unwrapResult(await callRemote(props.api, 'artifactShares.list', undefined));
      setShares(parseArtifactShares(raw));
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
    setConfirmRevokeId(null);
    void loadShares();
  }, [props.open, loadShares]);

  async function handleQuickShare(): Promise<void> {
    const artifact = props.quickArtifact;
    if (!artifact || sharingQuick) return;
    triggerHaptic('medium');
    setSharingQuick(true);
    setError(null);
    try {
      const entry =
        artifact.entry?.trim() ||
        artifact.filename?.trim() ||
        (/^\s*<(!doctype|html|svg)/i.test(artifact.content) ? 'index.html' : 'not.md');
      const base64 = encodeUtf8Base64(artifact.content);
      unwrapResult(
        await callRemote(props.api, 'artifactShares.create', {
          name: artifact.name.trim() || entry,
          entry,
          files: [{ path: entry, base64 }],
        })
      );
      await loadShares();
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setSharingQuick(false);
    }
  }

  async function handleRevoke(id: string): Promise<void> {
    if (revokingId) return;
    triggerHaptic('warning');
    setRevokingId(id);
    setError(null);
    try {
      unwrapResult(await callRemote(props.api, 'artifactShares.revoke', { id }));
      setConfirmRevokeId(null);
      await loadShares();
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setRevokingId(null);
    }
  }

  async function copyUrl(id: string, url: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(url);
      triggerHaptic('light');
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1600);
    } catch {
      // yoksay
    }
  }

  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      title="Ağ Paylaşımları"
      subtitle="Yerel ağdaki cihazlarla anlık HTML veya belge paylaş"
      headerAction={
        <IconButton label="Yenile" onClick={() => void loadShares()}>
          <RefreshIcon size={18} />
        </IconButton>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingBottom: 10 }}>
        <ErrorNote message={error} />

        {props.quickArtifact ? (
          <div
            style={{
              padding: '12px 14px',
              borderRadius: 'var(--sv-r-lg)',
              border: '1px solid var(--sv-line-strong)',
              background: 'var(--sv-surface-2)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ fontSize: '14px', fontWeight: 650, color: 'var(--sv-text)' }}>
              {props.quickArtifact.name}
            </div>
            <Button
              variant="primary"
              size="md"
              block
              busy={sharingQuick}
              leading={<ShareIcon size={16} />}
              onClick={() => void handleQuickShare()}
            >
              Ağda Paylaş
            </Button>
          </div>
        ) : null}

        {loading && shares.length === 0 ? <Loading label="Paylaşımlar yükleniyor…" /> : null}

        {!loading && !error && shares.length === 0 ? (
          <EmptyState icon={<ShareIcon size={28} />} title="Aktif ağ paylaşımı yok">
            Paylaştığın çıktılar ve yerel bağlantılar burada listelenir.
          </EmptyState>
        ) : null}

        {shares.map((share) => {
          const primaryUrl = share.urls[0] ?? '';
          const confirming = confirmRevokeId === share.id;
          return (
            <article
              key={share.id}
              style={{
                padding: '12px 14px',
                borderRadius: 'var(--sv-r-lg)',
                border: '1px solid var(--sv-line)',
                background: 'var(--sv-surface-2)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <strong style={{ fontSize: '14.5px', color: 'var(--sv-text)' }}>{share.name}</strong>
                <span style={{ fontSize: '12px', color: 'var(--sv-muted)' }}>
                  {formatBytes(share.sizeBytes)}
                </span>
              </div>
              {primaryUrl ? (
                <div className="mono" style={{ fontSize: '12px', color: 'var(--sv-live)', wordBreak: 'break-all' }}>
                  {primaryUrl}
                </div>
              ) : null}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {primaryUrl ? (
                  <>
                    <Button
                      variant="secondary"
                      size="sm"
                      leading={copiedId === share.id ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                      onClick={() => void copyUrl(share.id, primaryUrl)}
                    >
                      {copiedId === share.id ? 'Kopyalandı' : 'URL Kopyala'}
                    </Button>
                    <a
                      href={primaryUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="sv-btn is-secondary is-sm"
                      style={{ textDecoration: 'none' }}
                    >
                      <ExternalLinkIcon size={14} />
                      <span>Aç</span>
                    </a>
                  </>
                ) : null}
                {confirming ? (
                  <>
                    <Button
                      variant="danger"
                      size="sm"
                      busy={revokingId === share.id}
                      onClick={() => void handleRevoke(share.id)}
                    >
                      Evet, İptal Et
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={revokingId === share.id}
                      onClick={() => setConfirmRevokeId(null)}
                    >
                      Vazgeç
                    </Button>
                  </>
                ) : (
                  <Button
                    variant="danger"
                    size="sm"
                    onClick={() => {
                      triggerHaptic('light');
                      setConfirmRevokeId(share.id);
                    }}
                  >
                    İptal Et
                  </Button>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </Sheet>
  );
}

// ============================================================================
// 3. StorageCleanupSheet — Depolama ve Disk Temizliği
// ============================================================================

type StorageCategoryView = {
  category: string;
  label: string;
  bytes: number | null;
  neverRemoved: boolean;
};

type CleanupReportView = {
  dryRun: boolean;
  bytes: number;
  worktrees: number;
  fileCount: number;
};

const STORAGE_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  worktrees: 'Çalışma Alanları (Worktrees)',
  checkoutCache: 'Depo Önbelleği',
  logs: 'Uygulama Günlükleri',
  caches: 'Genel Önbellekler',
  attachments: 'Sohbet Ekleri',
};

function parseStorageUsage(raw: unknown): StorageCategoryView[] {
  if (!isRecord(raw) || !Array.isArray(raw['categories'])) return [];
  const out: StorageCategoryView[] = [];
  for (const item of raw['categories']) {
    if (!isRecord(item) || typeof item['category'] !== 'string') continue;
    const key = item['category'];
    out.push({
      category: key,
      label: STORAGE_CATEGORY_LABELS[key] ?? key,
      bytes: typeof item['bytes'] === 'number' ? item['bytes'] : null,
      neverRemoved: item['neverRemoved'] === true,
    });
  }
  return out;
}

function parseCleanupReport(raw: unknown): CleanupReportView | null {
  if (!isRecord(raw)) return null;
  const entries = Array.isArray(raw['entries']) ? raw['entries'] : [];
  let fileCount = 0;
  for (const entry of entries) {
    if (isRecord(entry) && entry['kind'] === 'files' && typeof entry['files'] === 'number') {
      fileCount += entry['files'];
    }
  }
  return {
    dryRun: raw['dryRun'] === true,
    bytes: typeof raw['bytes'] === 'number' ? raw['bytes'] : 0,
    worktrees: typeof raw['worktrees'] === 'number' ? raw['worktrees'] : 0,
    fileCount,
  };
}

export function StorageCleanupSheet(props: {
  open: boolean;
  onClose: () => void;
  api: RemoteApi;
}) {
  const [categories, setCategories] = useState<StorageCategoryView[]>([]);
  const [loading, setLoading] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [running, setRunning] = useState(false);
  const [confirmClean, setConfirmClean] = useState(false);
  const [report, setReport] = useState<CleanupReportView | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadUsage = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const raw = unwrapResult(await callRemote(props.api, 'storageCleanup.getUsage', undefined));
      setCategories(parseStorageUsage(raw));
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
    setConfirmClean(false);
    setReport(null);
    void loadUsage();
  }, [props.open, loadUsage]);

  const totalBytes = useMemo(
    () => categories.reduce((sum, item) => sum + (item.bytes ?? 0), 0),
    [categories]
  );

  async function handlePreview(): Promise<void> {
    if (previewing || running) return;
    triggerHaptic('light');
    setPreviewing(true);
    setError(null);
    try {
      const raw = unwrapResult(await callRemote(props.api, 'storageCleanup.preview', undefined));
      setReport(parseCleanupReport(raw));
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setPreviewing(false);
    }
  }

  async function handleRunNow(): Promise<void> {
    if (running) return;
    triggerHaptic('warning');
    setRunning(true);
    setError(null);
    try {
      const raw = unwrapResult(await callRemote(props.api, 'storageCleanup.runNow', undefined));
      setReport(parseCleanupReport(raw));
      setConfirmClean(false);
      await loadUsage();
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setRunning(false);
    }
  }

  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      title="Depolama Temizliği"
      subtitle={`Masaüstü toplam kullanımı: ${formatBytes(totalBytes)}`}
      headerAction={
        <IconButton label="Yenile" onClick={() => void loadUsage()}>
          <RefreshIcon size={18} />
        </IconButton>
      }
      footer={
        confirmClean ? (
          <>
            <Button
              variant="danger"
              size="md"
              block
              busy={running}
              leading={<TrashIcon size={16} />}
              onClick={() => void handleRunNow()}
            >
              Evet, Şimdi Temizle
            </Button>
            <Button
              variant="secondary"
              size="md"
              disabled={running}
              onClick={() => setConfirmClean(false)}
            >
              Vazgeç
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="secondary"
              size="md"
              block
              busy={previewing}
              disabled={loading || running}
              onClick={() => void handlePreview()}
            >
              Önizle
            </Button>
            <Button
              variant="primary"
              size="md"
              block
              disabled={loading || previewing || running}
              leading={<TrashIcon size={16} />}
              onClick={() => {
                triggerHaptic('light');
                setConfirmClean(true);
              }}
            >
              Temizle
            </Button>
          </>
        )
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingBottom: 8 }}>
        <ErrorNote message={error} />
        {loading && categories.length === 0 ? <Loading label="Disk kullanımı ölçülüyor…" /> : null}

        {report ? (
          <div
            role="status"
            style={{
              padding: '12px 14px',
              borderRadius: 'var(--sv-r-md)',
              border: `1px solid ${report.dryRun ? 'var(--sv-live-line)' : 'var(--sv-ok-line)'}`,
              background: report.dryRun ? 'var(--sv-live-soft)' : 'var(--sv-ok-soft)',
              color: 'var(--sv-text)',
              fontSize: '13.5px',
              lineHeight: 1.45,
            }}
          >
            <strong>{report.dryRun ? 'Temizlik Önizlemesi:' : 'Temizlik Tamamlandı:'}</strong>{' '}
            {formatBytes(report.bytes)} · {report.worktrees} çalışma alanı · {report.fileCount} dosya
          </div>
        ) : null}

        {categories.length > 0 ? (
          <div className="sv-list">
            {categories.map((cat) => (
              <div key={cat.category} className="sv-row">
                <span className="sv-row-main">
                  <span className="sv-row-title">{cat.label}</span>
                  <span className="sv-row-sub">
                    {cat.neverRemoved ? 'Korunur · temizlikte silinmez' : 'Kurallara göre temizlenir'}
                  </span>
                </span>
                <span className="sv-row-trailing mono" style={{ color: 'var(--sv-text)', fontWeight: 650 }}>
                  {formatBytes(cat.bytes)}
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </Sheet>
  );
}

// ============================================================================
// 4. LogHealthSheet — Günlük Sağlığı ve Sistem Tanısı (Doktor)
// ============================================================================

type LogGroupView = {
  key: string;
  level: 'warn' | 'error' | 'fatal';
  template: string;
  errorSignature: string | null;
  count: number;
  sessionCount: number;
  lastSeen: number;
};

type DoctorCheckView = {
  id: string;
  category: string;
  title: string;
  status: 'ok' | 'warn' | 'error';
  summary: string;
  suggestion: string | null;
};

type DoctorReportView = {
  scannedAt: number;
  ok: number;
  warn: number;
  error: number;
  estimatedMcpTokens: number;
  estimatedRulesTokens: number;
  checks: DoctorCheckView[];
};

function parseLogGroups(raw: unknown): LogGroupView[] {
  if (!isRecord(raw) || !Array.isArray(raw['groups'])) return [];
  const out: LogGroupView[] = [];
  for (const item of raw['groups']) {
    if (!isRecord(item) || typeof item['key'] !== 'string') continue;
    const lv = item['level'];
    const level: 'warn' | 'error' | 'fatal' =
      lv === 'fatal' || lv === 'error' ? lv : 'warn';
    out.push({
      key: item['key'],
      level,
      template: typeof item['template'] === 'string' ? item['template'] : 'Günlük kaydı',
      errorSignature:
        typeof item['errorSignature'] === 'string' && item['errorSignature'].trim()
          ? item['errorSignature'].trim()
          : null,
      count: typeof item['count'] === 'number' ? item['count'] : 1,
      sessionCount: typeof item['sessionCount'] === 'number' ? item['sessionCount'] : 0,
      lastSeen: typeof item['lastSeen'] === 'number' ? item['lastSeen'] : 0,
    });
  }
  return out;
}

function parseDoctorReport(raw: unknown): DoctorReportView | null {
  if (!isRecord(raw)) return null;
  const summary = isRecord(raw['summary']) ? raw['summary'] : {};
  const checks: DoctorCheckView[] = [];
  if (Array.isArray(raw['checks'])) {
    for (const item of raw['checks']) {
      if (!isRecord(item) || typeof item['id'] !== 'string') continue;
      const st = item['status'];
      const status: 'ok' | 'warn' | 'error' =
        st === 'error' || st === 'warn' ? st : 'ok';
      checks.push({
        id: item['id'],
        category: typeof item['category'] === 'string' ? item['category'] : 'system',
        title: typeof item['title'] === 'string' ? item['title'] : item['id'],
        status,
        summary: typeof item['summary'] === 'string' ? item['summary'] : '',
        suggestion:
          typeof item['suggestion'] === 'string' && item['suggestion'].trim()
            ? item['suggestion'].trim()
            : null,
      });
    }
  }
  return {
    scannedAt: typeof raw['scannedAt'] === 'number' ? raw['scannedAt'] : Date.now(),
    ok: typeof summary['ok'] === 'number' ? summary['ok'] : 0,
    warn: typeof summary['warn'] === 'number' ? summary['warn'] : 0,
    error: typeof summary['error'] === 'number' ? summary['error'] : 0,
    estimatedMcpTokens:
      typeof raw['estimatedMcpTokens'] === 'number' ? raw['estimatedMcpTokens'] : 0,
    estimatedRulesTokens:
      typeof raw['estimatedRulesTokens'] === 'number' ? raw['estimatedRulesTokens'] : 0,
    checks,
  };
}

export function LogHealthSheet(props: {
  open: boolean;
  onClose: () => void;
  api: RemoteApi;
}) {
  const [groups, setGroups] = useState<LogGroupView[]>([]);
  const [liveReady, setLiveReady] = useState(false);
  const [doctor, setDoctor] = useState<DoctorReportView | null>(null);
  const [runningDoctor, setRunningDoctor] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!props.open) return;
    setError(null);
    setLiveReady(false);
    const sub = props.api.live<unknown>('logHealth.report.report', (value) => {
      setGroups(parseLogGroups(value));
      setLiveReady(true);
    });
    void sub.ready.catch(() => {
      // Canlı konu eski masaüstünde kapalıysa yalnız Sistem Tanısı ile devam edilir.
      setLiveReady(true);
    });
    return () => sub.dispose();
  }, [props.open, props.api]);

  async function runDoctor(): Promise<void> {
    if (runningDoctor) return;
    triggerHaptic('medium');
    setRunningDoctor(true);
    setError(null);
    try {
      const raw = unwrapResult(await callRemote(props.api, 'logHealth.runDoctor', undefined));
      setDoctor(parseDoctorReport(raw));
    } catch (cause) {
      setError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setRunningDoctor(false);
    }
  }

  const errorCount = groups.filter((g) => g.level === 'error' || g.level === 'fatal').length;
  const warnCount = groups.filter((g) => g.level === 'warn').length;

  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      size="full"
      title="Sistem Sağlığı & Günlükler"
      subtitle="Son hata/uyarı özetleri ve tek tık sistem tanı raporu"
      headerAction={
        <Button
          variant="primary"
          size="sm"
          busy={runningDoctor}
          leading={<WrenchIcon size={14} />}
          onClick={() => void runDoctor()}
        >
          Tanı Çalıştır
        </Button>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingBottom: 12 }}>
        <ErrorNote message={error} />

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <span
            style={{
              padding: '5px 11px',
              borderRadius: 'var(--sv-r-full)',
              background: errorCount > 0 ? 'var(--sv-danger-soft)' : 'var(--sv-ok-soft)',
              color: errorCount > 0 ? 'var(--sv-danger)' : 'var(--sv-ok)',
              fontSize: '12.5px',
              fontWeight: 700,
            }}
          >
            {errorCount} Hata
          </span>
          <span
            style={{
              padding: '5px 11px',
              borderRadius: 'var(--sv-r-full)',
              background: warnCount > 0 ? 'var(--sv-warn-soft)' : 'var(--sv-surface-2)',
              color: warnCount > 0 ? 'var(--sv-warn)' : 'var(--sv-muted)',
              fontSize: '12.5px',
              fontWeight: 700,
            }}
          >
            {warnCount} Uyarı
          </span>
        </div>

        {doctor ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <span className="sv-label">
              Sistem Tanı Raporu · {doctor.ok} Tamam · {doctor.warn} Uyarı · {doctor.error} Hata
            </span>
            <div className="sv-list">
              {doctor.checks.map((check) => (
                <div key={check.id} className="sv-row">
                  <span className="sv-row-leading">
                    <StatusDot
                      status={
                        check.status === 'error'
                          ? 'danger'
                          : check.status === 'warn'
                            ? 'warn'
                            : 'ok'
                      }
                    />
                  </span>
                  <span className="sv-row-main">
                    <span className="sv-row-title">{check.title}</span>
                    <span className="sv-row-sub" style={{ whiteSpace: 'normal' }}>
                      {check.summary}
                      {check.suggestion ? ` — ${check.suggestion}` : ''}
                    </span>
                  </span>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <span className="sv-label">Son Günlük Grupları</span>
          {!liveReady ? <Loading label="Günlük özeti alınıyor…" /> : null}
          {liveReady && groups.length === 0 ? (
            <EmptyState icon={<ShieldAlertIcon size={28} />} title="Sorunlu günlük kaydı yok">
              Son pencerede tekrarlayan hata veya uyarı görülmedi. Yukarıdan tam sistem tanısı
              çalıştırabilirsin.
            </EmptyState>
          ) : null}
          {groups.slice(0, 20).map((group) => {
            const isErr = group.level === 'error' || group.level === 'fatal';
            return (
              <article
                key={group.key}
                style={{
                  padding: '11px 13px',
                  borderRadius: 'var(--sv-r-md)',
                  border: `1px solid ${isErr ? 'var(--sv-danger-line)' : 'var(--sv-warn-line)'}`,
                  background: isErr ? 'var(--sv-danger-soft)' : 'var(--sv-warn-soft)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      fontSize: '12px',
                      fontWeight: 700,
                      color: isErr ? 'var(--sv-danger)' : 'var(--sv-warn)',
                    }}
                  >
                    <AlertCircleIcon size={14} />
                    {group.level.toUpperCase()} · {group.count}×
                  </span>
                  {group.lastSeen > 0 ? (
                    <span style={{ fontSize: '11.5px', color: 'var(--sv-muted)' }}>
                      {shortTime(new Date(group.lastSeen).toISOString())}
                    </span>
                  ) : null}
                </div>
                <div
                  style={{
                    fontSize: '13px',
                    color: 'var(--sv-text)',
                    lineHeight: 1.4,
                    overflowWrap: 'anywhere',
                  }}
                >
                  {group.errorSignature || group.template}
                </div>
              </article>
            );
          })}
        </div>
      </div>
    </Sheet>
  );
}

// ============================================================================
// 5. RemoteMachinesSection — Uzak SSH / Huawei Sunucu Kaynakları
// ============================================================================

type RemoteMachineView = {
  id: string;
  name: string;
  host: string;
  username: string | null;
};

type MachineMetricsView = {
  cpuPercent: number | null;
  memPercent: number | null;
  memUsedBytes: number | null;
  memTotalBytes: number | null;
  diskPercent: number | null;
};

function parseMachines(raw: unknown): RemoteMachineView[] {
  if (!Array.isArray(raw)) return [];
  const out: RemoteMachineView[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item['id'] !== 'string') continue;
    out.push({
      id: item['id'],
      name:
        (typeof item['name'] === 'string' && item['name'].trim()) ||
        (typeof item['host'] === 'string' && item['host'].trim()) ||
        item['id'],
      host: typeof item['host'] === 'string' ? item['host'] : '',
      username: typeof item['username'] === 'string' ? item['username'] : null,
    });
  }
  return out;
}

function parseMachineMetrics(raw: unknown): MachineMetricsView | null {
  if (!isRecord(raw)) return null;
  const cpu = isRecord(raw['cpu']) ? raw['cpu'] : null;
  const mem = isRecord(raw['memory']) ? raw['memory'] : null;
  const disk = isRecord(raw['disk']) ? raw['disk'] : null;
  return {
    cpuPercent: cpu && typeof cpu['usedPercent'] === 'number' ? Math.round(cpu['usedPercent']) : null,
    memPercent: mem && typeof mem['usedPercent'] === 'number' ? Math.round(mem['usedPercent']) : null,
    memUsedBytes: mem && typeof mem['usedBytes'] === 'number' ? mem['usedBytes'] : null,
    memTotalBytes: mem && typeof mem['totalBytes'] === 'number' ? mem['totalBytes'] : null,
    diskPercent: disk && typeof disk['usedPercent'] === 'number' ? Math.round(disk['usedPercent']) : null,
  };
}

export function RemoteMachinesSection(props: { api: RemoteApi; connected: boolean }) {
  const [machines, setMachines] = useState<RemoteMachineView[]>([]);
  const [metricsById, setMetricsById] = useState<Record<string, MachineMetricsView | null>>({});
  const [expanded, setExpanded] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const loadMachines = useCallback(async () => {
    if (!props.connected) return;
    setRefreshing(true);
    try {
      const raw = unwrapResult(await callRemote(props.api, 'machines.getMachines', undefined));
      const list = parseMachines(raw);
      setMachines(list);
      if (list.length === 0) return;

      const entries = await Promise.all(
        list.map(async (machine) => {
          try {
            const metricRaw = unwrapResult(
              await callRemote(props.api, 'machines.getMachineMetrics', {
                machineId: machine.id,
              })
            );
            return [machine.id, parseMachineMetrics(metricRaw)] as const;
          } catch {
            return [machine.id, null] as const;
          }
        })
      );
      setMetricsById(Object.fromEntries(entries));
    } catch {
      // Uzak makineler yoksa veya eski masaüstünde kapalıysa hiç yer kaplama.
      setMachines([]);
    } finally {
      setRefreshing(false);
    }
  }, [props.api, props.connected]);

  useEffect(() => {
    void loadMachines();
  }, [loadMachines]);

  if (machines.length === 0) return null;

  return (
    <Section
      title="Uzak Makineler"
      count={machines.length}
      action={
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
          <IconButton
            label="Makine metriklerini yenile"
            onClick={() => void loadMachines()}
            style={{ width: 34, height: 34 }}
          >
            <RefreshIcon size={15} />
          </IconButton>
          <IconButton
            label={expanded ? 'Daralt' : 'Genişlet'}
            onClick={() => setExpanded((prev) => !prev)}
            style={{ width: 34, height: 34 }}
          >
            {expanded ? <ChevronUpIcon size={16} /> : <ChevronDownIcon size={16} />}
          </IconButton>
        </div>
      }
    >
      {expanded ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {machines.map((machine) => {
            const m = metricsById[machine.id];
            return (
              <div
                key={machine.id}
                style={{
                  padding: '12px 14px',
                  borderRadius: 'var(--sv-r-lg)',
                  border: '1px solid var(--sv-line)',
                  background: 'var(--sv-surface)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span
                    style={{
                      width: 34,
                      height: 34,
                      borderRadius: 10,
                      background: 'var(--sv-info-soft)',
                      color: 'var(--sv-info)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                    }}
                  >
                    <ServerIcon size={17} />
                  </span>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        fontSize: '14.5px',
                        fontWeight: 650,
                        color: 'var(--sv-text)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {machine.name}
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--sv-muted)' }}>
                      {machine.username ? `${machine.username}@${machine.host}` : machine.host}
                    </div>
                  </div>
                  {refreshing ? <span className="spinner xs" aria-hidden="true" /> : null}
                </div>

                {m ? (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8 }}>
                    <div
                      style={{
                        padding: '8px 10px',
                        borderRadius: 'var(--sv-r-sm)',
                        background: 'var(--sv-surface-2)',
                      }}
                    >
                      <div style={{ fontSize: '11px', color: 'var(--sv-muted)' }}>CPU</div>
                      <div className="mono" style={{ fontSize: '14px', fontWeight: 700, color: 'var(--sv-text)' }}>
                        {m.cpuPercent !== null ? `%${m.cpuPercent}` : '—'}
                      </div>
                    </div>
                    <div
                      style={{
                        padding: '8px 10px',
                        borderRadius: 'var(--sv-r-sm)',
                        background: 'var(--sv-surface-2)',
                      }}
                    >
                      <div style={{ fontSize: '11px', color: 'var(--sv-muted)' }}>RAM</div>
                      <div className="mono" style={{ fontSize: '14px', fontWeight: 700, color: 'var(--sv-text)' }}>
                        {m.memPercent !== null ? `%${m.memPercent}` : '—'}
                      </div>
                      {m.memUsedBytes !== null && m.memTotalBytes !== null ? (
                        <div style={{ fontSize: '10.5px', color: 'var(--sv-faint)' }}>
                          {formatBytes(m.memUsedBytes)} / {formatBytes(m.memTotalBytes)}
                        </div>
                      ) : null}
                    </div>
                    <div
                      style={{
                        padding: '8px 10px',
                        borderRadius: 'var(--sv-r-sm)',
                        background: 'var(--sv-surface-2)',
                      }}
                    >
                      <div style={{ fontSize: '11px', color: 'var(--sv-muted)' }}>Disk</div>
                      <div className="mono" style={{ fontSize: '14px', fontWeight: 700, color: 'var(--sv-text)' }}>
                        {m.diskPercent !== null ? `%${m.diskPercent}` : '—'}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div style={{ fontSize: '12.5px', color: 'var(--sv-muted)' }}>
                    Canlı kaynak ölçümü alınamadı.
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : null}
    </Section>
  );
}

// ============================================================================
// 6. CostLedgerSection — Kullanım ve Maliyet Defteri
// ============================================================================

type LedgerRowView = {
  providerId: string;
  turns: number;
  tokens: number;
  costUsd: number;
};

type LedgerSummaryView = {
  turns: number;
  tokens: number;
  costUsd: number;
  byProvider: LedgerRowView[];
};

const LEDGER_RANGES: readonly { days: number; label: string }[] = [
  { days: 7, label: '7 gün' },
  { days: 30, label: '30 gün' },
  { days: 90, label: '90 gün' },
];

function parseLedgerSummary(raw: unknown): LedgerSummaryView | null {
  if (!isRecord(raw)) return null;
  const totals = isRecord(raw['totals']) ? raw['totals'] : {};
  const byProviderRaw = Array.isArray(raw['byProvider']) ? raw['byProvider'] : [];
  const byProvider: LedgerRowView[] = [];
  for (const row of byProviderRaw) {
    if (!isRecord(row) || typeof row['providerId'] !== 'string') continue;
    byProvider.push({
      providerId: row['providerId'],
      turns: typeof row['turns'] === 'number' ? row['turns'] : 0,
      tokens: typeof row['tokens'] === 'number' ? row['tokens'] : 0,
      costUsd: typeof row['costUsd'] === 'number' ? row['costUsd'] : 0,
    });
  }
  return {
    turns: typeof totals['turns'] === 'number' ? totals['turns'] : 0,
    tokens: typeof totals['tokens'] === 'number' ? totals['tokens'] : 0,
    costUsd: typeof totals['costUsd'] === 'number' ? totals['costUsd'] : 0,
    byProvider,
  };
}

export function CostLedgerSection(props: {
  api: RemoteApi;
  connected: boolean;
  agentNames?: Record<string, string>;
}) {
  const [rangeDays, setRangeDays] = useState<number>(30);
  const [summary, setSummary] = useState<LedgerSummaryView | null>(null);
  const [loading, setLoading] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [expanded, setExpanded] = useState(true);

  const loadLedger = useCallback(
    async (days: number) => {
      if (!props.connected) return;
      setLoading(true);
      try {
        const raw = unwrapResult(
          await callRemote(props.api, 'usageLimits.getLedgerSummary', { rangeDays: days })
        );
        setSummary(parseLedgerSummary(raw));
        setUnsupported(false);
      } catch (cause) {
        if (isUnsupportedProcedureError(cause)) {
          setUnsupported(true);
        }
        setSummary(null);
      } finally {
        setLoading(false);
      }
    },
    [props.api, props.connected]
  );

  useEffect(() => {
    void loadLedger(rangeDays);
  }, [loadLedger, rangeDays]);

  if (unsupported) return null;

  return (
    <Section
      title="Maliyet & Kullanım Defteri"
      action={
        <IconButton
          label={expanded ? 'Daralt' : 'Genişlet'}
          onClick={() => setExpanded((prev) => !prev)}
          style={{ width: 34, height: 34 }}
        >
          {expanded ? <ChevronUpIcon size={16} /> : <ChevronDownIcon size={16} />}
        </IconButton>
      }
    >
      {expanded ? (
        <div
          style={{
            padding: '14px',
            borderRadius: 'var(--sv-r-lg)',
            border: '1px solid var(--sv-line)',
            background: 'var(--sv-surface)',
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {LEDGER_RANGES.map((opt) => (
                <Chip
                  key={opt.days}
                  selected={rangeDays === opt.days}
                  onClick={() => setRangeDays(opt.days)}
                >
                  {opt.label}
                </Chip>
              ))}
            </div>
            <IconButton
              label="Defteri yenile"
              onClick={() => void loadLedger(rangeDays)}
              style={{ width: 34, height: 34 }}
            >
              <RefreshIcon size={15} />
            </IconButton>
          </div>

          {loading && !summary ? (
            <Loading label="Kullanım defteri alınıyor…" />
          ) : summary ? (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8 }}>
                <div
                  style={{
                    padding: '10px',
                    borderRadius: 'var(--sv-r-md)',
                    background: 'var(--sv-surface-2)',
                  }}
                >
                  <div style={{ fontSize: '11.5px', color: 'var(--sv-muted)' }}>Toplam Tur</div>
                  <div className="mono" style={{ fontSize: '15px', fontWeight: 700, color: 'var(--sv-text)', marginTop: 2 }}>
                    {summary.turns.toLocaleString('tr-TR')}
                  </div>
                </div>
                <div
                  style={{
                    padding: '10px',
                    borderRadius: 'var(--sv-r-md)',
                    background: 'var(--sv-surface-2)',
                  }}
                >
                  <div style={{ fontSize: '11.5px', color: 'var(--sv-muted)' }}>Token</div>
                  <div className="mono" style={{ fontSize: '15px', fontWeight: 700, color: 'var(--sv-text)', marginTop: 2 }}>
                    {formatTokens(summary.tokens)}
                  </div>
                </div>
                <div
                  style={{
                    padding: '10px',
                    borderRadius: 'var(--sv-r-md)',
                    background: 'var(--sv-surface-2)',
                  }}
                >
                  <div style={{ fontSize: '11.5px', color: 'var(--sv-muted)' }}>Maliyet</div>
                  <div className="mono" style={{ fontSize: '15px', fontWeight: 700, color: 'var(--sv-text)', marginTop: 2 }}>
                    {formatUsd(summary.costUsd)}
                  </div>
                </div>
              </div>

              {summary.byProvider.length > 0 ? (
                <div className="sv-list">
                  {summary.byProvider.map((row) => (
                    <div key={row.providerId} className="sv-row" style={{ minHeight: 48, padding: '8px 12px' }}>
                      <span className="sv-row-main">
                        <span className="sv-row-title" style={{ fontSize: '14px' }}>
                          {providerDisplayName(row.providerId, props.agentNames)}
                        </span>
                        <span className="sv-row-sub">
                          {row.turns.toLocaleString('tr-TR')} tur · {formatTokens(row.tokens)} token
                        </span>
                      </span>
                      <span className="sv-row-trailing mono" style={{ color: 'var(--sv-text)', fontWeight: 650 }}>
                        {formatUsd(row.costUsd)}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '13px', color: 'var(--sv-muted)' }}>
                  <GaugeIcon size={15} />
                  <span>Seçilen aralıkta kayıtlı kullanım yok.</span>
                </div>
              )}
            </>
          ) : null}
        </div>
      ) : null}
    </Section>
  );
}
