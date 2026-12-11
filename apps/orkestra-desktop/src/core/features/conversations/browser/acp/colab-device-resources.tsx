import { ChevronDown, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import type { ColabHardwareInfoDto } from '@core/features/agents/api/contract';

export interface ColabDeviceResourceItem {
  id: string;
  label: string;
  badge?: string | null;
  hardware: ColabHardwareInfoDto | null;
}

export interface ResourceMetricRow {
  key: 'vram' | 'ram' | 'disk';
  label: string;
  totalGb: number | null;
  usedGb: number | null;
  freeGb: number | null;
  percent: number | null;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function formatResourceGb(gb: number): string {
  return round1(gb).toLocaleString('tr-TR', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 1,
  });
}

/**
 * Bir cihazın donanım bilgisinden arayüzde gösterilecek VRAM, RAM ve SSD satırlarını üretir.
 * Kullanılan ve kalan değerler toplamı aşmayacak biçimde dengelenir.
 */
export function buildDeviceResourceMetrics(
  hardware: ColabHardwareInfoDto | null | undefined
): ResourceMetricRow[] {
  if (!hardware) return [];
  const rows: ResourceMetricRow[] = [];

  if (hardware.vramTotalMb !== null && hardware.vramTotalMb > 0) {
    const totalGb = round1(hardware.vramTotalMb / 1024);
    const usedGb =
      hardware.vramUsedMb !== null && hardware.vramUsedMb >= 0
        ? Math.min(totalGb, round1(hardware.vramUsedMb / 1024))
        : null;
    const freeGb = usedGb !== null ? Math.max(0, round1(totalGb - usedGb)) : null;
    const percent =
      usedGb !== null && totalGb > 0
        ? Math.min(100, Math.max(0, Math.round((usedGb / totalGb) * 100)))
        : null;
    rows.push({ key: 'vram', label: 'VRAM', totalGb, usedGb, freeGb, percent });
  }

  if (hardware.ramGb !== null && hardware.ramGb > 0) {
    const totalGb = round1(hardware.ramGb);
    const hasUsed =
      hardware.ramUsedGb !== null && hardware.ramUsedGb !== undefined && hardware.ramUsedGb >= 0;
    const hasFree =
      hardware.ramFreeGb !== null && hardware.ramFreeGb !== undefined && hardware.ramFreeGb >= 0;
    const freeGb = hasFree
      ? Math.min(totalGb, round1(hardware.ramFreeGb!))
      : hasUsed
        ? Math.max(0, round1(totalGb - Math.min(totalGb, round1(hardware.ramUsedGb!))))
        : null;
    const usedGb = hasUsed
      ? Math.min(totalGb, round1(hardware.ramUsedGb!))
      : freeGb !== null
        ? Math.max(0, round1(totalGb - freeGb))
        : null;
    const percent =
      usedGb !== null && totalGb > 0
        ? Math.min(100, Math.max(0, Math.round((usedGb / totalGb) * 100)))
        : null;
    rows.push({ key: 'ram', label: 'RAM', totalGb, usedGb, freeGb, percent });
  }

  if (
    hardware.diskTotalGb !== null &&
    hardware.diskTotalGb !== undefined &&
    hardware.diskTotalGb > 0
  ) {
    const totalGb = round1(hardware.diskTotalGb);
    const hasUsed =
      hardware.diskUsedGb !== null && hardware.diskUsedGb !== undefined && hardware.diskUsedGb >= 0;
    const hasFree =
      hardware.diskFreeGb !== null && hardware.diskFreeGb !== undefined && hardware.diskFreeGb >= 0;
    const usedGb = hasUsed
      ? Math.min(totalGb, round1(hardware.diskUsedGb!))
      : hasFree
        ? Math.max(0, round1(totalGb - Math.min(totalGb, round1(hardware.diskFreeGb!))))
        : null;
    const freeGb = hasFree
      ? Math.min(totalGb, round1(hardware.diskFreeGb!))
      : usedGb !== null
        ? Math.max(0, round1(totalGb - usedGb))
        : null;
    const percent =
      usedGb !== null && totalGb > 0
        ? Math.min(100, Math.max(0, Math.round((usedGb / totalGb) * 100)))
        : null;
    rows.push({ key: 'disk', label: 'SSD', totalGb, usedGb, freeGb, percent });
  } else {
    rows.push({
      key: 'disk',
      label: 'SSD',
      totalGb: null,
      usedGb: null,
      freeGb: null,
      percent: null,
    });
  }

  return rows;
}

function barFillClass(percent: number | null): string {
  if (percent === null) return 'bg-foreground/20';
  if (percent >= 90) return 'bg-rose-500/85 emdark:bg-rose-400/85';
  if (percent >= 70) return 'bg-amber-500/85 emdark:bg-amber-400/85';
  return 'bg-sky-500/80 emdark:bg-sky-400/80';
}

export function ColabDeviceResources({
  devices,
  refreshing,
  onRefresh,
}: {
  devices: readonly ColabDeviceResourceItem[];
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const [expanded, setExpanded] = useState(true);

  if (devices.length === 0) return null;

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2 px-0.5 text-[10px] tracking-wide text-foreground-muted uppercase">
        <span>Cihaz kaynakları</span>
        <span className="flex items-center gap-1 tracking-normal normal-case">
          <button
            type="button"
            disabled={refreshing}
            onClick={onRefresh}
            title="Anlık RAM, VRAM ve SSD verilerini şimdi yenile"
            className="flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-[10px] text-foreground-muted hover:bg-foreground/[0.08] hover:text-foreground disabled:cursor-default disabled:opacity-60"
          >
            <RefreshCw
              className={`size-2.5 ${refreshing ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>Anlık</span>
          </button>
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            title={expanded ? 'Kaynak bölümünü gizle' : 'Kaynak bölümünü göster'}
            aria-label={expanded ? 'Kaynak bölümünü gizle' : 'Kaynak bölümünü göster'}
            className="cursor-pointer rounded p-0.5 text-foreground-muted hover:bg-foreground/[0.08] hover:text-foreground"
          >
            <ChevronDown
              className={`size-3 transition-transform ${expanded ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          </button>
        </span>
      </div>

      {expanded && (
        <div className="flex flex-col overflow-hidden rounded-lg border border-foreground/10 bg-foreground/[0.03]">
          {devices.map((device, index) => {
            const metrics = buildDeviceResourceMetrics(device.hardware);
            const cpuText =
              device.hardware?.cpuCores !== null && device.hardware?.cpuCores !== undefined
                ? `${device.hardware.cpuCores} çekirdek`
                : null;
            const gpuUtilText =
              device.hardware?.gpuUtilPct !== null && device.hardware?.gpuUtilPct !== undefined
                ? `GPU %${device.hardware.gpuUtilPct}`
                : null;
            const metaText = [cpuText, gpuUtilText].filter(Boolean).join(' · ');

            return (
              <div
                key={device.id}
                className={`flex flex-col gap-1.5 px-2.5 py-2 ${
                  index > 0 ? 'border-t border-foreground/10' : ''
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span
                      className="size-1.5 shrink-0 rounded-full bg-foreground/70"
                      aria-hidden="true"
                    />
                    <span className="truncate text-[11px] font-medium text-foreground">
                      {device.label}
                    </span>
                    {device.badge && (
                      <span className="shrink-0 rounded-full border border-foreground/15 px-1.5 py-px text-[9.5px] font-normal text-foreground-muted">
                        {device.badge}
                      </span>
                    )}
                  </span>
                  {metaText && (
                    <span className="shrink-0 text-[10px] text-foreground-muted tabular-nums">
                      {metaText}
                    </span>
                  )}
                </div>

                {metrics.length === 0 ? (
                  <div className="text-[10.5px] text-foreground-muted">
                    {refreshing ? 'Kaynak verileri okunuyor…' : 'Henüz kaynak verisi alınamadı'}
                  </div>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {metrics.map((metric) => (
                      <div key={metric.key} className="flex flex-col gap-0.5">
                        <div className="flex items-baseline justify-between gap-2 text-[10.5px] tabular-nums">
                          <span className="flex min-w-0 items-baseline gap-1.5">
                            <span className="w-8 shrink-0 text-[10px] font-medium text-foreground-muted">
                              {metric.label}
                            </span>
                            <span className="truncate font-medium text-foreground">
                              {metric.totalGb === null
                                ? refreshing
                                  ? 'Ölçülüyor…'
                                  : '—'
                                : metric.usedGb !== null
                                  ? `${formatResourceGb(metric.usedGb)} / ${formatResourceGb(metric.totalGb)} GB`
                                  : `${formatResourceGb(metric.totalGb)} GB`}
                            </span>
                          </span>
                          <span className="shrink-0 text-[10px] text-foreground-muted">
                            {metric.freeGb !== null
                              ? `${formatResourceGb(metric.freeGb)} GB boş`
                              : metric.totalGb !== null
                                ? refreshing
                                  ? 'ölçülüyor…'
                                  : ''
                                : ''}
                          </span>
                        </div>
                        {metric.totalGb !== null && (
                          <div
                            className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/[0.08]"
                            title={
                              metric.percent !== null
                                ? `${metric.label}: %${metric.percent} dolu`
                                : undefined
                            }
                          >
                            <div
                              className={`h-full rounded-full transition-[width] duration-300 ${barFillClass(metric.percent)}`}
                              style={{ width: `${metric.percent ?? 0}%` }}
                            />
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
