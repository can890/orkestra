import { useEffect, useState, type ReactNode } from 'react';
import sovraIcon from '@/assets/sovra-icon.png';
import type { AppSession } from '@/core/app-session';
import { describeStatus, type ConnectionStatus } from '@/core/connection-state';
import type { TaskStatus } from '@/core/mappers';
import {
  AlertCircleIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  PanelLeftIcon,
  ShieldAlertIcon,
} from './icons';
import { Button, Sheet } from './kit';

export function SovraMark(props: { size?: number }) {
  const size = props.size ?? 24;
  return (
    <img
      src={sovraIcon}
      alt="Sovra"
      width={size}
      height={size}
      className="brand-mark"
      draggable={false}
    />
  );
}

export function WorkbenchHeader(props: {
  title: string;
  subtitle?: string;
  brandMark?: boolean;
  onMenu?: () => void;
  onBack?: () => void;
  trailing?: ReactNode;
  badgeCount?: number;
}) {
  return (
    <header className={`wb-header${props.brandMark ? ' is-brand' : ''}`}>
      <div className="wb-header-left">
        {props.onMenu ? (
          <button
            type="button"
            className="wb-icon-btn"
            onClick={props.onMenu}
            aria-label="Kenar çubuğunu aç"
          >
            <PanelLeftIcon size={19} />
            {props.badgeCount && props.badgeCount > 0 ? (
              <span className="wb-icon-badge" aria-hidden="true">
                {props.badgeCount > 9 ? '9+' : props.badgeCount}
              </span>
            ) : null}
          </button>
        ) : null}
        {props.onBack ? (
          <button type="button" className="wb-icon-btn" onClick={props.onBack} aria-label="Geri">
            <ChevronLeftIcon size={20} />
          </button>
        ) : null}
        {props.brandMark ? <SovraMark size={24} /> : null}
        <div className="wb-header-titles">
          <h1 className="wb-title">{props.title}</h1>
          {props.subtitle ? <p className="wb-subtitle">{props.subtitle}</p> : null}
        </div>
      </div>
      {props.trailing ? <div className="wb-header-right">{props.trailing}</div> : null}
    </header>
  );
}

/** Bağlantı durumu hapı: renkli nokta + kısa etiket. Tıklanabilirse 44 px dokunma alanı alır. */
export function ConnectionPill(props: {
  status: ConnectionStatus;
  hostName?: string;
  onClick?: () => void;
  showChevron?: boolean;
}) {
  const connected = props.status.kind === 'connected';
  const failed = props.status.kind === 'failed';
  const cleanHost = props.hostName?.replace(/\.local$/i, '');
  const label = connected ? cleanHost || 'Bağlı' : failed ? 'Bağlantı yok' : 'Bağlanıyor…';
  const cls = `sv-conn ${connected ? 'is-ok' : failed ? 'is-err' : 'is-warn'}${
    props.onClick ? ' is-clickable' : ''
  }`;
  const body = (
    <>
      <span className="sv-conn-dot" aria-hidden="true" />
      <span className="sv-conn-text">{label}</span>
      {props.onClick && props.showChevron ? (
        <ChevronDownIcon size={13} className="sv-conn-caret" />
      ) : null}
    </>
  );
  if (props.onClick) {
    return (
      <button
        type="button"
        className={cls}
        title={describeStatus(props.status)}
        onClick={props.onClick}
      >
        {body}
      </button>
    );
  }
  return (
    <span className={cls} title={describeStatus(props.status)}>
      {body}
    </span>
  );
}

/** Başka ekrandayken bekleyen izin onayı: ince, tamamı dokunulabilir uyarı şeridi. */
export function GlobalPermissionBanner(props: {
  count: number;
  title: string;
  onOpen: () => void;
}) {
  if (props.count <= 0) return null;
  return (
    <button type="button" className="sv-banner is-warn" onClick={props.onOpen} role="alert">
      <ShieldAlertIcon size={17} className="sv-banner-icon" />
      <span className="sv-banner-text">
        <strong>{props.title}</strong>
        <span className="sv-banner-sub">
          {props.count > 1 ? `+${props.count - 1} onay daha` : 'onay bekliyor'}
        </span>
      </span>
      <span className="sv-banner-action">Aç</span>
      <ChevronRightIcon size={17} className="sv-banner-chevron" />
    </button>
  );
}

/** Bağlantı sorunları için ince şerit; dokununca yeniden bağlanır (yetki hatasında eşleşmeyi kaldırır). */
export function ConnectionBanner(props: { status: ConnectionStatus; session: AppSession }) {
  const { status } = props;
  const [graceElapsed, setGraceElapsed] = useState(false);
  const [confirmUnpair, setConfirmUnpair] = useState(false);

  const isTransientReconnect =
    status.kind === 'connecting' || (status.kind === 'reconnecting' && status.attempts <= 1);

  useEffect(() => {
    if (status.kind === 'connected') {
      setGraceElapsed(false);
      return;
    }
    if (!isTransientReconnect) {
      setGraceElapsed(true);
      return;
    }
    setGraceElapsed(false);
    const timer = setTimeout(() => setGraceElapsed(true), 2_500);
    return () => clearTimeout(timer);
  }, [status.kind, isTransientReconnect]);

  if (status.kind === 'connected') return null;
  if (isTransientReconnect && !graceElapsed) return null;

  const failed = status.kind === 'failed';
  const authFailure = failed && status.reason === 'auth';
  return (
    <>
      <button
        type="button"
        className={`sv-banner ${failed ? 'is-danger' : 'is-warn'}`}
        role="status"
        onClick={() => {
          // Eşleşmeyi kaldırmak geri alınamaz: şeride yanlışlıkla dokunma önce onay sorar.
          if (authFailure) setConfirmUnpair(true);
          else props.session.refresh();
        }}
      >
        {failed ? (
          <AlertCircleIcon size={17} className="sv-banner-icon" />
        ) : (
          <span className="spinner xs sv-banner-icon" aria-hidden="true" />
        )}
        <span className="sv-banner-text">
          <span className="sv-banner-sub is-main">{describeStatus(status)}</span>
        </span>
        <span className="sv-banner-action">{authFailure ? 'Eşleşmeyi kaldır' : 'Yenile'}</span>
        <ChevronRightIcon size={17} className="sv-banner-chevron" />
      </button>
      <Sheet
        open={confirmUnpair && authFailure}
        onClose={() => setConfirmUnpair(false)}
        title="Eşleşme kaldırılsın mı?"
        subtitle="Bilgisayar bu telefonu artık tanımıyor. Kaldırınca yeniden QR ya da kodla eşleşmen gerekir."
        footer={
          <>
            <Button variant="secondary" size="lg" block onClick={() => setConfirmUnpair(false)}>
              Vazgeç
            </Button>
            <Button
              variant="danger"
              size="lg"
              block
              onClick={() => {
                setConfirmUnpair(false);
                void props.session.unpair();
              }}
            >
              Eşleşmeyi kaldır
            </Button>
          </>
        }
      >
        {null}
      </Sheet>
    </>
  );
}

export function TaskStatusDot(props: { status: TaskStatus; working?: boolean }) {
  if (props.working) {
    return <span className="status-dot is-working" title="Ajan çalışıyor" aria-hidden="true" />;
  }
  return <span className={`status-dot is-${props.status}`} aria-hidden="true" />;
}

export function ProviderPill(props: { providerId: string; names?: Record<string, string> }) {
  const label = providerDisplayName(props.providerId, props.names);
  return <span className="provider-pill">{label}</span>;
}

export function providerDisplayName(providerId: string, names?: Record<string, string>): string {
  if (names && names[providerId]) return names[providerId]!;
  switch (providerId.toLowerCase()) {
    case 'claude':
    case 'claude-code':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    case 'antigravity':
      return 'Antigravity';
    case 'gemini':
      return 'Gemini';
    case 'kimi':
      return 'Kimi';
    case 'grok':
      return 'Grok';
    case 'glm':
      return 'GLM';
    case 'qwen-colab':
      return 'Qwen 4 (Colab)';
    case 'opencode':
      return 'OpenCode';
    case 'cursor':
      return 'Cursor';
    default:
      return providerId || 'Ajan';
  }
}

export function Empty(props: { icon?: ReactNode; title?: string; children: ReactNode }) {
  return (
    <div className="sv-empty">
      {props.icon ? <div className="sv-empty-icon">{props.icon}</div> : null}
      {props.title ? <p className="sv-empty-title">{props.title}</p> : null}
      <p className="sv-empty-desc">{props.children}</p>
    </div>
  );
}

export function ErrorNote(props: { message: string | null }) {
  return props.message ? (
    <div className="sv-error" role="alert">
      <AlertCircleIcon size={16} className="sv-error-icon" />
      <span className="sv-error-text">{props.message}</span>
    </div>
  ) : null;
}

export function Loading(props: { label?: string }) {
  return (
    <div className="sv-loading" role="status">
      <span className="spinner" aria-hidden="true" />
      <span>{props.label ?? 'Yükleniyor…'}</span>
    </div>
  );
}

/** ISO zamanı kısa, yerel biçimde ("19 Kas 10:30"). Geçersizse boş döner. */
export function shortTime(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('tr-TR', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Göreli zaman: "az önce", "4 dk", "2 sa", "19 Kas". */
export function relativeTime(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (diffSec < 60) return 'şimdi';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} dk`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} sa`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay} gün`;
  return date.toLocaleDateString('tr-TR', { day: 'numeric', month: 'short' });
}

export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${Math.round(count / 1_000)}K`;
  return String(count);
}
