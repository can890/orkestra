import { useEffect, useMemo, useState } from 'react';
import {
  authLabel,
  mapSubagentRoutingPreview,
  type AccountView,
  type ProviderUsageView,
  type SubagentRoutingPreviewView,
} from '@/core/mappers';
import { unwrapResult, type RemoteApi } from '@/core/wire-client';
import { ErrorNote, Loading, providerDisplayName } from '../components';
import { GaugeIcon, RefreshIcon } from '../icons';
import { EmptyState, IconButton, Row, Section, TopBar, useScrolled } from '../kit';
import {
  CORE_USAGE_PROVIDERS,
  ProviderAvatar,
  formatResetCountdown,
  quotaTone,
} from '../ProviderBrand';

const CLOCK_TICK_MS = 30_000;

function formatBalanceValue(value: number): string {
  return value.toLocaleString('tr-TR', { maximumFractionDigits: 2 });
}

function isWindowExpired(resetsAt: string | null, now: number): boolean {
  if (!resetsAt) return false;
  const ts = Date.parse(resetsAt);
  return Number.isFinite(ts) && ts <= now;
}

function remainingOf(usedPercent: number): number {
  return Math.max(0, Math.min(100, Math.round(100 - usedPercent)));
}

type Card = {
  providerId: string;
  account: AccountView | undefined;
  usage: ProviderUsageView | undefined;
  name: string;
  hasData: boolean;
  connected: boolean;
};

type Tightest = { name: string; remaining: number; label: string; resetsAt: string | null };

/** Limitler: sağlayıcı başına her kota penceresi tek ince çubuk; en sıkışık pencere üstte özetlenir. */
export function AccountsScreen(props: {
  api: RemoteApi;
  connected: boolean;
  accounts: AccountView[];
  accountsLoading: boolean;
  accountsError: string | null;
  usage: Record<string, ProviderUsageView>;
  usageLoading: boolean;
  usageError: string | null;
  agentNames: Record<string, string>;
  hostName: string;
  onRefreshUsage: () => void;
  /** Eski kenar çubuğu menüsü; artık çizilmez. */
  onOpenMenu?: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [routing, setRouting] = useState<SubagentRoutingPreviewView | null>(null);
  const { scrolled, onScroll } = useScrolled();
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!props.connected) return;
    let active = true;
    void props.api
      .call('subagentRouting.preview', { refresh: false })
      .then((raw) => {
        if (!active) return;
        setRouting(mapSubagentRoutingPreview(unwrapResult(raw)));
      })
      .catch(() => {
        // Eski Mac'lerde sessizce gizle.
        if (active) setRouting(null);
      });
    return () => {
      active = false;
    };
  }, [props.api, props.connected, props.usage]);

  const cards = useMemo<Card[]>(() => {
    const accountMap = new Map(props.accounts.map((a) => [a.providerId, a]));
    const orderedIds: string[] = [...CORE_USAGE_PROVIDERS];
    for (const acc of props.accounts) {
      if (
        !orderedIds.includes(acc.providerId) &&
        (acc.auth === 'authenticated' || props.usage[acc.providerId])
      ) {
        orderedIds.push(acc.providerId);
      }
    }
    for (const id of Object.keys(props.usage)) {
      if (!orderedIds.includes(id)) orderedIds.push(id);
    }
    return orderedIds.map((id) => {
      const account = accountMap.get(id);
      const usage = props.usage[id];
      const hasData = (usage?.windows.length ?? 0) > 0 || (usage?.balances.length ?? 0) > 0;
      return {
        providerId: id,
        account,
        usage,
        name: account?.name || providerDisplayName(id, props.agentNames),
        hasData,
        connected:
          hasData || (account?.auth === 'authenticated' && usage?.status !== 'auth-required'),
      };
    });
  }, [props.accounts, props.usage, props.agentNames]);

  const withData = cards.filter((c) => c.hasData);
  const connectedNoData = cards.filter((c) => !c.hasData && c.connected);
  const needsLogin = cards.filter((c) => !c.hasData && !c.connected);

  const tightest = useMemo<Tightest | null>(() => {
    let best: Tightest | null = null;
    for (const card of withData) {
      for (const w of card.usage?.windows ?? []) {
        if (isWindowExpired(w.resetsAt, now)) continue;
        const remaining = remainingOf(w.usedPercent);
        if (!best || remaining < best.remaining) {
          best = { name: card.name, remaining, label: w.label, resetsAt: w.resetsAt };
        }
      }
    }
    return best;
  }, [withData, now]);

  const initialLoading = props.usageLoading && withData.length === 0;

  return (
    <main className="sv-screen lim-screen">
      <TopBar
        large
        scrolled={scrolled}
        title="Limitler"
        subtitle={props.hostName}
        trailing={
          <IconButton
            label="Limitleri yenile"
            className={`lim-refresh${props.usageLoading ? ' is-busy' : ''}`}
            disabled={props.usageLoading}
            onClick={props.onRefreshUsage}
          >
            <RefreshIcon size={20} />
          </IconButton>
        }
      />

      <div className="sv-scroll lim-scroll" onScroll={onScroll}>
        <ErrorNote message={props.accountsError ?? props.usageError} />
        {initialLoading && props.accountsLoading ? (
          <Loading label="Limitler sorgulanıyor…" />
        ) : null}

        {tightest ? (
          <section
            className={`lim-summary is-${quotaTone(tightest.remaining)}`}
            aria-label="Kota özeti"
          >
            <span className="lim-summary-pct">%{tightest.remaining}</span>
            <span className="lim-summary-text">
              <span className="lim-summary-title">
                En sıkışık: {tightest.name} · {tightest.label}
              </span>
              <span className="lim-summary-sub">
                {resetPhrase(tightest.resetsAt) ?? 'Yenilenme zamanı bilinmiyor'}
              </span>
            </span>
          </section>
        ) : null}

        {!props.accountsLoading && !props.usageLoading && cards.length === 0 ? (
          <EmptyState icon={<GaugeIcon size={32} />} title="Sağlayıcı bulunamadı">
            Masaüstü Sovra ayarlarından bir yapay zekâ hesabı bağlayınca limitler burada görünür.
          </EmptyState>
        ) : null}

        <div className="lim-stack">
          {withData.map((card) => (
            <LimitCard key={card.providerId} card={card} now={now} agentNames={props.agentNames} />
          ))}
        </div>

        {routing && routing.enabled && routing.rows.length > 0 ? (
          <Section title="Akıllı Alt Ajan Yönlendirmesi" className="lim-section">
            <div className="route-card">
              {routing.rows
                .filter((row) => row.recommended || row.enabled)
                .slice(0, 6)
                .map((row) => (
                  <div
                    key={`${row.tierId}:${row.provider}:${row.model}`}
                    className={`route-row${row.recommended ? ' is-recommended' : ''}`}
                  >
                    <ProviderAvatar
                      providerId={row.provider}
                      size="sm"
                      names={props.agentNames}
                    />
                    <div className="route-row-main">
                      <strong>
                        {row.tierLabel} · {row.model}
                      </strong>
                      <span>
                        {providerDisplayName(row.provider, props.agentNames)}
                        {row.effort ? ` · ${row.effort}` : ''}
                        {row.remainingPercent !== null
                          ? ` · %${Math.round(row.remainingPercent)} kaldı`
                          : ''}
                      </span>
                    </div>
                    {row.recommended ? <span className="route-badge">Önerilen</span> : null}
                  </div>
                ))}
            </div>
          </Section>
        ) : null}

        {connectedNoData.length > 0 ? (
          <Section title="Kota bilgisi yok" className="lim-section">
            <div className="sv-list">
              {connectedNoData.map((card) => (
                <CompactRow
                  key={card.providerId}
                  card={card}
                  loading={props.usageLoading && !card.usage}
                  agentNames={props.agentNames}
                />
              ))}
            </div>
          </Section>
        ) : null}

        {needsLogin.length > 0 ? (
          <Section title="Giriş gerekli" count={needsLogin.length} className="lim-section">
            <div className="sv-list">
              {needsLogin.map((card) => (
                <CompactRow
                  key={card.providerId}
                  card={card}
                  loading={props.usageLoading && !card.usage && !card.account}
                  agentNames={props.agentNames}
                />
              ))}
            </div>
          </Section>
        ) : null}

        <p className="lim-foot">
          Limitler {props.hostName} üzerindeki ajan oturumlarından okunur; erişim anahtarları
          telefona gönderilmez.
        </p>
      </div>
    </main>
  );
}

function resetPhrase(resetsAt: string | null): string | null {
  const reset = formatResetCountdown(resetsAt);
  if (!reset || reset === 'Yenilendi') return null;
  return `${reset} yenilenir`;
}

function LimitCard(props: { card: Card; now: number; agentNames: Record<string, string> }) {
  const { card, now } = props;
  const { usage, account } = card;
  const email = usage?.account || account?.account;

  const windows = useMemo(() => {
    if (!usage?.windows.length) return [];
    const active = usage.windows.filter((w) => !isWindowExpired(w.resetsAt, now));
    const expired = usage.windows.filter((w) => isWindowExpired(w.resetsAt, now));
    return [...active, ...expired];
  }, [usage, now]);

  return (
    <section className="lim-card" aria-label={card.name}>
      <header className="lim-card-head">
        <ProviderAvatar providerId={card.providerId} names={props.agentNames} />
        <span className="lim-card-titles">
          <span className="lim-card-name">
            <span className="lim-card-name-text">{card.name}</span>
            {usage?.plan ? <span className="lim-plan">{usage.plan}</span> : null}
          </span>
          <span className="lim-card-sub">{email || 'Bağlı'}</span>
        </span>
      </header>

      {windows.length > 0 ? (
        <div className="lim-windows">
          {windows.map((window, index) => {
            const rem = remainingOf(window.usedPercent);
            const expired = isWindowExpired(window.resetsAt, now);
            const tone = expired ? 'muted' : quotaTone(rem);
            const reset = expired
              ? 'yenilendi, yeni ölçüm bekleniyor'
              : formatResetCountdown(window.resetsAt);
            return (
              <div key={`${window.label}-${index}`} className={`lim-win is-${tone}`}>
                <div className="lim-win-top">
                  <span className="lim-win-label">
                    {window.label}
                    {reset ? <span className="lim-win-reset"> · {reset}</span> : null}
                  </span>
                  <span className="lim-win-pct">%{rem} kaldı</span>
                </div>
                <div
                  className="lim-bar"
                  role="progressbar"
                  aria-label={`${card.name} ${window.label} kalan`}
                  aria-valuenow={rem}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <span className="lim-bar-fill" style={{ width: `${Math.max(rem, 2)}%` }} />
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {usage?.balances.length ? (
        <div className="lim-balances">
          {usage.balances.map((b, idx) => (
            <span key={`${b.label}-${idx}`} className="lim-balance">
              <span className="lim-balance-label">{b.label}</span>
              <strong className="lim-balance-val">
                {formatBalanceValue(b.value)} {b.unit}
              </strong>
            </span>
          ))}
        </div>
      ) : null}

      {usage?.message ? <p className="lim-note">{usage.message}</p> : null}
      {usage?.refreshError ? (
        <p className="lim-note is-warn">
          Son yenileme başarısız: {usage.refreshError} Önceki ölçüm gösteriliyor.
        </p>
      ) : null}
    </section>
  );
}

function CompactRow(props: { card: Card; loading: boolean; agentNames: Record<string, string> }) {
  const { card } = props;
  const { usage, account } = card;
  const note = props.loading
    ? 'Sorgulanıyor…'
    : usage?.message ||
      account?.message ||
      (card.connected
        ? usage?.status === 'error'
          ? 'Kullanım verisi alınamadı'
          : 'Okunabilir kota bilgisi yok'
        : usage?.status === 'auth-required'
          ? 'Masaüstü Sovra ayarlarından oturum aç'
          : authLabel(account?.auth ?? 'unauthenticated'));
  return (
    <Row
      className={`lim-compact${card.connected ? '' : ' is-off'}`}
      leading={<ProviderAvatar providerId={card.providerId} size="sm" names={props.agentNames} />}
      title={card.name}
      subtitle={note}
      trailing={card.connected ? <span className="lim-tag">Bağlı</span> : null}
    />
  );
}
