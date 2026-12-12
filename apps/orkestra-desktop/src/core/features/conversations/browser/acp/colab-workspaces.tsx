import { Check, ChevronDown, Loader2, Plus, Power, RefreshCw, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { getAgentsClient } from '@core/features/agents/api/browser/client';
import type {
  ColabGpuTierDto,
  ColabQwenStatusDto,
  ColabWorkSlotDto,
  ColabWorkspaceJobsDto,
} from '@core/features/agents/api/contract';
import {
  COLAB_MACHINES,
  formatUnits,
  MACHINE_GROUP_LABELS,
  type ColabMachineOption,
} from './colab-machines';

interface AccountOption {
  id: string;
  label: string;
  balanceUnits: number | null;
}

interface WorkspaceListProps {
  status: ColabQwenStatusDto;
  accounts: readonly AccountOption[];
  /** Panelde başka bir işlem sürüyorsa düğmeler kilitlenir. */
  locked: boolean;
  onStatus: (next: ColabQwenStatusDto) => void;
  onRefresh: () => void;
  /** Yapay zekâ makinesi açık ve işleri alabilir mi (taşıma hedefi olarak). */
  mainAvailable: boolean;
  mainLabel: string;
  /** Yapay zekâ makinesi aynı zamanda çalışma alanı (ortak kullanım). */
  mainShared: boolean;
}

/** Yapay zekâ makinesinin alan kimliği (ortak kullanımda birincil seçilebilir). */
const MAIN_WORKSPACE_ID = 'main';

const JOBS_POLL_MS = 10_000;

/** Açık, açılan ya da hata veren çalışma alanları (eski sürümün tek alanı dahil). */
export function workSlotsOf(status: ColabQwenStatusDto | null): ColabWorkSlotDto[] {
  if (!status) return [];
  if (status.workSlots) return status.workSlots;
  const single = status.workSlot;
  return single && (single.active || single.phase !== 'stopped') ? [single] : [];
}

function slotIdOf(slot: ColabWorkSlotDto): string {
  return slot.id ?? slot.session ?? 'sovra-is';
}

function machineName(id: ColabGpuTierDto | null | undefined): string {
  return (id ? COLAB_MACHINES.find((m) => m.id === id)?.name : null) ?? 'Colab';
}

function jobStatusLabel(status: 'running' | 'completed' | 'failed'): string {
  return status === 'running' ? 'çalışıyor' : status === 'completed' ? 'bitti' : 'hata';
}

/**
 * "Ayrı makineler" düzenindeki çalışma alanları: aynı anda birden fazla makine, hangi işin
 * nerede çalıştığı, varsayılan alan seçimi ve kapatırken işleri başka alana taşıma.
 */
export function ColabWorkspaceList({
  status,
  accounts,
  locked,
  onStatus,
  onRefresh,
  mainAvailable,
  mainLabel,
  mainShared,
}: WorkspaceListProps) {
  const slots = workSlotsOf(status);
  const defaultId = status.defaultWorkSlotId ?? slots.find((s) => s.active)?.id ?? null;
  const showMainRow = mainShared && mainAvailable;
  const multiAccount = accounts.length > 1;
  const [pending, setPending] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [addAccount, setAddAccount] = useState<string>(accounts[0]?.id ?? 'ana');
  const [replaceConfirm, setReplaceConfirm] = useState<string | null>(null);
  const [closing, setClosing] = useState<string | null>(null);
  const [moveTarget, setMoveTarget] = useState<string>('');
  const [notice, setNotice] = useState<string | null>(null);
  const [jobs, setJobs] = useState<ColabWorkspaceJobsDto>([]);
  const isLocked = locked || pending !== null;
  const measured = status.measuredRatesPerHour ?? {};

  const activeIds = slots
    .filter((s) => s.active)
    .map(slotIdOf)
    .join(',');
  const fetchJobs = useCallback(async () => {
    try {
      const client = await getAgentsClient();
      setJobs(await client.colabWorkspaceJobs());
    } catch {
      // Bağlantı hatasında eski listeyi koru.
    }
  }, []);

  useEffect(() => {
    if (!activeIds && !mainAvailable) {
      setJobs([]);
      return;
    }
    void fetchJobs();
    const timer = window.setInterval(() => void fetchJobs(), JOBS_POLL_MS);
    return () => window.clearInterval(timer);
  }, [activeIds, fetchJobs, mainAvailable]);

  const run = useCallback(
    async (key: string, action: () => Promise<ColabQwenStatusDto>) => {
      setPending(key);
      try {
        onStatus(await action());
      } catch (error) {
        console.warn('[ColabWorkspaceList] işlem başarısız:', error);
        onRefresh();
      } finally {
        setPending(null);
      }
    },
    [onRefresh, onStatus]
  );

  const accountLabel = (id: string | null | undefined) =>
    accounts.find((a) => a.id === (id ?? 'ana'))?.label ?? 'Ana hesap';
  const slotTitle = (slot: ColabWorkSlotDto) =>
    `${multiAccount ? `${accountLabel(slot.account).replace(' hesap', '')} · ` : ''}${machineName(slot.machine)}`;
  const jobsOf = (workspaceId: string) =>
    jobs.find((w) => w.workspaceId === workspaceId)?.jobs ?? [];
  const runningCount = (workspaceId: string) =>
    jobsOf(workspaceId).filter((j) => j.status === 'running').length;

  const moveTargetsFor = (slot: ColabWorkSlotDto) => [
    ...slots
      .filter((s) => s.active && slotIdOf(s) !== slotIdOf(slot))
      .map((s) => ({ id: slotIdOf(s), label: slotTitle(s) })),
    ...(mainAvailable ? [{ id: 'main', label: mainLabel }] : []),
  ];

  const startClose = (slot: ColabWorkSlotDto) => {
    const id = slotIdOf(slot);
    if (closing === id) {
      setClosing(null);
      return;
    }
    setClosing(id);
    setMoveTarget(moveTargetsFor(slot)[0]?.id ?? '');
  };

  const confirmClose = async (slot: ColabWorkSlotDto, moveJobs: boolean) => {
    const id = slotIdOf(slot);
    setClosing(null);
    setPending(`close:${id}`);
    setNotice(null);
    try {
      const client = await getAgentsClient();
      const res = await client.colabWorkClose({
        slotId: id,
        ...(moveJobs && moveTarget ? { moveJobsTo: moveTarget } : {}),
      });
      onStatus(res.status);
      if (res.moved.length > 0 || res.failed.length > 0) {
        const parts = [
          res.moved.length > 0
            ? `${res.moved.length} iş ${res.movedTo ?? 'diğer alana'} taşındı ve baştan başladı`
            : null,
          res.failed.length > 0
            ? `${res.failed.length} iş taşınamadı (${res.failed[0]?.reason ?? 'bilinmeyen hata'})`
            : null,
        ].filter(Boolean);
        setNotice(parts.join(' · '));
      }
      void fetchJobs();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
      onRefresh();
    } finally {
      setPending(null);
    }
  };

  const startSlot = (
    machine: ColabMachineOption,
    options: { slotId?: string; add?: boolean; account: string }
  ) => {
    setAdding(false);
    setReplaceConfirm(null);
    setExpanded(null);
    void run(`start:${options.slotId ?? 'new'}`, async () => {
      const client = await getAgentsClient();
      return client.colabWorkStart({
        gpu: machine.id,
        account: options.account,
        ...(options.slotId ? { slotId: options.slotId } : {}),
        ...(options.add ? { add: true } : {}),
      });
    });
  };

  const renderMachinePicker = (
    onPick: (machine: ColabMachineOption) => void,
    currentId: ColabGpuTierDto | null,
    confirmKeyPrefix: string | null
  ) => (
    <div className="flex max-h-[150px] flex-col overflow-y-auto border-t border-foreground/10">
      {(['gpu', 'tpu', 'cpu'] as const).map((group) => (
        <div key={group} className="flex flex-col">
          <div className="bg-foreground/[0.03] px-2.5 py-1 text-[10px] tracking-wide text-foreground-muted uppercase">
            {MACHINE_GROUP_LABELS[group]}
          </div>
          {COLAB_MACHINES.filter((m) => m.group === group).map((machine) => {
            const isCurrent = currentId === machine.id;
            const confirmKey = confirmKeyPrefix ? `${confirmKeyPrefix}:${machine.id}` : null;
            const confirming = confirmKey !== null && replaceConfirm === confirmKey;
            const rate = measured[machine.id];
            return (
              <button
                key={machine.id}
                type="button"
                disabled={isLocked || isCurrent}
                onClick={() => {
                  if (confirmKey && !confirming) {
                    setReplaceConfirm(confirmKey);
                    return;
                  }
                  onPick(machine);
                }}
                className={`flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left transition-colors disabled:cursor-default disabled:opacity-60 ${
                  isCurrent
                    ? 'bg-foreground/[0.07]'
                    : confirming
                      ? 'bg-amber-500/10'
                      : 'hover:bg-foreground/[0.05]'
                }`}
              >
                <span className="flex size-3.5 shrink-0 items-center justify-center">
                  {isCurrent ? (
                    <Check className="size-3.5 text-foreground" aria-hidden="true" />
                  ) : null}
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-[11.5px] text-foreground">{machine.name}</span>
                  <span className="truncate text-[10px] text-foreground-muted">
                    {confirming
                      ? 'Bu alandaki makine kapanıp bu açılacak · onay için tekrar tıkla'
                      : machine.spec}
                  </span>
                </span>
                <span className="shrink-0 text-[11px] text-foreground-muted tabular-nums">
                  {rate !== undefined ? formatUnits(rate) : `≈${formatUnits(machine.approxRate)}`}
                </span>
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );

  const renderAccountPicker = (value: string, onChange: (id: string) => void) =>
    multiAccount ? (
      <div className="mx-2 mt-1.5 flex rounded-md border border-foreground/10 bg-foreground/[0.05] p-0.5 text-[10.5px]">
        {accounts.map((account) => (
          <button
            key={account.id}
            type="button"
            disabled={isLocked}
            onClick={() => onChange(account.id)}
            className={`flex flex-1 cursor-pointer items-center justify-center gap-1 rounded px-1.5 py-0.5 transition disabled:cursor-default disabled:opacity-50 ${
              value === account.id
                ? 'bg-background font-medium text-foreground shadow-xs emdark:bg-foreground/15'
                : 'text-foreground-muted hover:text-foreground'
            }`}
          >
            <span className="truncate">{account.label}</span>
            {account.balanceUnits !== null && (
              <span className="text-foreground-muted tabular-nums">
                {formatUnits(account.balanceUnits)}
              </span>
            )}
          </button>
        ))}
      </div>
    ) : null;

  const renderSlot = (slot: ColabWorkSlotDto, index: number) => {
    const id = slotIdOf(slot);
    const working =
      slot.phase === 'starting' || slot.phase === 'stopping' || pending === `close:${id}`;
    const failed = slot.phase === 'error' && !slot.active;
    const isDefault = slot.active && id === defaultId;
    const running = runningCount(id);
    const isExpanded = expanded === id;
    const rate = slot.machine ? measured[slot.machine] : undefined;
    const option = slot.machine ? COLAB_MACHINES.find((m) => m.id === slot.machine) : undefined;
    const rateText =
      rate !== undefined
        ? `${formatUnits(rate)}/sa`
        : option
          ? `≈${formatUnits(option.approxRate)}/sa`
          : null;
    const detail = working
      ? slot.stageLabel || 'Hazırlanıyor…'
      : failed
        ? (slot.error ?? 'Açılamadı')
        : [
            slot.autoScaled
              ? 'Otomatik yedek · iş bitince 10 dk sonra kapanır'
              : isDefault
                ? 'Birincil · komutlar buraya gider'
                : 'İkincil · seçilince kullanılır',
            // Hesap adı başlıktan buraya indi; başlıkta kartın tam adı görünsün.
            multiAccount ? accountLabel(slot.account) : null,
            running > 0 ? `${running} iş çalışıyor` : null,
            rateText,
          ]
            .filter(Boolean)
            .join(' · ');
    const targets = moveTargetsFor(slot);
    return (
      <div key={id} className={index > 0 ? 'border-t border-foreground/10' : ''}>
        <div className="flex items-center gap-2 px-2.5 py-2">
          <button
            type="button"
            onClick={() => {
              setExpanded(isExpanded ? null : id);
              setReplaceConfirm(null);
            }}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
          >
            <span
              className={`size-1.5 shrink-0 rounded-full ${
                failed ? 'bg-rose-500' : slot.active ? 'bg-foreground/70' : 'bg-foreground/25'
              }`}
              aria-hidden="true"
            />
            <span className="flex min-w-0 flex-col">
              {/* Uzun adlar üç noktayla kesilmez, gerekirse alt satıra geçer. */}
              <span
                className="text-[11.5px] leading-snug font-medium break-words text-foreground"
                title={`Çalışma alanı ${index + 1} · ${slotTitle(slot)}`}
              >
                Çalışma alanı {index + 1} · {machineName(slot.machine)}
              </span>
              <span
                className={`line-clamp-2 text-[10.5px] leading-snug break-words ${failed ? 'text-rose-500 emdark:text-rose-300' : 'text-foreground-muted'}`}
                title={detail}
              >
                {detail}
              </span>
            </span>
          </button>
          {working ? (
            <Loader2
              className="size-3.5 shrink-0 animate-spin text-foreground-muted"
              aria-hidden="true"
            />
          ) : null}
          {slot.active && !working && renderPrimaryToggle(id, isDefault)}
          {slot.phase === 'starting' &&
            !slot.active &&
            pending !== `close:${id}` && (
              // Google kart vermeyince açılış sırada bekler; buradan durdurulur.
              <button
                type="button"
                onClick={() => void confirmClose(slot, false)}
                title="Beklemeyi durdur"
                className="shrink-0 cursor-pointer rounded p-0.5 text-foreground-muted hover:bg-foreground/[0.08] hover:text-foreground"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            )}
          {failed && !working && (
            <>
              <button
                type="button"
                disabled={isLocked || !slot.machine}
                onClick={() => {
                  const machine = COLAB_MACHINES.find((m) => m.id === slot.machine);
                  if (machine) startSlot(machine, { slotId: id, account: slot.account ?? 'ana' });
                }}
                title="Tekrar dene"
                className="shrink-0 cursor-pointer rounded p-0.5 text-foreground-muted hover:bg-foreground/[0.08] hover:text-foreground disabled:opacity-50"
              >
                <RefreshCw className="size-3" aria-hidden="true" />
              </button>
              <button
                type="button"
                disabled={isLocked}
                onClick={() =>
                  void run(`dismiss:${id}`, async () => {
                    const client = await getAgentsClient();
                    return client.colabWorkDismiss({ slotId: id });
                  })
                }
                title="Listeden kaldır"
                className="shrink-0 cursor-pointer rounded p-0.5 text-foreground-muted hover:bg-foreground/[0.08] hover:text-foreground disabled:opacity-50"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </>
          )}
          {slot.active && !working && (
            <button
              type="button"
              disabled={isLocked}
              onClick={() => startClose(slot)}
              title="Bu çalışma alanını kapat"
              className={`shrink-0 cursor-pointer rounded p-0.5 hover:bg-foreground/[0.08] hover:text-foreground disabled:opacity-50 ${
                closing === id ? 'text-rose-400' : 'text-foreground-muted'
              }`}
            >
              <Power className="size-3" aria-hidden="true" />
            </button>
          )}
          <ChevronDown
            className={`size-3.5 shrink-0 text-foreground-muted transition-transform ${isExpanded ? 'rotate-180' : ''}`}
            aria-hidden="true"
          />
        </div>

        {closing === id && (
          <div className="flex flex-col gap-1.5 border-t border-foreground/10 bg-rose-500/[0.06] px-2.5 py-2 text-[10.5px] text-foreground">
            <span>
              {slotTitle(slot)} kapatılsın mı?
              {running > 0 ? ` Üzerinde ${running} iş çalışıyor.` : ''}
            </span>
            {running > 0 && targets.length > 0 && (
              <label className="flex items-center gap-1.5">
                <span className="shrink-0 text-foreground-muted">İşleri taşı:</span>
                <select
                  value={moveTarget}
                  onChange={(e) => setMoveTarget(e.target.value)}
                  className="min-w-0 flex-1 rounded border border-foreground/15 bg-background px-1 py-0.5 text-[10.5px]"
                >
                  {targets.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {running > 0 && (
              <span className="text-foreground-muted">
                {targets.length > 0
                  ? 'Taşınan işler yeni alanda baştan başlar.'
                  : 'Taşınacak başka açık alan yok; işler durur.'}
              </span>
            )}
            <div className="flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setClosing(null)}
                className="cursor-pointer rounded px-1.5 py-0.5 text-foreground-muted hover:bg-foreground/[0.08] hover:text-foreground"
              >
                Vazgeç
              </button>
              {running > 0 && targets.length > 0 && (
                <button
                  type="button"
                  disabled={isLocked || !moveTarget}
                  onClick={() => void confirmClose(slot, true)}
                  className="cursor-pointer rounded border border-foreground/20 bg-foreground/[0.08] px-1.5 py-0.5 font-medium text-foreground hover:bg-foreground/[0.14]"
                >
                  Taşı ve kapat
                </button>
              )}
              <button
                type="button"
                disabled={isLocked}
                onClick={() => void confirmClose(slot, false)}
                className="cursor-pointer rounded border border-rose-500/30 bg-rose-500/10 px-1.5 py-0.5 font-medium text-rose-600 hover:bg-rose-500/20 emdark:text-rose-300"
              >
                {running > 0 ? 'İşleri durdur, kapat' : 'Eminim, kapat'}
              </button>
            </div>
          </div>
        )}

        {isExpanded && (
          <div className="flex flex-col bg-foreground/[0.02]">
            {slot.active && jobsOf(id).length > 0 && (
              <div className="flex flex-col gap-0.5 border-t border-foreground/10 px-2.5 py-1.5">
                {jobsOf(id).map((job) => (
                  <div key={job.jobId} className="flex items-center gap-1.5 text-[10.5px]">
                    <span className="min-w-0 flex-1 truncate text-foreground" title={job.jobId}>
                      {job.name}
                      {job.movedFrom ? (
                        <span className="text-foreground-muted">
                          {' '}
                          · {job.movedFrom} alanından taşındı
                        </span>
                      ) : null}
                    </span>
                    <span
                      className={`shrink-0 ${
                        job.status === 'running'
                          ? 'text-sky-600 emdark:text-sky-300'
                          : job.status === 'failed'
                            ? 'text-rose-500 emdark:text-rose-300'
                            : 'text-foreground-muted'
                      }`}
                    >
                      {jobStatusLabel(job.status)}
                    </span>
                  </div>
                ))}
              </div>
            )}
            <div className="px-2.5 pt-1.5 text-[10px] text-foreground-muted">
              {slot.active ? 'Bu alanın makinesini değiştir' : 'Makine seç'}
            </div>
            {renderMachinePicker(
              (machine) => startSlot(machine, { slotId: id, account: slot.account ?? 'ana' }),
              slot.active ? (slot.machine ?? null) : null,
              slot.active ? id : null
            )}
          </div>
        )}
      </div>
    );
  };

  /** Birincil alan rozeti ya da ikincil alanı birincil yapan düğme. */
  const renderPrimaryToggle = (id: string, isPrimary: boolean) =>
    isPrimary ? (
      <span
        title="Komutlar kendiliğinden bu alana gider"
        className="shrink-0 rounded-full border border-foreground/20 bg-foreground/[0.1] px-1.5 py-px text-[9.5px] font-medium text-foreground"
      >
        Birincil
      </span>
    ) : (
      <button
        type="button"
        disabled={isLocked}
        onClick={() =>
          void run(`default:${id}`, async () => {
            const client = await getAgentsClient();
            return client.colabWorkSetDefault({ slotId: id });
          })
        }
        title="Komutlar bundan sonra kendiliğinden bu alana gitsin"
        className="shrink-0 cursor-pointer rounded-full border border-foreground/15 px-1.5 py-px text-[9.5px] text-foreground-muted hover:bg-foreground/[0.08] hover:text-foreground disabled:cursor-default disabled:opacity-50"
      >
        {pending === `default:${id}` ? (
          <Loader2 className="size-2.5 animate-spin" aria-hidden="true" />
        ) : (
          'Birincil yap'
        )}
      </button>
    );

  /** Ortak kullanılan yapay zekâ makinesi: çalışma alanı listesinde de görünür. */
  const renderMainRow = () => {
    const isPrimary = defaultId === MAIN_WORKSPACE_ID;
    const running = runningCount(MAIN_WORKSPACE_ID);
    const detail = [
      isPrimary ? 'Birincil · komutlar buraya gider' : 'İkincil · seçilince kullanılır',
      'yapay zekâ ile ortak',
      running > 0 ? `${running} iş çalışıyor` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    return (
      <div key={MAIN_WORKSPACE_ID} className="flex items-center gap-2 px-2.5 py-2">
        <span className="size-1.5 shrink-0 rounded-full bg-foreground/70" aria-hidden="true" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-[11.5px] leading-snug font-medium break-words text-foreground">
            {mainLabel}
          </span>
          <span className="line-clamp-2 text-[10.5px] leading-snug break-words text-foreground-muted">
            {detail}
          </span>
        </span>
        {renderPrimaryToggle(MAIN_WORKSPACE_ID, isPrimary)}
        <button
          type="button"
          disabled={isLocked}
          onClick={() =>
            void run('share:off', async () => {
              const client = await getAgentsClient();
              return client.colabWorkShareMain({ shared: false });
            })
          }
          title="Ortak kullanımı bırak: makine yalnız yapay zekâ için kalır (kapanmaz)"
          className="shrink-0 cursor-pointer rounded p-0.5 text-foreground-muted hover:bg-foreground/[0.08] hover:text-foreground disabled:opacity-50"
        >
          {pending === 'share:off' ? (
            <Loader2 className="size-3 animate-spin" aria-hidden="true" />
          ) : (
            <X className="size-3" aria-hidden="true" />
          )}
        </button>
      </div>
    );
  };

  const allJobs = jobs.flatMap((w) =>
    w.jobs.filter((j) => j.status === 'running').map((j) => ({ ...j, where: w.label }))
  );

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2 px-0.5 text-[10px] tracking-wide text-foreground-muted uppercase">
        <span>Çalışma alanları</span>
        <span className="tracking-normal normal-case">Komutlar birincile gider</span>
      </div>
      <div className="flex flex-col overflow-hidden rounded-lg border border-foreground/10">
        {slots.length === 0 && !showMainRow && !adding && (
          <div className="px-2.5 py-2 text-[10.5px] text-foreground-muted">
            Çalışma alanı yok · komutlar yapay zekâ makinesinde çalışır
          </div>
        )}
        {slots.map(renderSlot)}
        {showMainRow && (
          <div className={slots.length > 0 ? 'border-t border-foreground/10' : ''}>
            {renderMainRow()}
          </div>
        )}
        <div
          className={
            slots.length > 0 || showMainRow || adding ? 'border-t border-foreground/10' : ''
          }
        >
          <button
            type="button"
            disabled={isLocked && !adding}
            onClick={() => {
              setAdding((v) => !v);
              setExpanded(null);
            }}
            className="flex w-full cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-left text-[11px] text-foreground-muted hover:bg-foreground/[0.05] hover:text-foreground disabled:cursor-default disabled:opacity-50"
          >
            {pending === 'start:new' ? (
              <Loader2 className="size-3 animate-spin" aria-hidden="true" />
            ) : (
              <Plus className="size-3" aria-hidden="true" />
            )}
            {slots.some((s) => s.active) ? 'Başka çalışma alanı ekle' : 'Çalışma alanı aç'}
          </button>
          {adding && (
            <div className="flex flex-col bg-foreground/[0.02]">
              {renderAccountPicker(addAccount, setAddAccount)}
              {renderMachinePicker(
                (machine) => startSlot(machine, { add: true, account: addAccount }),
                null,
                null
              )}
            </div>
          )}
        </div>
      </div>

      {notice && (
        <div className="flex items-start gap-1.5 rounded-lg border border-sky-500/25 bg-sky-500/10 px-2.5 py-1.5 text-[10.5px] text-sky-700 emdark:border-sky-400/20 emdark:text-sky-200">
          <span className="min-w-0 flex-1">{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="shrink-0 cursor-pointer opacity-70 hover:opacity-100"
            aria-label="Kapat"
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        </div>
      )}

      {allJobs.length > 0 && (
        <div className="flex flex-col gap-0.5 rounded-lg border border-foreground/10 bg-foreground/[0.03] px-2.5 py-1.5">
          <span className="text-[10px] tracking-wide text-foreground-muted uppercase">
            Çalışan işler
          </span>
          {allJobs.map((job) => (
            <div
              key={`${job.where}:${job.jobId}`}
              className="flex items-center gap-1.5 text-[10.5px]"
            >
              <span className="min-w-0 flex-1 truncate text-foreground" title={job.jobId}>
                {job.name}
              </span>
              <span className="shrink-0 truncate text-foreground-muted">{job.where}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const IDLE_CHOICES = [30, 60, 120, 240, 480, 720] as const;

function idleLabel(minutes: number): string {
  if (minutes < 60) return `${minutes} dk`;
  const hours = minutes / 60;
  return Number.isInteger(hours) ? `${hours} saat` : `${formatUnits(hours)} saat`;
}

/** Boşta kalınca kapanma süreleri: çalışma makineleri ve yapay zekâ için ayrı ayrı. */
export function ColabIdleSettings({
  status,
  locked,
  onStatus,
}: {
  status: ColabQwenStatusDto;
  locked: boolean;
  onStatus: (next: ColabQwenStatusDto) => void;
}) {
  const [saving, setSaving] = useState<'compute' | 'ai' | null>(null);
  const save = async (kind: 'compute' | 'ai', minutes: number) => {
    setSaving(kind);
    try {
      const client = await getAgentsClient();
      onStatus(
        await client.colabComputeConfig(
          kind === 'compute'
            ? { computeIdleTimeoutMinutes: minutes }
            : { aiIdleTimeoutMinutes: minutes }
        )
      );
    } catch (error) {
      console.warn('[ColabIdleSettings] kaydedilemedi:', error);
    } finally {
      setSaving(null);
    }
  };
  const row = (kind: 'compute' | 'ai', label: string, value: number) => {
    const choices = IDLE_CHOICES.includes(value as (typeof IDLE_CHOICES)[number])
      ? IDLE_CHOICES
      : [...IDLE_CHOICES, value].sort((a, b) => a - b);
    return (
      <label className="flex items-center justify-between gap-2 text-[10.5px]">
        <span className="text-foreground-muted">{label}</span>
        <span className="flex items-center gap-1">
          {saving === kind && <Loader2 className="size-3 animate-spin" aria-hidden="true" />}
          <select
            value={value}
            disabled={locked || saving !== null}
            onChange={(e) => void save(kind, Number(e.target.value))}
            className="rounded border border-foreground/15 bg-background px-1 py-0.5 text-[10.5px] text-foreground disabled:opacity-60"
          >
            {choices.map((m) => (
              <option key={m} value={m}>
                {idleLabel(m)}
              </option>
            ))}
          </select>
        </span>
      </label>
    );
  };
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-foreground/10 bg-foreground/[0.03] px-2.5 py-1.5">
      <span className="text-[10px] tracking-wide text-foreground-muted uppercase">
        Boşta kalınca kapan
      </span>
      {row('compute', 'Çalışma makineleri', status.computeIdleTimeoutMinutes)}
      {row('ai', 'Yapay zekâ', status.aiIdleTimeoutMinutes)}
    </div>
  );
}
