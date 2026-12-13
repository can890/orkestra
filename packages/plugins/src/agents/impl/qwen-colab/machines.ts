import { assertValidColabSessionName, execFileAsync, type ColabGpuTier } from './ssh';

/** Colab'ın açabildiği tüm makine türleri (`colab new --help`, CLI 0.8.x). */
export const COLAB_MACHINE_IDS: readonly ColabGpuTier[] = [
  'CPU',
  'CPU_HM',
  'T4',
  'T4_HM',
  'L4',
  'A100',
  'A100_HM',
  'H100',
  'G4',
  'V5E1',
  'V6E1',
];

/**
 * Qwen 4 35B modelinin (Q5 ≥ ~25 GB, Q8 ~37 GB) ekran kartı belleğine sığdığı makineler.
 * T4 (16 GB) ve L4 (24 GB) yetmez; CPU ve TPU'da CUDA motoru çalışmaz.
 */
const AI_CAPABLE_MACHINES: ReadonlySet<ColabGpuTier> = new Set(['G4', 'H100', 'A100', 'A100_HM']);

export function isColabMachineId(value: unknown): value is ColabGpuTier {
  return typeof value === 'string' && (COLAB_MACHINE_IDS as readonly string[]).includes(value);
}

export function isAiCapableColabMachine(machine: ColabGpuTier | null | undefined): boolean {
  // Makine bilinmiyorsa (eski oturum) engelleme; kurulum adımı zaten donanımı denetler.
  return machine === null || machine === undefined || AI_CAPABLE_MACHINES.has(machine);
}

export function colabMachineDisplayName(machine: ColabGpuTier): string {
  switch (machine) {
    case 'CPU':
      return 'CPU';
    case 'CPU_HM':
      return 'CPU (Yüksek RAM)';
    case 'T4_HM':
      return 'T4 (Yüksek RAM)';
    case 'A100_HM':
      return 'A100 (Yüksek RAM)';
    case 'V5E1':
      return 'TPU v5e';
    case 'V6E1':
      return 'TPU v6e';
    default:
      return machine;
  }
}

/** `colab new` argümanları: GPU/TPU türü ve gerekiyorsa yüksek RAM şekli. */
export function buildColabNewArgs(session: string, machine: ColabGpuTier): string[] {
  const args = ['new', '-s', assertValidColabSessionName(session)];
  switch (machine) {
    case 'CPU':
      return args;
    case 'CPU_HM':
      return [...args, '--high-mem'];
    case 'T4_HM':
      return [...args, '--gpu', 'T4', '--high-mem'];
    case 'A100_HM':
      return [...args, '--gpu', 'A100', '--high-mem'];
    case 'V5E1':
    case 'V6E1':
      return [...args, '--tpu', machine];
    default:
      return [...args, '--gpu', machine];
  }
}

/**
 * `colab sessions` çıktısından oturumun makine türünü çıkarır.
 * Örnek satır: `[qwen4] gpu-g4-... | Hardware: G4 | Shape: Standard | Variant: GPU`
 */
export function parseColabSessionMachine(stdout: string, session: string): ColabGpuTier | null {
  const validSession = assertValidColabSessionName(session);
  const line = stdout
    .split(/\r?\n/)
    .find((candidate) => candidate.trim().startsWith(`[${validSession}]`));
  if (!line) return null;
  const hardware = /Hardware:\s*([A-Za-z0-9_]+)/i.exec(line)?.[1]?.toUpperCase() ?? null;
  if (!hardware) return null;
  const highRam = /Shape:\s*High[-_ ]?RAM/i.test(line);
  const base: ColabGpuTier | null =
    hardware === 'CPU' || hardware === 'NONE'
      ? 'CPU'
      : isColabMachineId(hardware)
        ? hardware
        : null;
  if (!base) return null;
  if (highRam) {
    const highRamId = `${base}_HM`;
    if (isColabMachineId(highRamId)) return highRamId;
  }
  return base;
}

/** Google bazen makineyi 3 dakikaya yakın bir sürede veriyor ya da reddediyor. */
export const COLAB_NEW_TIMEOUT_MS = 240_000;

/**
 * `colab new` başarısız olduğunda kullanıcıya anlaşılır bir sebep üretir. Google'ın 503'ü
 * "bu hesap için şu an bu makine yok" demektir (yoğunluk ya da plan); çıktıda yalnız
 * "Creating session" varsa Google süre içinde cevap vermemiştir.
 */
export function describeColabNewFailure(
  res: { stdout: string; stderr: string },
  machine: ColabGpuTier | null,
  accountLabel?: string
): string {
  const name = machine ? colabMachineDisplayName(machine) : 'Makine';
  const who = accountLabel ? `${accountLabel} için ` : '';
  const text = `${res.stderr}\n${res.stdout}`;
  if (/HTTP 503|Service Unavailable|while allocating/i.test(text)) {
    return `Google ${who}şu an ${name} vermiyor (yoğunluk ya da bu hesabın planında yok). Başka bir makine seçin ya da biraz sonra tekrar deneyin.`;
  }
  if (/insufficient (compute|balance)|out of compute units|not enough compute units/i.test(text)) {
    return `${who}${name} açılamadı: hesabın Colab bakiyesi yetersiz görünüyor.`;
  }
  const lines = text
    .split('\n')
    .map((line) => line.replace(/^\[colab\]\s*/, '').trim())
    .filter((line) => line && !/^Creating session/i.test(line));
  if (lines.length === 0) {
    return `Google ${who}${name} makinesini 4 dakika içinde veremedi (yoğunluk). Biraz sonra ya da başka bir makineyle deneyin.`;
  }
  return `${name} açılamadı: ${lines.slice(-2).join(' ')}`;
}

type ColabRunResult = { stdout: string; stderr: string; code: number };

/**
 * Google'ın "şu an bu kart yok" cevabı mı? Google büyük kartlar (G4, H100) için sıra tutmaz:
 * makine istenince ~3 dakika boşta kart arar, bulamazsa 503 ile reddeder. Bu durumda tekrar
 * istemek doğrudur; bakiye, giriş ya da ad hataları ise tekrar denenmez.
 */
export function isColabCapacityFailure(res: ColabRunResult): boolean {
  const text = `${res.stderr}\n${res.stdout}`;
  if (/insufficient (compute|balance)|out of compute units|not enough compute units/i.test(text)) {
    return false;
  }
  if (/HTTP 503|Service Unavailable|while allocating|capacity|ETIMEDOUT|timed out/i.test(text)) {
    return true;
  }
  // Çıktıda yalnız "Creating session" kaldıysa Google süre içinde cevap vermedi. Hiç çıktı
  // yoksa istek Google'a gitmemiştir (CLI çöktü): beklemek düzeltmez.
  if (!/Creating session/i.test(text)) return false;
  const meaningful = text
    .split('\n')
    .map((line) => line.replace(/^\[colab\]\s*/, '').trim())
    .filter((line) => line && !/^Creating session/i.test(line));
  return meaningful.length === 0;
}

/** Sıra beklerken gösterilecek kısa metin: "G4 sırada · 3. deneme · 9 dk". */
export function formatColabQueueLabel(
  machines: readonly ColabGpuTier[],
  attempt: number,
  waitedMs: number
): string {
  const names = machines.map((m) => colabMachineDisplayName(m)).join(' / ');
  const minutes = Math.floor(waitedMs / 60_000);
  const waited = minutes < 1 ? 'az önce başladı' : `${minutes} dk`;
  return attempt <= 1
    ? `${names} isteniyor...`
    : `${names} için sırada · ${attempt}. deneme · ${waited}`;
}

export const COLAB_QUEUE_PAUSE_MS = 20_000;
/** Kart bu kadar süre boyunca hiç çıkmazsa bekleme bırakılır (kullanıcı yeniden başlatabilir). */
export const COLAB_QUEUE_MAX_WAIT_MS = 3 * 60 * 60_000;

export type ColabQueueResult =
  | { ok: true; machine: ColabGpuTier; attempts: number }
  | { ok: false; cancelled: boolean; error: string; attempts: number };

/**
 * Makineyi açılana kadar ister: sırayla her kart denenir, hiçbiri yoksa kısa bir aradan sonra
 * baştan başlanır. Kullanıcı durdurursa (signal) o an süren istek de kesilir. Yalnız Google'ın
 * "kart yok" cevabında beklenir; başka hatada hemen döner.
 */
export async function createColabSessionWhenAvailable(options: {
  bin: string;
  session: string;
  machines: readonly ColabGpuTier[];
  accountLabel?: string;
  /** Bildirimde görünecek ad (ör. "Çalışma alanı 2", "Yapay zekâ makinesi"). */
  purpose?: string;
  /** Sırada beklendikten sonra makine açılınca ya da bekleme bırakılınca çağrılır (Telegram). */
  notify?: (text: string) => void;
  signal?: AbortSignal;
  onAttempt?: (info: { machine: ColabGpuTier; attempt: number; waitedMs: number; label: string }) => void;
  run?: (bin: string, args: string[], opts: { timeoutMs: number; signal?: AbortSignal }) => Promise<ColabRunResult>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  pauseMs?: number;
  maxWaitMs?: number;
}): Promise<ColabQueueResult> {
  const run = options.run ?? ((bin, args, opts) => execFileAsync(bin, args, opts));
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true }
        );
      }));
  const pauseMs = options.pauseMs ?? COLAB_QUEUE_PAUSE_MS;
  const maxWaitMs = options.maxWaitMs ?? COLAB_QUEUE_MAX_WAIT_MS;
  const started = now();
  let attempt = 0;
  let lastError = '';
  const cancelled = (): ColabQueueResult => ({
    ok: false,
    cancelled: true,
    error: 'Makine bekleme sırası durduruldu.',
    attempts: attempt,
  });

  const unavailable = new Set<ColabGpuTier>();
  for (;;) {
    for (const machine of options.machines) {
      if (unavailable.has(machine)) continue;
      if (options.signal?.aborted) return cancelled();
      attempt += 1;
      const waitedMs = now() - started;
      options.onAttempt?.({
        machine,
        attempt,
        waitedMs,
        label: formatColabQueueLabel(options.machines, attempt, waitedMs),
      });
      const res = await run(options.bin, buildColabNewArgs(options.session, machine), {
        timeoutMs: COLAB_NEW_TIMEOUT_MS,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (options.signal?.aborted) return cancelled();
      if (res.code === 0) {
        // Hemen açıldıysa kullanıcı zaten başındadır; yalnız sırada beklendiyse haber ver.
        if (attempt > 1) {
          const minutes = Math.max(1, Math.round((now() - started) / 60_000));
          options.notify?.(
            `✅ Colab ${colabMachineDisplayName(machine)} açıldı${options.purpose ? ` · ${options.purpose}` : ''}${options.accountLabel ? ` · ${options.accountLabel}` : ''} · ${attempt}. denemede, ${minutes} dk beklendi.`
          );
        }
        return { ok: true, machine, attempts: attempt };
      }
      lastError = describeColabNewFailure(res, machine, options.accountLabel);
      // Yalnız bu hızlandırıcı plana kapalıysa listedeki diğer türü bekletme.
      // Hesap, kimlik doğrulama veya bakiye hatalarında yeni oturum deneme.
      if (
        options.machines.length > 1 &&
        /(?:gpu|accelerator|machine type|tpu)\b.{0,80}(?:not supported|unavailable for|not available (?:for|to)|not eligible|not entitled)|(?:unsupported|ineligible) (?:gpu|accelerator|machine type|tpu)/i.test(
          res.stderr + '\n' + res.stdout
        ) &&
        !/insufficient|balance|unauthenticated|not logged in/i.test(res.stderr + res.stdout)
      ) {
        unavailable.add(machine);
        if (options.machines.some((m) => !unavailable.has(m))) continue;
      }
      if (!isColabCapacityFailure(res)) {
        return { ok: false, cancelled: false, error: lastError, attempts: attempt };
      }
    }
    if (now() - started >= maxWaitMs) {
      const hours = Math.round(maxWaitMs / 3_600_000);
      options.notify?.(
        `⚠️ Colab ${options.machines.map((m) => colabMachineDisplayName(m)).join(' / ')} ${hours} saat boyunca bulunamadı${options.purpose ? ` · ${options.purpose}` : ''}${options.accountLabel ? ` · ${options.accountLabel}` : ''}. Sıra bırakıldı; panelden yeniden deneyebilirsin.`
      );
      return {
        ok: false,
        cancelled: false,
        error: `${options.machines.map((m) => colabMachineDisplayName(m)).join(' / ')} ${hours} saat boyunca bulunamadı (${attempt} deneme). ${lastError}`,
        attempts: attempt,
      };
    }
    await sleep(pauseMs, options.signal);
  }
}
