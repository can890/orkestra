import {
  SKILL_GROUP_META,
  type SkillActivityStatus,
  type SkillGroup,
  type SkillTelemetrySnapshot,
} from '@orkestra/core/primitives/skills/api';
import { Badge, Button } from '@orkestra/ui/react/primitives';
import { Activity, BarChart3, Check, Copy, Terminal, Trash2, Zap } from 'lucide-react';
import React, { useCallback, useMemo, useState } from 'react';

export interface SkillTelemetryStripProps {
  telemetry: SkillTelemetrySnapshot;
  onClearTelemetry: () => Promise<void>;
  onSelectSkillById?: (skillId: string) => void;
}

const PRIMARY_LOAD_GROUPS: readonly SkillGroup[] = [
  'find',
  'gemini',
  'cloud',
  'data',
  'security',
  'ads',
  'devtools',
];

const NPX_QUICK_CMD = 'npx skills add google/skills';

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '--:--:--';
  return date.toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function getStatusBadgeProps(status: SkillActivityStatus): {
  label: string;
  tone: 'success' | 'info' | 'error';
} {
  if (status === 'active') return { label: 'AKTİF', tone: 'info' };
  if (status === 'error') return { label: 'HATA', tone: 'error' };
  return { label: 'TAMAM', tone: 'success' };
}

export const SkillTelemetryStrip: React.FC<SkillTelemetryStripProps> = ({
  telemetry,
  onClearTelemetry,
  onSelectSkillById,
}) => {
  const [copied, setCopied] = useState(false);
  const [isClearing, setIsClearing] = useState(false);

  const handleCopyCommand = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(NPX_QUICK_CMD);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  }, []);

  const handleClear = useCallback(async () => {
    setIsClearing(true);
    try {
      await onClearTelemetry();
    } finally {
      setIsClearing(false);
    }
  }, [onClearTelemetry]);

  const groupRows = useMemo(() => {
    const byGroup = new Map(telemetry.groupLoads.map((entry) => [entry.group, entry]));
    const rows = PRIMARY_LOAD_GROUPS.map((group) => {
      const entry = byGroup.get(group);
      const meta = SKILL_GROUP_META[group];
      return {
        group,
        shortLabel: meta.shortLabel,
        color: meta.color,
        calls: entry?.calls ?? 0,
        activeCount: entry?.activeCount ?? 0,
      };
    });

    const other = byGroup.get('other');
    if (other && other.calls > 0) {
      rows.push({
        group: 'other',
        shortLabel: SKILL_GROUP_META.other.shortLabel,
        color: SKILL_GROUP_META.other.color,
        calls: other.calls,
        activeCount: other.activeCount,
      });
    }

    return rows;
  }, [telemetry.groupLoads]);

  const maxGroupCalls = useMemo(
    () => Math.max(1, ...groupRows.map((row) => row.calls)),
    [groupRows]
  );

  const topDispatches = useMemo(() => telemetry.dispatches.slice(0, 6), [telemetry.dispatches]);

  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
      {/* 1. Çalışma Günlüğü */}
      <section className="bg-muted/30 flex flex-col rounded-xl border border-border">
        <div className="flex items-center justify-between gap-2 border-b border-border/80 px-3 py-2">
          <div className="flex items-center gap-1.5">
            <Activity className="text-muted-foreground size-3.5" />
            <h4 className="text-xs font-semibold tracking-tight text-foreground">
              Çalışma Günlüğü
            </h4>
            <Badge variant="outline" tone="neutral" className="font-mono text-[10px]">
              {telemetry.events.length}
            </Badge>
          </div>
          <Button
            size="sm"
            variant="ghost"
            className="text-muted-foreground h-6 px-2 text-[11px] hover:text-foreground"
            disabled={telemetry.events.length === 0 || isClearing}
            onClick={() => void handleClear()}
          >
            <Trash2 className="mr-1 size-3" />
            Temizle
          </Button>
        </div>

        <div className="flex max-h-48 min-h-36 flex-1 flex-col overflow-y-auto p-2">
          {telemetry.events.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center px-3 py-6 text-center">
              <p className="text-muted-foreground text-[11px] leading-relaxed">
                Henüz canlı kayıt yok — bir sohbette yetenek kullanıldığında veya yönlendirme
                yaptığında burada görünür.
              </p>
            </div>
          ) : (
            <ul className="space-y-1">
              {telemetry.events.slice(0, 24).map((event) => {
                const statusInfo = getStatusBadgeProps(event.status);
                const groupColor = SKILL_GROUP_META[event.group]?.color ?? '#64748B';

                return (
                  <li key={event.id}>
                    <button
                      type="button"
                      onClick={() => onSelectSkillById?.(event.skillId)}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[11px] transition-colors hover:bg-background/70"
                    >
                      <span className="text-muted-foreground shrink-0 font-mono text-[10px]">
                        {formatTime(event.timestamp)}
                      </span>
                      <span
                        className="size-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: groupColor }}
                      />
                      <span className="min-w-0 flex-1 truncate font-mono text-foreground">
                        {event.skillId}
                      </span>
                      <Badge
                        variant="soft"
                        tone={statusInfo.tone}
                        className="shrink-0 px-1.5 py-0 font-mono text-[10px]"
                      >
                        {statusInfo.label}
                      </Badge>
                      <span className="text-muted-foreground shrink-0 rounded bg-background/80 px-1.5 py-0.5 font-mono text-[10px]">
                        {event.trigger}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>

      {/* 2. Grup Yükü */}
      <section className="bg-muted/30 flex flex-col rounded-xl border border-border">
        <div className="flex items-center justify-between gap-2 border-b border-border/80 px-3 py-2">
          <div className="flex items-center gap-1.5">
            <BarChart3 className="text-muted-foreground size-3.5" />
            <h4 className="text-xs font-semibold tracking-tight text-foreground">Grup Yükü</h4>
          </div>
          <span className="text-muted-foreground font-mono text-[11px]">
            {telemetry.totalCalls} çağrı
          </span>
        </div>

        <div className="flex flex-1 flex-col justify-center gap-2 p-3">
          {groupRows.map((row) => {
            const pct =
              row.calls > 0 ? Math.max(8, Math.round((row.calls / maxGroupCalls) * 100)) : 0;

            return (
              <div key={row.group} className="flex items-center gap-2.5 text-[11px]">
                <span className="flex w-20 shrink-0 items-center gap-1.5 font-mono text-[10px] font-semibold text-foreground/85">
                  <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: row.color }}
                  />
                  {row.shortLabel}
                </span>

                <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-background/80">
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{
                      width: `${pct}%`,
                      backgroundColor: row.color,
                    }}
                  />
                </div>

                <span className="text-muted-foreground w-14 shrink-0 text-right font-mono text-[10px]">
                  {row.calls} çağrı
                </span>
              </div>
            );
          })}
        </div>
      </section>

      {/* 3. En Çok Kullanılanlar ve Hızlı CLI Kopyalama */}
      <section className="bg-muted/30 flex flex-col rounded-xl border border-border">
        <div className="flex items-center justify-between gap-2 border-b border-border/80 px-3 py-2">
          <div className="flex items-center gap-1.5">
            <Zap className="text-muted-foreground size-3.5" />
            <h4 className="text-xs font-semibold tracking-tight text-foreground">
              En Çok Kullanılanlar
            </h4>
          </div>
          <span className="text-muted-foreground font-mono text-[11px]">
            İlk {topDispatches.length}
          </span>
        </div>

        <div className="flex flex-1 flex-col justify-between gap-2 p-2.5">
          {topDispatches.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center px-2 py-4 text-center">
              <p className="text-xs font-medium text-foreground/80">Henüz çağrı yok</p>
              <p className="text-muted-foreground mt-1 text-[11px]">
                En sık kullanılan yetenekler çağrı sayısına göre burada sıralanır.
              </p>
            </div>
          ) : (
            <ul className="space-y-1">
              {topDispatches.map((entry, idx) => {
                const groupColor = SKILL_GROUP_META[entry.group]?.color ?? '#64748B';
                return (
                  <li key={entry.skillId}>
                    <button
                      type="button"
                      onClick={() => onSelectSkillById?.(entry.skillId)}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[11px] transition-colors hover:bg-background/70"
                    >
                      <span className="text-muted-foreground w-5 shrink-0 font-mono text-[10px] font-semibold">
                        #{idx + 1}
                      </span>
                      <span
                        className="size-2 shrink-0 rounded-full"
                        style={{ backgroundColor: groupColor }}
                      />
                      <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                        {entry.skillName}
                      </span>
                      {entry.version && (
                        <span className="text-muted-foreground shrink-0 font-mono text-[10px]">
                          v{entry.version}
                        </span>
                      )}
                      <span
                        className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold"
                        style={{
                          color: groupColor,
                          backgroundColor: `${groupColor}1A`,
                        }}
                      >
                        +{entry.calls}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          <div className="mt-1 flex items-center gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5">
            <Terminal className="text-muted-foreground size-3.5 shrink-0" />
            <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground">
              {NPX_QUICK_CMD}
            </code>
            <Button
              size="sm"
              variant="secondary"
              className="h-6 shrink-0 px-2 text-[11px]"
              onClick={() => void handleCopyCommand()}
            >
              {copied ? (
                <>
                  <Check className="mr-1 size-3" />
                  Kopyalandı
                </>
              ) : (
                <>
                  <Copy className="mr-1 size-3" />
                  Kopyala
                </>
              )}
            </Button>
          </div>
        </div>
      </section>
    </div>
  );
};
