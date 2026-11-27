import { useState, type ReactNode } from 'react';
import type { AppSession } from '@/core/app-session';
import { githubClientId } from '@/core/github-config';
import { triggerHaptic } from '@/core/native-bridge';
import { describePairingFailure, parsePairingPayload } from '@/core/pairing';
import { ErrorNote, SovraMark } from '../components';
import { CopyIcon, GithubIcon, QrCodeIcon } from '../icons';
import { Button, TopBar } from '../kit';
import { scanQrCode } from '../qr-scan';
import { GithubPairing } from './GithubPairing';

type PairTab = 'github' | 'qr' | 'manual';

const METHODS: readonly { id: PairTab; label: string; hint: string; icon: ReactNode }[] = [
  { id: 'github', label: 'GitHub', hint: 'Hesapla', icon: <GithubIcon size={22} /> },
  { id: 'qr', label: 'QR kod', hint: 'Tara', icon: <QrCodeIcon size={22} /> },
  { id: 'manual', label: 'Elle Kod', hint: 'Yapıştır', icon: <CopyIcon size={22} /> },
];

/**
 * İlk açılış eşleşmesi; `onCancel` verilirse "Bilgisayar ekle" katmanı olarak çalışır.
 * Üç yöntem: GitHub hesabı, QR kod ya da masaüstünden kopyalanan kod.
 */
export function PairingScreen(props: {
  session: AppSession;
  onCancel?: () => void;
  onPaired?: () => void;
}) {
  const [tab, setTab] = useState<PairTab>(() => (githubClientId() ? 'github' : 'qr'));
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const adding = Boolean(props.onCancel);

  async function submit(raw: string): Promise<void> {
    const parsed = parsePairingPayload(raw);
    if (!parsed.ok) {
      setError(describePairingFailure(parsed.reason));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await props.session.pair(parsed.payload);
      props.onPaired?.();
    } catch {
      setError('Eşleştirme kaydı cihazın güvenli deposuna yazılamadı.');
      setBusy(false);
    }
  }

  async function scan(): Promise<void> {
    setError(null);
    const outcome = await scanQrCode();
    if (outcome.ok) return submit(outcome.text);
    if (outcome.reason === 'unsupported') {
      setError('Bu cihazda QR tarayıcı kullanılamıyor. "Elle Kod" yöntemini kullan.');
    } else if (outcome.reason === 'installing') {
      setError('QR tarayıcı modülü indiriliyor. Birkaç saniye sonra tekrar dene.');
    }
  }

  return (
    <main className={`sv-screen pair-screen${adding ? ' is-adding' : ''}`}>
      {props.onCancel ? <TopBar onBack={props.onCancel} title="Bilgisayar ekle" /> : null}
      <div className="pair-scroll">
        <header className="pair-hero">
          <span className="pair-logo">
            <SovraMark size={adding ? 52 : 68} />
          </span>
          <h1 className="pair-title">{adding ? 'Yeni bilgisayar' : 'Sovra'}</h1>
          <p className="pair-sub">
            {adding
              ? 'Biri kapalıyken telefon diğer bilgisayara kendiliğinden geçer.'
              : 'Bilgisayarındaki ajanlara telefondan, her yerden bağlan.'}
          </p>
        </header>

        <p className="sv-label pair-label">Nasıl bağlanmak istersin?</p>
        <div className="pair-methods" role="tablist" aria-label="Bağlantı yöntemi">
          {METHODS.map((method) => (
            <button
              key={method.id}
              type="button"
              role="tab"
              aria-selected={tab === method.id}
              className={`pair-method${tab === method.id ? ' is-selected' : ''}`}
              onClick={() => {
                triggerHaptic('light');
                setTab(method.id);
                setError(null);
              }}
            >
              <span className="pair-method-icon">{method.icon}</span>
              <span className="pair-method-label">{method.label}</span>
              <span className="pair-method-hint">{method.hint}</span>
            </button>
          ))}
        </div>

        <section className="pair-panel" role="tabpanel">
          {tab === 'github' ? (
            <>
              <GithubPairing session={props.session} />
              <p className="pair-note">
                Bilgisayarında <strong>Ayarlar → Mobil erişim → GitHub hesabıyla eşleş</strong> açık
                olmalı.
              </p>
            </>
          ) : null}

          {tab === 'qr' ? (
            <>
              <ol className="pair-steps">
                <li>Bilgisayarında Ayarlar → Mobil erişim sayfasını aç.</li>
                <li>“QR kodu oluştur”a bas (10 dakika geçerli).</li>
                <li>Aşağıdan kodu tara; aynı Wi-Fi ya da tünel (5G dahil) üzerinden bağlanır.</li>
              </ol>
              <ErrorNote message={error} />
              <Button
                variant="primary"
                size="lg"
                block
                busy={busy}
                leading={<QrCodeIcon size={18} />}
                onClick={() => void scan()}
              >
                {busy ? 'Eşleştiriliyor…' : 'QR kodu tara'}
              </Button>
            </>
          ) : null}

          {tab === 'manual' ? (
            <>
              <label htmlFor="pair-code" className="sv-label">
                Masaüstündeki eşleştirme kodu
              </label>
              <textarea
                id="pair-code"
                className="sv-field mono pair-code-input"
                rows={4}
                value={text}
                placeholder='{"k":"orkestra-pair", …}'
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                onChange={(event) => setText(event.target.value)}
              />
              <ErrorNote message={error} />
              <Button
                variant="primary"
                size="lg"
                block
                disabled={busy || text.trim() === ''}
                onClick={() => void submit(text)}
              >
                {busy ? 'Bağlanıyor…' : 'Eşleştir'}
              </Button>
            </>
          ) : null}
        </section>
      </div>
    </main>
  );
}
