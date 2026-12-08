import type { SubagentPhase } from '@orkestra/chat-ui';
import { Bot, Network, Workflow } from 'lucide-react';
import { useId, useMemo } from 'react';
import { cn } from '@core/primitives/styling/browser/cn';
import { formatCleanSubagentName } from './board-subagent-watch-model';
import { countGraphPhases, type AgentGraphNode } from './subagent-activity';

const PAD_X = 12;
const PAD_TOP = 12;
const INDENT = 22;
const GAP_Y = 12;
const TRUNK_X = 13;
const BASE_H = 38;
const LINE_H = 16;

type PlacedNode = {
  node: AgentGraphNode;
  depth: number;
  x: number;
  y: number;
  height: number;
  parent: PlacedNode | null;
  /** Aynı ebeveynin bir önceki çocuğu; gövde çizgisi oradan devam eder. */
  previousSibling: PlacedNode | null;
};

const PHASE_LABEL: Record<SubagentPhase, string> = {
  spawning: 'Başlatılıyor',
  running: 'Çalışıyor',
  completed: 'Tamamlandı',
  failed: 'Başarısız',
  unknown: 'Durumu bilinmiyor',
};

const PHASE_DOT: Record<SubagentPhase, string> = {
  spawning: 'animate-pulse bg-foreground/60',
  running: 'animate-pulse bg-foreground/75',
  completed: 'bg-emerald-500/75',
  failed: 'bg-rose-400/85',
  unknown: 'bg-foreground-passive/50',
};

const PHASE_TEXT: Record<SubagentPhase, string> = {
  spawning: 'text-foreground-passive',
  running: 'text-foreground-muted',
  completed: 'text-foreground-passive',
  failed: 'text-rose-400/90',
  unknown: 'text-foreground-passive',
};

function nodeHeight(node: AgentGraphNode): number {
  const showStep = node.phase === 'running' && Boolean(node.currentStep);
  return BASE_H + (node.detail ? LINE_H : 0) + (showStep ? LINE_H : 0);
}

/** Ağacı ön-sıralı dolaşıp her düğüme konum verir: derinlik girintiye, sıra satıra dönüşür. */
export function layoutAgentGraph(root: AgentGraphNode): { nodes: PlacedNode[]; height: number } {
  const nodes: PlacedNode[] = [];
  let y = PAD_TOP;
  const place = (
    node: AgentGraphNode,
    depth: number,
    parent: PlacedNode | null,
    previousSibling: PlacedNode | null
  ): PlacedNode => {
    const placed: PlacedNode = {
      node,
      depth,
      x: PAD_X + depth * INDENT,
      y,
      height: nodeHeight(node),
      parent,
      previousSibling,
    };
    nodes.push(placed);
    y += placed.height + GAP_Y;
    let previous: PlacedNode | null = null;
    for (const child of node.children) previous = place(child, depth + 1, placed, previous);
    return placed;
  };
  place(root, 0, null, null);
  return { nodes, height: y + PAD_TOP - GAP_Y };
}

function NodeIcon({ node }: { node: AgentGraphNode }) {
  const className = 'size-3.5 shrink-0 text-foreground-muted';
  if (node.kind === 'root') return <Workflow className={className} />;
  if (node.kind === 'orchestra-worker') return <Network className={className} />;
  return <Bot className={className} />;
}

function elbowY(placed: PlacedNode): number {
  return placed.y + Math.min(19, placed.height / 2);
}

/**
 * Ebeveynin gövdesinden çocuğa giden dirsek. Gövde, bir önceki kardeşin dirseğinden devam eder;
 * böylece çizgiler üst üste binmez ve sakin, yalın bir akış çizgisi oluşturur.
 */
function Connector({ child, markerId }: { child: PlacedNode; markerId: string }) {
  const parent = child.parent;
  if (!parent) return null;
  const trunkX = parent.x + TRUNK_X;
  const startY = child.previousSibling ? elbowY(child.previousSibling) : parent.y + parent.height;
  const midY = elbowY(child);
  const endX = child.x - 1;
  const active = child.node.phase === 'running' || child.node.phase === 'spawning';
  return (
    <path
      d={`M ${trunkX} ${startY} V ${midY - 6} Q ${trunkX} ${midY} ${trunkX + 6} ${midY} H ${endX}`}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.25}
      markerEnd={`url(#${markerId})`}
      className={active ? 'text-foreground-passive' : 'text-border'}
    />
  );
}

function NodeCard({
  placed,
  onSelect,
}: {
  placed: PlacedNode;
  onSelect?: (node: AgentGraphNode) => void;
}) {
  const { node } = placed;
  const clickable = Boolean(onSelect && node.toolCallId);
  const showStep = node.phase === 'running' && Boolean(node.currentStep);
  const stepsLabel = node.steps > 0 ? `${node.steps} adım` : null;
  const displayLabel = formatCleanSubagentName(node.label) || node.label;
  return (
    <button
      type="button"
      disabled={!clickable}
      onClick={clickable ? () => onSelect?.(node) : undefined}
      title={clickable ? `${displayLabel} — akışı göster` : displayLabel}
      className={cn(
        'absolute flex flex-col justify-center rounded-lg border border-border bg-background-1 px-2.5 text-left transition-colors',
        node.kind === 'root' && 'border-border/90',
        clickable ? 'cursor-pointer hover:bg-background-2/60' : 'cursor-default'
      )}
      style={{
        left: placed.x,
        top: placed.y,
        width: `calc(100% - ${placed.x + PAD_X}px)`,
        height: placed.height,
      }}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <span className={cn('inline-flex size-1.5 shrink-0 rounded-full', PHASE_DOT[node.phase])} />
        <NodeIcon node={node} />
        <span
          className={cn(
            'min-w-0 flex-1 truncate text-xs text-foreground',
            node.kind === 'root' && 'font-medium'
          )}
        >
          {displayLabel}
        </span>
        {stepsLabel ? (
          <span className="shrink-0 rounded-full bg-background-2 px-1.5 text-[10px] text-foreground-muted">
            {stepsLabel}
          </span>
        ) : null}
      </div>
      {node.detail ? (
        <div className="truncate pl-[24px] text-[11px] text-foreground-muted">{node.detail}</div>
      ) : null}
      <div className={cn('truncate pl-[24px] text-[11px]', PHASE_TEXT[node.phase])}>
        {PHASE_LABEL[node.phase]}
      </div>
      {showStep ? (
        <div className="truncate pl-[24px] font-mono text-[10.5px] text-foreground-muted">
          ↳ {node.currentStep}
        </div>
      ) : null}
    </button>
  );
}

/**
 * Sohbetteki ajan hiyerarşisinin canlı akış şeması: kökte ana ajan, altında alt ajanlar ve
 * Orkestra işçileri. Çalışan dallarda bağlantı çizgisi akar; kutuya tıklamak akışı açar.
 */
export function AgentFlowDiagram({
  graph,
  onSelect,
}: {
  graph: AgentGraphNode;
  onSelect?: (node: AgentGraphNode) => void;
}) {
  const markerId = `agent-flow-arrow-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const layout = useMemo(() => layoutAgentGraph(graph), [graph]);
  const counts = useMemo(() => countGraphPhases(graph), [graph]);
  const total =
    counts.spawning + counts.running + counts.completed + counts.failed + counts.unknown;
  const summary = [
    counts.running + counts.spawning > 0 ? `${counts.running + counts.spawning} çalışıyor` : null,
    counts.completed > 0 ? `${counts.completed} tamamlandı` : null,
    counts.failed > 0 ? `${counts.failed} başarısız` : null,
    counts.unknown > 0 ? `${counts.unknown} durumu bilinmiyor` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="px-3 pt-2 text-[11px] text-foreground-muted">
        {total === 0
          ? 'Bu sohbette henüz alt ajan çalışmadı.'
          : `${total} alt ajan${summary ? ` · ${summary}` : ''}`}
      </div>
      <div className="relative w-full" style={{ height: layout.height }}>
        <svg
          className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
          aria-hidden
        >
          <defs>
            <marker
              id={markerId}
              viewBox="0 0 8 8"
              refX="7"
              refY="4"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 0 L 8 4 L 0 8 z" fill="context-stroke" />
            </marker>
          </defs>
          {layout.nodes.map((placed) =>
            placed.parent ? (
              <Connector key={`edge-${placed.node.id}`} child={placed} markerId={markerId} />
            ) : null
          )}
        </svg>
        {layout.nodes.map((placed) => (
          <NodeCard key={placed.node.id} placed={placed} onSelect={onSelect} />
        ))}
      </div>
    </div>
  );
}
