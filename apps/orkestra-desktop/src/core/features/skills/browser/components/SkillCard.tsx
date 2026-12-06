import {
  GOOGLE_FEATURED_20_SLUGS,
  type CatalogSkill,
  type SkillAgentTarget,
  type SkillSource,
} from '@orkestra/core/primitives/skills/api';
import { CardGridItem } from '@orkestra/ui/react/components';
import { Badge, Button, Checkbox, Tooltip } from '@orkestra/ui/react/primitives';
import { FileCode2, Loader2, Play, Plus, Star, Trash2 } from 'lucide-react';
import React from 'react';
import { SkillIconRenderer } from './SkillIconRenderer';

const FEATURED_SLUG_SET = new Set<string>(GOOGLE_FEATURED_20_SLUGS);

const SOURCE_BADGE: Record<
  SkillSource,
  { label: string; tone: 'info' | 'neutral' | 'success' | 'warning' }
> = {
  google: { label: 'Google', tone: 'info' },
  openai: { label: 'OpenAI', tone: 'neutral' },
  anthropic: { label: 'Anthropic', tone: 'warning' },
  skillssh: { label: 'Skills.sh', tone: 'success' },
  local: { label: 'Local', tone: 'neutral' },
};

const AGENT_SHORT_LABELS: Record<SkillAgentTarget, string> = {
  universal: 'All',
  antigravity: 'AGY',
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
  kimi: 'Kimi',
};

interface SkillCardProps {
  skill: CatalogSkill;
  isInstalled: boolean;
  onInstall: (skillId: string) => void;
  onUninstall: (skillId: string) => void;
  onDispatch?: (skill: CatalogSkill) => void;
  onClick: () => void;
  isInstalling?: boolean;
  updateAvailable?: boolean;
  selectable?: boolean;
  selected?: boolean;
  onToggleSelect?: (skillId: string) => void;
}

export const SkillCard: React.FC<SkillCardProps> = ({
  skill,
  isInstalled,
  onInstall,
  onUninstall,
  onDispatch,
  onClick,
  isInstalling = false,
  updateAvailable,
  selectable = false,
  selected = false,
  onToggleSelect,
}) => {
  const sourceBadge = SOURCE_BADGE[skill.source];
  const version = skill.version ?? skill.installedVersion;
  const isFeatured = Boolean(skill.featured) || FEATURED_SLUG_SET.has(skill.id);
  const companionCount = skill.companionFilePaths?.length ?? skill.files?.length ?? 0;
  const hasUpdate = Boolean(updateAvailable ?? skill.updateAvailable);

  const visibleAgents = (skill.agents ?? []).filter((agent) => agent !== 'universal');
  const displayAgents: SkillAgentTarget[] =
    visibleAgents.length > 0
      ? visibleAgents
      : skill.agents?.includes('universal')
        ? ['universal']
        : [];

  return (
    <CardGridItem
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e: React.KeyboardEvent<HTMLDivElement>) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick();
        }
      }}
      className={`group relative items-start ${selected ? 'ring-primary/60 ring-1' : ''}`}
    >
      {selectable && !isInstalled && onToggleSelect && (
        <div
          className="mt-1 shrink-0"
          onClick={(e: React.MouseEvent<HTMLDivElement>) => e.stopPropagation()}
        >
          <Checkbox
            checked={selected}
            onCheckedChange={() => onToggleSelect(skill.id)}
            aria-label={`Select ${skill.displayName}`}
          />
        </div>
      )}

      <SkillIconRenderer skill={skill} />

      <div className="flex min-w-0 flex-1 flex-col gap-1 pr-14">
        <div className="flex flex-wrap items-center gap-1.5">
          <h3 className="text-md truncate font-medium">{skill.displayName}</h3>
          {isFeatured && (
            <Badge
              tone="warning"
              variant="soft"
              className="inline-flex items-center gap-0.5 text-[10px]"
            >
              <Star className="h-2.5 w-2.5 fill-current" />
              Featured
            </Badge>
          )}
          {hasUpdate && (
            <Badge tone="warning" variant="outline" className="text-[10px]">
              Update available
            </Badge>
          )}
        </div>

        <p className="line-clamp-2 text-xs text-foreground-muted">{skill.description}</p>

        <div className="mt-0.5 flex flex-wrap items-center gap-1">
          <Badge tone={sourceBadge.tone} variant="soft" className="text-[10px]">
            {sourceBadge.label}
          </Badge>
          {version && (
            <Badge tone="neutral" variant="outline" className="font-mono text-[10px]">
              v{version.replace(/^v/i, '')}
            </Badge>
          )}
          {companionCount > 0 && (
            <Badge
              tone="neutral"
              variant="soft"
              className="inline-flex items-center gap-0.5 text-[10px]"
            >
              <FileCode2 className="h-2.5 w-2.5" />+{companionCount} files
            </Badge>
          )}
          {isInstalled &&
            displayAgents.map((agent) => (
              <Badge key={agent} tone="success" variant="outline" className="text-[10px]">
                {AGENT_SHORT_LABELS[agent]}
              </Badge>
            ))}
        </div>
      </div>

      <div className="absolute top-2.5 right-2 flex items-center gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
        {onDispatch && (
          <Tooltip.Root>
            <Tooltip.Trigger>
              <Button
                size="sm"
                icon
                variant="ghost"
                aria-label={`Dispatch ${skill.displayName}`}
                onClick={(e: React.MouseEvent<HTMLButtonElement>) => {
                  e.stopPropagation();
                  onDispatch(skill);
                }}
              >
                <Play className="h-3.5 w-3.5" />
              </Button>
            </Tooltip.Trigger>
            <Tooltip.Content>Dispatch prompt</Tooltip.Content>
          </Tooltip.Root>
        )}

        <Tooltip.Root>
          <Tooltip.Trigger>
            <Button
              size="sm"
              icon
              variant="ghost"
              disabled={isInstalling}
              aria-label={
                isInstalled ? `Uninstall ${skill.displayName}` : `Install ${skill.displayName}`
              }
              onClick={(e: React.MouseEvent<HTMLButtonElement>) => {
                e.stopPropagation();
                if (isInstalled) {
                  onUninstall(skill.id);
                } else {
                  onInstall(skill.id);
                }
              }}
            >
              {isInstalling ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : isInstalled ? (
                <Trash2 className="h-3.5 w-3.5" />
              ) : (
                <Plus className="h-3.5 w-3.5" />
              )}
            </Button>
          </Tooltip.Trigger>
          <Tooltip.Content>{isInstalled ? 'Uninstall' : 'Install'}</Tooltip.Content>
        </Tooltip.Root>
      </div>
    </CardGridItem>
  );
};
