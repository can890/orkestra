import { createAccountPairingStore, type AccountPairingHost } from '@orkestra/wire/remote';
import { useEffect, useRef, useState } from 'react';
import {
  discoverHosts,
  pairWithHost,
  PAIRING_WAIT_MS,
  type PairResult,
} from '@/core/account-pairing-flow';
import type { AppSession } from '@/core/app-session';
import { githubClientId } from '@/core/github-config';
import {
  describeDeviceCodeFailure,
  describeTokenFailure,
  pollForToken,
  requestDeviceCode,
} from '@/core/github-device-flow';
import { capacitorDeviceFlowHttp } from '@/core/github-http';
import { ErrorNote, Loading } from '../components';
import { CheckIcon, CopyIcon, ExternalLinkIcon, GithubIcon, LaptopIcon } from '../icons';
import { Button, Row } from '../kit';

const NOT_CONFIGURED = 'Bu sürümde GitHub ile giriş yapılandırılmamış. QR kod yöntemini kullan.';

type Phase =
  | { name: 'idle' }
  | { name: 'starting' }
  | { name: 'code'; userCode: string; verificationUri: string }
  | { name: 'discovering' }
  | { name: 'choose'; hosts: AccountPairingHost[] }
  | { name: 'waiting-host'; hostName: string }
  | { name: 'error'; message: string };

/** Yalnızca https://github.com adresleri dış tarayıcıda açılır. */
function openExternal(uri: string): void {
  try {
    const url = new URL(uri);
    if (url.protocol !== 'https:' || url.hostname !== 'github.com') return;
    window.open(url.toString(), '_blank');
  } catch {
    // Geçersiz adres: açılmaz.
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function GithubPairing(props: { session: AppSession }) {
  const clientId = githubClientId();
  const [phase, setPhase] = useState<Phase>({ name: 'idle' });
  const [copied, setCopied] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const flow = useRef<{
    store: ReturnType<typeof createAccountPairingStore>;
    gistId: string;
  } | null>(null);

  useEffect(
    () => () => {
      abort.current?.abort();
      flow.current = null;
    },
    []
  );

  function reset(next: Phase): void {
    abort.current?.abort();
    abort.current = null;
    flow.current = null;
    setPhase(next);
  }

  async function start(): Promise<void> {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    const { signal } = controller;
    setCopied(false);
    setPhase({ name: 'starting' });

    const code = await requestDeviceCode({ clientId, http: capacitorDeviceFlowHttp, signal });
    if (signal.aborted) return;
    if (!code.ok)
      return setPhase({ name: 'error', message: describeDeviceCodeFailure(code.reason) });
    setPhase({
      name: 'code',
      userCode: code.code.userCode,
      verificationUri: code.code.verificationUri,
    });

    const token = await pollForToken({
      clientId,
      code: code.code,
      http: capacitorDeviceFlowHttp,
      sleep: sleepUntilAbort,
      now: Date.now,
      signal,
    });
    if (signal.aborted) return;
    if (!token.ok) return setPhase({ name: 'error', message: describeTokenFailure(token.reason) });

    const accessToken = token.token;
    const store = createAccountPairingStore({ getToken: () => accessToken });
    setPhase({ name: 'discovering' });
    const found = await discoverHosts(store);
    if (signal.aborted) return;
    if (found.kind !== 'ready') return setPhase({ name: 'error', message: found.message });
    flow.current = { store, gistId: found.gistId };
    if (found.hosts.length === 1) return void connect(found.hosts[0]!, signal);
    setPhase({ name: 'choose', hosts: found.hosts });
  }

  async function connect(host: AccountPairingHost, signal: AbortSignal): Promise<void> {
    const current = flow.current;
    if (!current) return;
    setPhase({ name: 'waiting-host', hostName: host.name });
    const result: PairResult = await pairWithHost({
      store: current.store,
      gistId: current.gistId,
      host,
      pair: (payload) => props.session.pair(payload),
      deviceName: 'Android telefon',
      platform: 'android',
      signal,
    });
    if (signal.aborted) return;
    flow.current = null;
    if (result.kind === 'paired') return;
    if (result.kind === 'cancelled') return setPhase({ name: 'idle' });
    setPhase({ name: 'error', message: result.message });
  }

  function pick(host: AccountPairingHost): void {
    const controller = abort.current;
    if (controller) void connect(host, controller.signal);
  }

  if (!clientId) {
    return (
      <div className="pair-gh">
        <Button variant="primary" size="lg" block disabled leading={<GithubIcon size={18} />}>
          GitHub ile bağlan
        </Button>
        <p className="pair-note">{NOT_CONFIGURED}</p>
      </div>
    );
  }

  switch (phase.name) {
    case 'idle':
      return (
        <Button
          variant="primary"
          size="lg"
          block
          leading={<GithubIcon size={18} />}
          onClick={() => void start()}
        >
          GitHub ile bağlan
        </Button>
      );
    case 'starting':
      return <Loading label="GitHub bağlantısı kuruluyor…" />;
    case 'code':
      return (
        <div className="pair-gh">
          <p className="sv-label">GitHub'da bu kodu gir</p>
          <div className="pair-gh-code mono" aria-label="Doğrulama kodu">
            {phase.userCode}
          </div>
          <div className="pair-gh-actions">
            <Button
              variant="secondary"
              block
              leading={copied ? <CheckIcon size={16} /> : <CopyIcon size={16} />}
              onClick={() => void copyText(phase.userCode).then(setCopied)}
            >
              {copied ? 'Kopyalandı' : 'Kopyala'}
            </Button>
            <Button
              variant="primary"
              block
              leading={<ExternalLinkIcon size={16} />}
              onClick={() => openExternal(phase.verificationUri)}
            >
              GitHub&apos;ı aç
            </Button>
          </div>
          <Loading label="Onay bekleniyor…" />
          <Button variant="ghost" block onClick={() => reset({ name: 'idle' })}>
            Vazgeç
          </Button>
        </div>
      );
    case 'discovering':
      return <Loading label="Hesabındaki bilgisayarlar aranıyor…" />;
    case 'choose':
      return (
        <div className="pair-gh">
          <p className="sv-label">Hangi bilgisayara bağlanılsın?</p>
          <div className="sv-list pair-gh-hosts">
            {phase.hosts.map((host) => (
              <Row
                key={host.id}
                leading={<LaptopIcon size={20} />}
                title={host.name}
                subtitle={<span className="mono">{host.addresses[0]}</span>}
                chevron
                onClick={() => pick(host)}
              />
            ))}
          </div>
          <Button variant="ghost" block onClick={() => reset({ name: 'idle' })}>
            Vazgeç
          </Button>
        </div>
      );
    case 'waiting-host':
      return (
        <div className="pair-gh">
          <Loading
            label={`${phase.hostName} onayı bekleniyor… (en çok ${Math.round(PAIRING_WAIT_MS / 60_000)} dk)`}
          />
          <Button variant="ghost" block onClick={() => reset({ name: 'idle' })}>
            Vazgeç
          </Button>
        </div>
      );
    case 'error':
      return (
        <div className="pair-gh">
          <ErrorNote message={phase.message} />
          <Button variant="primary" size="lg" block onClick={() => void start()}>
            Yeniden dene
          </Button>
        </div>
      );
  }
}

function sleepUntilAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}
