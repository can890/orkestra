import {
  SKILL_GROUP_META,
  type CatalogSkill,
  type SkillGroup,
  type SkillTelemetrySnapshot,
} from '@orkestra/core/primitives/skills/api';
import { Badge, Button } from '@orkestra/ui/react/primitives';
import { ExternalLink, Radio } from 'lucide-react';
import React, { useMemo, useState } from 'react';

export interface SkillGraphProps {
  skills: CatalogSkill[];
  telemetry: SkillTelemetrySnapshot;
  selectedSkillId: string | null;
  onSelectSkill: (skill: CatalogSkill) => void;
  onOpenDetail: (skill: CatalogSkill) => void;
}

const CORE_GROUPS: readonly SkillGroup[] = [
  'find',
  'gemini',
  'cloud',
  'data',
  'security',
  'ads',
  'devtools',
];

const VIEW_WIDTH = 760;
const VIEW_HEIGHT = 440;
const CENTER_X = VIEW_WIDTH / 2;
const CENTER_Y = VIEW_HEIGHT / 2;
const CLUSTER_RX = 152;
const CLUSTER_RY = 94;
const LEAF_RX = 294;
const LEAF_RY = 176;

interface LayoutSkillNode {
  skill: CatalogSkill;
  group: SkillGroup;
  color: string;
  x: number;
  y: number;
  angle: number;
  calls: number;
  isActive: boolean;
  isCalled: boolean;
}

interface LayoutCluster {
  group: SkillGroup;
  shortLabel: string;
  label: string;
  color: string;
  hx: number;
  hy: number;
  angle: number;
  totalCount: number;
  overflowCount: number;
  calls: number;
  activeCount: number;
  nodes: LayoutSkillNode[];
}

function truncateLabel(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength - 1)}…`;
}

function resolveSkillGroup(skill: CatalogSkill): SkillGroup {
  if (skill.group && skill.group in SKILL_GROUP_META) {
    return skill.group;
  }
  return 'other';
}

export const SkillGraph: React.FC<SkillGraphProps> = ({
  skills,
  telemetry,
  selectedSkillId,
  onSelectSkill,
  onOpenDetail,
}) => {
  const [hoveredSkillId, setHoveredSkillId] = useState<string | null>(null);
  const [hoveredGroup, setHoveredGroup] = useState<SkillGroup | null>(null);

  const dispatchCallsById = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of telemetry.dispatches) {
      map.set(item.skillId, (map.get(item.skillId) ?? 0) + item.calls);
    }
    return map;
  }, [telemetry.dispatches]);

  const activeSkillIds = useMemo(() => {
    const set = new Set<string>();
    for (const event of telemetry.events) {
      if (event.status === 'active') {
        set.add(event.skillId);
      }
    }
    return set;
  }, [telemetry.events]);

  const groupLoadMap = useMemo(() => {
    const map = new Map<SkillGroup, { calls: number; activeCount: number }>();
    for (const load of telemetry.groupLoads) {
      map.set(load.group, { calls: load.calls, activeCount: load.activeCount });
    }
    return map;
  }, [telemetry.groupLoads]);

  const clusters = useMemo<LayoutCluster[]>(() => {
    const grouped = new Map<SkillGroup, CatalogSkill[]>();
    for (const group of [...CORE_GROUPS, 'other'] as SkillGroup[]) {
      grouped.set(group, []);
    }

    for (const skill of skills) {
      const group = resolveSkillGroup(skill);
      const list = grouped.get(group);
      if (list) list.push(skill);
    }

    const otherSkills = grouped.get('other') ?? [];
    const activeGroups: SkillGroup[] =
      otherSkills.length > 0 ? [...CORE_GROUPS, 'other'] : [...CORE_GROUPS];
    const maxPerCluster = activeGroups.length >= 8 ? 3 : 4;

    return activeGroups.map((group, clusterIdx) => {
      const meta = SKILL_GROUP_META[group];
      const angle = -Math.PI / 2 + (clusterIdx * 2 * Math.PI) / activeGroups.length;
      const hx = CENTER_X + CLUSTER_RX * Math.cos(angle);
      const hy = CENTER_Y + CLUSTER_RY * Math.sin(angle);

      const groupSkills = [...(grouped.get(group) ?? [])];
      groupSkills.sort((a, b) => {
        const aSelected = a.id === selectedSkillId ? 1 : 0;
        const bSelected = b.id === selectedSkillId ? 1 : 0;
        if (aSelected !== bSelected) return bSelected - aSelected;

        const aActive = activeSkillIds.has(a.id) ? 1 : 0;
        const bActive = activeSkillIds.has(b.id) ? 1 : 0;
        if (aActive !== bActive) return bActive - aActive;

        const aCalls = dispatchCallsById.get(a.id) ?? 0;
        const bCalls = dispatchCallsById.get(b.id) ?? 0;
        if (aCalls !== bCalls) return bCalls - aCalls;

        const aInstalled = a.installed ? 1 : 0;
        const bInstalled = b.installed ? 1 : 0;
        if (aInstalled !== bInstalled) return bInstalled - aInstalled;

        const aFeatured = a.featured ? 1 : 0;
        const bFeatured = b.featured ? 1 : 0;
        if (aFeatured !== bFeatured) return bFeatured - aFeatured;

        const aRank = a.featuredRank ?? Number.MAX_SAFE_INTEGER;
        const bRank = b.featuredRank ?? Number.MAX_SAFE_INTEGER;
        if (aRank !== bRank) return aRank - bRank;

        return a.displayName.localeCompare(b.displayName);
      });

      const visibleSkills = groupSkills.slice(0, maxPerCluster);
      const spreadStep = activeGroups.length >= 8 ? 0.24 : 0.23;

      const nodes: LayoutSkillNode[] = visibleSkills.map((skill, idx) => {
        const centeredOffset = idx - (visibleSkills.length - 1) / 2;
        const leafAngle = angle + centeredOffset * spreadStep;
        const radialBump = visibleSkills.length > 2 && idx % 2 === 1 ? 10 : -4;
        const lx = CENTER_X + (LEAF_RX + radialBump) * Math.cos(leafAngle);
        const ly = CENTER_Y + (LEAF_RY + radialBump * 0.65) * Math.sin(leafAngle);
        const calls = dispatchCallsById.get(skill.id) ?? 0;
        const isActive = activeSkillIds.has(skill.id);

        return {
          skill,
          group,
          color: meta.color,
          x: lx,
          y: ly,
          angle: leafAngle,
          calls,
          isActive,
          isCalled: calls > 0 || isActive,
        };
      });

      const load = groupLoadMap.get(group);
      return {
        group,
        shortLabel: meta.shortLabel,
        label: meta.label,
        color: meta.color,
        hx,
        hy,
        angle,
        totalCount: groupSkills.length,
        overflowCount: Math.max(0, groupSkills.length - visibleSkills.length),
        calls: load?.calls ?? 0,
        activeCount: load?.activeCount ?? 0,
        nodes,
      };
    });
  }, [activeSkillIds, dispatchCallsById, groupLoadMap, selectedSkillId, skills]);

  const activeSkillNode = useMemo(() => {
    const targetId = hoveredSkillId ?? selectedSkillId;
    if (!targetId) return null;
    for (const cluster of clusters) {
      const found = cluster.nodes.find((node) => node.skill.id === targetId);
      if (found) return found;
    }
    return null;
  }, [clusters, hoveredSkillId, selectedSkillId]);

  const hubGroup: SkillGroup = useMemo(() => {
    if (activeSkillNode) return activeSkillNode.group;
    if (hoveredGroup) return hoveredGroup;
    const latestActive = telemetry.events.find((e) => e.status === 'active');
    if (latestActive) return latestActive.group;
    const latestEvent = telemetry.events[0];
    if (latestEvent) return latestEvent.group;
    return 'gemini';
  }, [activeSkillNode, hoveredGroup, telemetry.events]);

  const hubColor = SKILL_GROUP_META[hubGroup].color;
  const visibleNodeCount = clusters.reduce((sum, c) => sum + c.nodes.length, 0);

  return (
    <div className="bg-muted/20 flex flex-col overflow-hidden rounded-xl border border-border">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/80 bg-background/60 px-3.5 py-2">
        <div className="flex flex-col gap-0.5">
          <div className="flex items-center gap-2">
            <Radio className="size-3.5" style={{ color: hubColor }} />
            <span className="text-xs font-semibold tracking-tight text-foreground">
              Etkileşimli Yetenek Haritası
            </span>
            <Badge variant="outline" tone="neutral" className="font-mono text-[10px]">
              {visibleNodeCount} / {skills.length} düğüm
            </Badge>
          </div>
          <p className="text-muted-foreground text-[11px]">
            Düğümlere tıklayarak yeteneği seç, çift tıklayarak kılavuzunu aç.
          </p>
        </div>

        <div className="text-muted-foreground flex flex-wrap items-center gap-3 text-[11px]">
          <span className="inline-flex items-center gap-1.5">
            <span
              className="size-2 rounded-full"
              style={{ backgroundColor: SKILL_GROUP_META.data.color }}
            />
            Kurulu
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              className="size-2 rounded-full border-2 bg-background"
              style={{ borderColor: SKILL_GROUP_META.ads.color }}
            />
            Öne Çıkan
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="relative flex size-2">
              <span
                className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-75"
                style={{ backgroundColor: hubColor }}
              />
              <span
                className="relative inline-flex size-2 rounded-full"
                style={{ backgroundColor: hubColor }}
              />
            </span>
            Aktif
          </span>
          {activeSkillNode && (
            <Button
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11px]"
              onClick={() => onOpenDetail(activeSkillNode.skill)}
            >
              Ayrıntılar
              <ExternalLink className="ml-1 size-3" />
            </Button>
          )}
        </div>
      </div>

      <div className="relative w-full bg-background/40 p-2">
        <svg
          viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
          className="h-auto w-full select-none"
          role="img"
          aria-label="Etkileşimli yetenek haritası"
        >
          <defs>
            <pattern id="skill-graph-dot-grid" width="20" height="20" patternUnits="userSpaceOnUse">
              <circle cx="2" cy="2" r="0.85" className="fill-foreground" opacity="0.08" />
            </pattern>
            <radialGradient id="skill-graph-hub-glow" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor={hubColor} stopOpacity="0.28" />
              <stop offset="70%" stopColor={hubColor} stopOpacity="0.06" />
              <stop offset="100%" stopColor={hubColor} stopOpacity="0" />
            </radialGradient>
          </defs>

          <rect width={VIEW_WIDTH} height={VIEW_HEIGHT} fill="url(#skill-graph-dot-grid)" />

          {/* Subtle orbital guide rings */}
          <ellipse
            cx={CENTER_X}
            cy={CENTER_Y}
            rx={CLUSTER_RX}
            ry={CLUSTER_RY}
            fill="none"
            className="stroke-border"
            strokeWidth="1"
            strokeDasharray="3 5"
            opacity="0.55"
          />
          <ellipse
            cx={CENTER_X}
            cy={CENTER_Y}
            rx={LEAF_RX}
            ry={LEAF_RY}
            fill="none"
            className="stroke-border"
            strokeWidth="1"
            strokeDasharray="2 6"
            opacity="0.35"
          />

          {/* Center -> Cluster curved Bézier paths */}
          <g>
            {clusters.map((cluster) => {
              const isHighlighted =
                hoveredGroup === cluster.group ||
                activeSkillNode?.group === cluster.group ||
                cluster.activeCount > 0;
              const ctrlX = (CENTER_X + cluster.hx) / 2 - Math.sin(cluster.angle) * 16;
              const ctrlY = (CENTER_Y + cluster.hy) / 2 + Math.cos(cluster.angle) * 12;
              const pathD = `M ${CENTER_X} ${CENTER_Y} Q ${ctrlX} ${ctrlY} ${cluster.hx} ${cluster.hy}`;

              return (
                <path
                  key={`edge-center-${cluster.group}`}
                  d={pathD}
                  fill="none"
                  stroke={isHighlighted ? cluster.color : 'currentColor'}
                  className={isHighlighted ? undefined : 'text-border'}
                  strokeWidth={isHighlighted ? 2 : 1.25}
                  strokeOpacity={isHighlighted ? 0.85 : 0.65}
                />
              );
            })}
          </g>

          {/* Cluster -> Leaf skill curved Bézier paths */}
          <g>
            {clusters.map((cluster) =>
              cluster.nodes.map((node) => {
                const isSelected = node.skill.id === selectedSkillId;
                const isHovered = node.skill.id === hoveredSkillId;
                const isEmphasized = isSelected || isHovered || node.isCalled;
                const ctrlX = (cluster.hx + node.x) / 2 + Math.cos(cluster.angle) * 14;
                const ctrlY = (cluster.hy + node.y) / 2 + Math.sin(cluster.angle) * 10;
                const pathD = `M ${cluster.hx} ${cluster.hy} Q ${ctrlX} ${ctrlY} ${node.x} ${node.y}`;

                return (
                  <path
                    key={`edge-leaf-${node.skill.id}`}
                    d={pathD}
                    fill="none"
                    stroke={isEmphasized ? node.color : 'currentColor'}
                    className={isEmphasized ? undefined : 'text-border'}
                    strokeWidth={isSelected || isHovered ? 1.9 : node.isCalled ? 1.5 : 1}
                    strokeOpacity={isSelected || isHovered ? 0.95 : node.isCalled ? 0.72 : 0.5}
                    strokeDasharray={node.skill.installed || node.isCalled ? undefined : '3 3'}
                  />
                );
              })
            )}
          </g>

          {/* Cluster hub pills */}
          <g>
            {clusters.map((cluster) => {
              const isClusterActive =
                hoveredGroup === cluster.group ||
                activeSkillNode?.group === cluster.group ||
                cluster.activeCount > 0;
              const pillWidth = cluster.overflowCount > 0 ? 78 : 60;

              return (
                <g
                  key={`cluster-${cluster.group}`}
                  transform={`translate(${cluster.hx}, ${cluster.hy})`}
                  className="cursor-pointer"
                  onMouseEnter={() => setHoveredGroup(cluster.group)}
                  onMouseLeave={() => setHoveredGroup(null)}
                  onClick={() => {
                    const first = cluster.nodes[0];
                    if (first) onSelectSkill(first.skill);
                  }}
                >
                  <rect
                    x={-pillWidth / 2}
                    y={-12}
                    width={pillWidth}
                    height={24}
                    rx={12}
                    className="fill-background"
                    stroke={cluster.color}
                    strokeWidth={isClusterActive ? 1.8 : 1.15}
                    strokeOpacity={isClusterActive ? 1 : 0.65}
                  />
                  <circle
                    cx={-pillWidth / 2 + 10}
                    cy={0}
                    r={3}
                    fill={cluster.color}
                    opacity={cluster.totalCount > 0 ? 1 : 0.35}
                  />
                  <text
                    x={-pillWidth / 2 + 17}
                    y={3.5}
                    fontSize="8.5"
                    fontWeight="700"
                    letterSpacing="0.04em"
                    className="fill-foreground font-mono"
                  >
                    {cluster.shortLabel}
                  </text>
                  {cluster.overflowCount > 0 && (
                    <text
                      x={pillWidth / 2 - 6}
                      y={3.5}
                      textAnchor="end"
                      fontSize="8"
                      fontWeight="600"
                      fill={cluster.color}
                      className="font-mono"
                    >
                      +{cluster.overflowCount}
                    </text>
                  )}
                </g>
              );
            })}
          </g>

          {/* Leaf skill nodes */}
          <g>
            {clusters.map((cluster) =>
              cluster.nodes.map((node) => {
                const isSelected = node.skill.id === selectedSkillId;
                const isHovered = node.skill.id === hoveredSkillId;
                const cosA = Math.cos(node.angle);
                const sinA = Math.sin(node.angle);

                let textAnchor: 'start' | 'end' | 'middle' = 'middle';
                let labelDx = 0;
                let labelDy = sinA < 0 ? -13 : 19;

                if (cosA > 0.35) {
                  textAnchor = 'start';
                  labelDx = 12;
                  labelDy = 3;
                } else if (cosA < -0.35) {
                  textAnchor = 'end';
                  labelDx = -12;
                  labelDy = 3;
                }

                const nodeRadius = isSelected ? 8.5 : isHovered ? 7.8 : 6.5;

                return (
                  <g
                    key={`node-${node.skill.id}`}
                    transform={`translate(${node.x}, ${node.y})`}
                    className="cursor-pointer outline-none"
                    role="button"
                    tabIndex={0}
                    aria-label={`${node.skill.displayName} (${cluster.shortLabel})`}
                    onMouseEnter={() => setHoveredSkillId(node.skill.id)}
                    onMouseLeave={() => setHoveredSkillId(null)}
                    onClick={() => onSelectSkill(node.skill)}
                    onDoubleClick={() => onOpenDetail(node.skill)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        if (e.shiftKey) {
                          onOpenDetail(node.skill);
                        } else {
                          onSelectSkill(node.skill);
                        }
                      } else if (e.key === ' ') {
                        e.preventDefault();
                        onSelectSkill(node.skill);
                      }
                    }}
                  >
                    <title>
                      {`${node.skill.displayName} (${cluster.label})${
                        node.skill.installed ? ' • Kurulu' : ''
                      }${node.calls > 0 ? ` • ${node.calls} çağrı` : ''} — Kılavuz için çift tıkla`}
                    </title>

                    {/* Selection / hover halo */}
                    {(isSelected || isHovered) && (
                      <circle
                        r={nodeRadius + 5}
                        fill={node.color}
                        opacity={isSelected ? 0.2 : 0.14}
                      />
                    )}

                    {/* Pulsing halo for active / dispatched skills */}
                    {node.isCalled && (
                      <circle r={nodeRadius + 2} fill="none" stroke={node.color} strokeWidth="1.4">
                        <animate
                          attributeName="r"
                          values={`${nodeRadius + 1};${nodeRadius + 8};${nodeRadius + 1}`}
                          dur={node.isActive ? '1.6s' : '2.8s'}
                          repeatCount="indefinite"
                        />
                        <animate
                          attributeName="opacity"
                          values="0.85;0;0.85"
                          dur={node.isActive ? '1.6s' : '2.8s'}
                          repeatCount="indefinite"
                        />
                      </circle>
                    )}

                    {/* Node circle */}
                    <circle
                      r={nodeRadius}
                      className={
                        node.skill.installed
                          ? undefined
                          : node.skill.featured
                            ? 'fill-background'
                            : 'fill-background stroke-border'
                      }
                      fill={node.skill.installed ? node.color : undefined}
                      fillOpacity={node.skill.installed ? 0.18 : 1}
                      stroke={
                        isSelected || isHovered || node.isCalled || node.skill.installed
                          ? node.color
                          : node.skill.featured
                            ? SKILL_GROUP_META.ads.color
                            : undefined
                      }
                      strokeWidth={
                        isSelected || isHovered
                          ? 2.2
                          : node.isCalled
                            ? 1.8
                            : node.skill.featured && !node.skill.installed
                              ? 1.5
                              : 1.25
                      }
                    />

                    {/* Inner filled core for installed skills */}
                    {node.skill.installed && (
                      <circle r={3.2} fill={node.color} opacity={isSelected ? 1 : 0.92} />
                    )}

                    {/* Animated status indicator dot for active / dispatched skills */}
                    {node.isCalled && (
                      <circle
                        cx={nodeRadius - 1}
                        cy={-nodeRadius + 1}
                        r={2.5}
                        fill={node.color}
                        className="stroke-background"
                        strokeWidth="1"
                      />
                    )}

                    {/* Node label */}
                    <text
                      x={labelDx}
                      y={labelDy}
                      textAnchor={textAnchor}
                      fontSize={isSelected || isHovered ? '9.5' : '8.5'}
                      fontWeight={isSelected || isHovered || node.skill.installed ? '600' : '500'}
                      className={
                        isSelected || isHovered
                          ? 'fill-foreground'
                          : node.skill.installed
                            ? 'fill-foreground/85'
                            : 'fill-muted-foreground'
                      }
                    >
                      {truncateLabel(node.skill.displayName, 16)}
                    </text>
                  </g>
                );
              })
            )}
          </g>

          {/* Center Sovra / Antigravity Hub */}
          <g transform={`translate(${CENTER_X}, ${CENTER_Y})`}>
            <circle r={54} fill="url(#skill-graph-hub-glow)" />

            <circle r={34} fill="none" stroke={hubColor} strokeWidth="1.25" opacity="0.45">
              <animate attributeName="r" values="31;44;31" dur="3.2s" repeatCount="indefinite" />
              <animate
                attributeName="opacity"
                values="0.55;0.05;0.55"
                dur="3.2s"
                repeatCount="indefinite"
              />
            </circle>

            <circle
              r={31}
              className="fill-background"
              stroke={hubColor}
              strokeWidth="2"
              strokeOpacity="0.88"
            />
            <circle r={26} fill={hubColor} opacity="0.1" />

            <text
              y={-1}
              textAnchor="middle"
              fontSize="8.5"
              fontWeight="700"
              letterSpacing="0.05em"
              className="fill-foreground font-mono"
            >
              SOVRA HUB
            </text>
            <text
              y={11}
              textAnchor="middle"
              fontSize="7"
              fontWeight="600"
              fill={telemetry.totalCalls > 0 ? hubColor : undefined}
              className={telemetry.totalCalls > 0 ? 'font-mono' : 'fill-muted-foreground font-mono'}
            >
              {telemetry.totalCalls > 0 ? `${telemetry.totalCalls} çağrı` : 'HAZIR'}
            </text>
          </g>
        </svg>
      </div>
    </div>
  );
};
