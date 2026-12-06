import {
  GOOGLE_FEATURED_20_SLUGS,
  SKILL_GROUP_META,
  type CatalogSkill,
  type SkillGroup,
  type SkillTelemetrySnapshot,
} from '@orkestra/core/primitives/skills/api';
import { Badge, Button } from '@orkestra/ui/react/primitives';
import {
  Download,
  ExternalLink,
  FolderGit2,
  Grid2x2,
  Loader2,
  Play,
  Plus,
  Sparkles,
} from 'lucide-react';
import React, { useCallback, useMemo, useState } from 'react';
import { SkillGraph } from './SkillGraph';
import { SkillIconRenderer } from './SkillIconRenderer';
import { SkillTelemetryStrip } from './SkillTelemetryStrip';

export interface SkillsStudioTabProps {
  skills: CatalogSkill[];
  telemetry: SkillTelemetrySnapshot;
  isInstallingId?: string | null;
  isInstallingStarterPack?: boolean;
  onSelectSkillDetail: (skill: CatalogSkill) => void;
  onInstallSkill: (skill: CatalogSkill) => Promise<boolean>;
  onDispatchSkill: (skill: CatalogSkill) => Promise<void>;
  onInstallStarterPack: () => Promise<void>;
  onClearTelemetry: () => Promise<void>;
  onOpenCatalogTab: () => void;
  onOpenImportTab: () => void;
}

type StreamFilter = 'featured' | 'installed' | 'google';

const FEATURED_SLUG_SET = new Set<string>(GOOGLE_FEATURED_20_SLUGS);

function resolveGroup(skill: CatalogSkill): SkillGroup {
  if (skill.group && skill.group in SKILL_GROUP_META) {
    return skill.group;
  }
  return 'other';
}

function isFeaturedSkill(skill: CatalogSkill): boolean {
  return Boolean(
    skill.featured ||
    FEATURED_SLUG_SET.has(skill.id) ||
    (skill.catalogSkillId ? FEATURED_SLUG_SET.has(skill.catalogSkillId) : false)
  );
}

export const SkillsStudioTab: React.FC<SkillsStudioTabProps> = ({
  skills,
  telemetry,
  isInstallingId = null,
  isInstallingStarterPack = false,
  onSelectSkillDetail,
  onInstallSkill,
  onDispatchSkill,
  onInstallStarterPack,
  onClearTelemetry,
  onOpenCatalogTab,
  onOpenImportTab,
}) => {
  const [streamFilter, setStreamFilter] = useState<StreamFilter>('featured');
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);
  const [dispatchingId, setDispatchingId] = useState<string | null>(null);

  const callsBySkillId = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of telemetry.dispatches) {
      map.set(item.skillId, (map.get(item.skillId) ?? 0) + item.calls);
    }
    return map;
  }, [telemetry.dispatches]);

  const stats = useMemo(() => {
    let installedCount = 0;
    let googleCount = 0;
    let featuredCount = 0;

    for (const skill of skills) {
      if (skill.installed) installedCount += 1;
      if (skill.source === 'google') googleCount += 1;
      if (isFeaturedSkill(skill)) featuredCount += 1;
    }

    return { installedCount, googleCount, featuredCount };
  }, [skills]);

  const streamSkills = useMemo(() => {
    let list: CatalogSkill[];
    if (streamFilter === 'featured') {
      list = skills.filter(isFeaturedSkill);
      if (list.length === 0) {
        list = skills.slice(0, 20);
      }
    } else if (streamFilter === 'installed') {
      list = skills.filter((skill) => skill.installed);
    } else {
      list = skills.filter((skill) => skill.source === 'google');
    }

    return [...list].sort((a, b) => {
      if (streamFilter === 'featured') {
        const aRank = a.featuredRank ?? Number.MAX_SAFE_INTEGER;
        const bRank = b.featuredRank ?? Number.MAX_SAFE_INTEGER;
        if (aRank !== bRank) return aRank - bRank;
      }
      const aCalls = callsBySkillId.get(a.id) ?? 0;
      const bCalls = callsBySkillId.get(b.id) ?? 0;
      if (aCalls !== bCalls) return bCalls - aCalls;
      if (a.installed !== b.installed) return a.installed ? -1 : 1;
      return a.displayName.localeCompare(b.displayName);
    });
  }, [callsBySkillId, skills, streamFilter]);

  const selectedSkill = useMemo(() => {
    if (selectedSkillId) {
      const match = skills.find(
        (skill) => skill.id === selectedSkillId || skill.installId === selectedSkillId
      );
      if (match) return match;
    }
    return streamSkills[0] ?? skills[0] ?? null;
  }, [selectedSkillId, skills, streamSkills]);

  const effectiveSelectedId = selectedSkill?.id ?? null;

  const handleDispatch = useCallback(
    async (skill: CatalogSkill) => {
      setSelectedSkillId(skill.id);
      setDispatchingId(skill.id);
      try {
        await onDispatchSkill(skill);
      } finally {
        setDispatchingId((current) => (current === skill.id ? null : current));
      }
    },
    [onDispatchSkill]
  );

  const handleSelectById = useCallback(
    (skillId: string) => {
      const match = skills.find((skill) => skill.id === skillId || skill.installId === skillId);
      if (match) {
        setSelectedSkillId(match.id);
      }
    },
    [skills]
  );

  const selectedGroupMeta = selectedSkill
    ? SKILL_GROUP_META[resolveGroup(selectedSkill)]
    : SKILL_GROUP_META.other;

  return (
    <div className="flex flex-col gap-4">
      {/* Top Studio Header Band */}
      <div className="bg-muted/30 flex flex-col gap-3 rounded-xl border border-border p-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Sparkles className="size-4 shrink-0 text-foreground" />
            <h2 className="text-base font-semibold tracking-tight text-foreground">
              Official Agent Skills
            </h2>
            <Badge variant="outline" tone="neutral" className="font-mono text-[11px]">
              google/skills
            </Badge>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background px-2 py-0.5 font-mono text-[10px] font-semibold text-foreground">
              <span className="relative flex size-2">
                <span
                  className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-75"
                  style={{ backgroundColor: SKILL_GROUP_META.data.color }}
                />
                <span
                  className="relative inline-flex size-2 rounded-full"
                  style={{ backgroundColor: SKILL_GROUP_META.data.color }}
                />
              </span>
              LIVE
            </span>
          </div>

          <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-xs">
            <span className="inline-flex items-center gap-1.5 rounded-md border border-border/80 bg-background/70 px-2 py-0.5">
              <span className="font-mono font-semibold text-foreground">
                {stats.installedCount}
              </span>
              <span>Installed</span>
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-md border border-border/80 bg-background/70 px-2 py-0.5">
              <span className="font-mono font-semibold text-foreground">
                {stats.googleCount >= 226 ? `${stats.googleCount}+` : '226+'}
              </span>
              <span>Google</span>
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-md border border-border/80 bg-background/70 px-2 py-0.5">
              <span className="font-mono font-semibold text-foreground">
                {stats.featuredCount > 0 ? stats.featuredCount : 20}
              </span>
              <span>Featured</span>
            </span>
            {telemetry.activeCount > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-border/80 bg-background/70 px-2 py-0.5">
                <span
                  className="size-1.5 rounded-full"
                  style={{ backgroundColor: SKILL_GROUP_META.gemini.color }}
                />
                <span className="font-mono font-semibold text-foreground">
                  {telemetry.activeCount}
                </span>
                <span>Active</span>
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            size="sm"
            disabled={isInstallingStarterPack}
            onClick={() => void onInstallStarterPack()}
          >
            {isInstallingStarterPack ? (
              <Loader2 className="mr-1.5 size-3.5 animate-spin" />
            ) : (
              <Download className="mr-1.5 size-3.5" />
            )}
            Install Starter Pack (20)
          </Button>
          <Button variant="secondary" size="sm" onClick={onOpenCatalogTab}>
            <Grid2x2 className="mr-1.5 size-3.5" />
            Browse All 226+
          </Button>
          <Button variant="secondary" size="sm" onClick={onOpenImportTab}>
            <FolderGit2 className="mr-1.5 size-3.5" />
            Import Repo
          </Button>
        </div>
      </div>

      {/* Middle 2-column Workspace: Skill Stream + Skill Graph */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        {/* Left 5 cols: Skill Stream */}
        <section className="bg-muted/30 flex flex-col overflow-hidden rounded-xl border border-border xl:col-span-5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/80 bg-background/60 px-3.5 py-2.5">
            <h3 className="text-xs font-semibold tracking-tight text-foreground">Skill Stream</h3>
            <div className="flex items-center gap-1 rounded-lg border border-border bg-background p-0.5">
              {(
                [
                  { id: 'featured', label: `Featured ${stats.featuredCount || 20}` },
                  { id: 'installed', label: `Installed (${stats.installedCount})` },
                  { id: 'google', label: `Google (${stats.googleCount})` },
                ] as const
              ).map((tab) => {
                const active = streamFilter === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setStreamFilter(tab.id)}
                    className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                      active
                        ? 'bg-muted text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex max-h-[480px] min-h-[340px] flex-1 flex-col divide-y divide-border/60 overflow-y-auto">
            {streamSkills.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center px-4 py-10 text-center">
                <p className="text-xs font-medium text-foreground/80">
                  No skills match this filter
                </p>
                <p className="text-muted-foreground mt-1 text-[11px]">
                  {streamFilter === 'installed'
                    ? 'Install the Starter Pack (20) or pick skills from the catalog.'
                    : 'Refresh the catalog or import a repository to populate skills.'}
                </p>
              </div>
            ) : (
              streamSkills.map((skill) => {
                const group = resolveGroup(skill);
                const meta = SKILL_GROUP_META[group];
                const calls = callsBySkillId.get(skill.id) ?? 0;
                const isSelected = skill.id === effectiveSelectedId;
                const isInstalling = isInstallingId === skill.id;
                const isDispatching = dispatchingId === skill.id;

                return (
                  <div
                    key={skill.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedSkillId(skill.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedSkillId(skill.id);
                      }
                    }}
                    className={`group flex cursor-pointer items-center gap-2.5 px-3 py-2.5 transition-colors ${
                      isSelected ? 'bg-background' : 'hover:bg-background/60'
                    }`}
                    style={isSelected ? { boxShadow: `inset 2px 0 0 0 ${meta.color}` } : undefined}
                  >
                    <SkillIconRenderer skill={skill} size="sm" />

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-xs font-medium text-foreground">
                          {skill.displayName}
                        </span>
                        {skill.version && (
                          <span className="text-muted-foreground shrink-0 font-mono text-[10px]">
                            v{skill.version}
                          </span>
                        )}
                      </div>
                      <p className="text-muted-foreground mt-0.5 line-clamp-1 text-[11px]">
                        {skill.description}
                      </p>
                      <div className="mt-1 flex items-center gap-1.5">
                        <span
                          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[9px] font-semibold"
                          style={{
                            color: meta.color,
                            backgroundColor: `${meta.color}18`,
                          }}
                        >
                          {meta.shortLabel}
                        </span>
                        {calls > 0 && (
                          <span className="text-muted-foreground font-mono text-[10px]">
                            {calls} {calls === 1 ? 'call' : 'calls'}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        icon
                        aria-label={`View details for ${skill.displayName}`}
                        onClick={(e: React.MouseEvent<HTMLButtonElement>) => {
                          e.stopPropagation();
                          setSelectedSkillId(skill.id);
                          onSelectSkillDetail(skill);
                        }}
                      >
                        <ExternalLink className="text-muted-foreground size-3.5" />
                      </Button>

                      {skill.installed ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          className="h-7 px-2 text-[11px]"
                          disabled={isDispatching}
                          onClick={(e: React.MouseEvent<HTMLButtonElement>) => {
                            e.stopPropagation();
                            void handleDispatch(skill);
                          }}
                        >
                          {isDispatching ? (
                            <Loader2 className="mr-1 size-3 animate-spin" />
                          ) : (
                            <Play className="mr-1 size-3" />
                          )}
                          Dispatch
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="secondary"
                          icon
                          aria-label={`Install ${skill.displayName}`}
                          disabled={isInstalling}
                          onClick={(e: React.MouseEvent<HTMLButtonElement>) => {
                            e.stopPropagation();
                            setSelectedSkillId(skill.id);
                            void onInstallSkill(skill);
                          }}
                        >
                          {isInstalling ? (
                            <Loader2 className="size-3.5 animate-spin" />
                          ) : (
                            <Plus className="size-3.5" />
                          )}
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* Right 7 cols: Interactive Skill Graph + Selected Skill Summary Bar */}
        <div className="flex flex-col gap-3 xl:col-span-7">
          <SkillGraph
            skills={skills}
            telemetry={telemetry}
            selectedSkillId={effectiveSelectedId}
            onSelectSkill={(skill) => setSelectedSkillId(skill.id)}
            onOpenDetail={onSelectSkillDetail}
          />

          {selectedSkill && (
            <div className="bg-muted/30 flex flex-col gap-3 rounded-xl border border-border px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 items-center gap-3">
                <SkillIconRenderer skill={selectedSkill} size="sm" />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-sm font-semibold text-foreground">
                      {selectedSkill.displayName}
                    </span>
                    {selectedSkill.version && (
                      <span className="text-muted-foreground font-mono text-[11px]">
                        v{selectedSkill.version}
                      </span>
                    )}
                    <span
                      className="rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold"
                      style={{
                        color: selectedGroupMeta.color,
                        backgroundColor: `${selectedGroupMeta.color}18`,
                      }}
                    >
                      {selectedGroupMeta.shortLabel}
                    </span>
                    {selectedSkill.installed && (
                      <Badge variant="soft" tone="success" className="text-[10px]">
                        Installed
                      </Badge>
                    )}
                  </div>
                  <p className="text-muted-foreground mt-0.5 line-clamp-1 text-xs">
                    {selectedSkill.description}
                  </p>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => onSelectSkillDetail(selectedSkill)}
                >
                  Details
                </Button>
                {selectedSkill.installed ? (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={dispatchingId === selectedSkill.id}
                    onClick={() => void handleDispatch(selectedSkill)}
                  >
                    {dispatchingId === selectedSkill.id ? (
                      <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                    ) : (
                      <Play className="mr-1.5 size-3.5" />
                    )}
                    Dispatch
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={isInstallingId === selectedSkill.id}
                    onClick={() => void onInstallSkill(selectedSkill)}
                  >
                    {isInstallingId === selectedSkill.id ? (
                      <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                    ) : (
                      <Plus className="mr-1.5 size-3.5" />
                    )}
                    Install
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Bottom Full-width Live Telemetry Strip */}
      <SkillTelemetryStrip
        telemetry={telemetry}
        onClearTelemetry={onClearTelemetry}
        onSelectSkillById={handleSelectById}
      />
    </div>
  );
};
