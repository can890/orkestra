import {
  DEFAULT_SKILL_AGENT_TARGETS,
  GOOGLE_FEATURED_20_SLUGS,
  SKILL_AGENT_TARGETS,
  SKILL_GROUP_META,
  buildNpxSkillsAddCommand,
  parseFrontmatter,
  type CatalogSkill,
  type SkillAgentTarget,
  type SkillScope,
  type SkillUpdateCheckItem,
} from '@orkestra/core/primitives/skills/api';
import { Markdown } from '@orkestra/ui/react/components';
import { Badge, Button, Checkbox, Dialog, Input, Label } from '@orkestra/ui/react/primitives';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowUpCircle,
  Check,
  Copy,
  FileCode2,
  FolderOpen,
  Play,
  RefreshCw,
  Star,
  Terminal,
  Trash2,
} from 'lucide-react';
import React, { useCallback, useMemo, useState } from 'react';
import { getCatalogClient } from '@core/features/catalog/api/browser/client';
import { useModalController } from '@core/manifests/browser/modal-api';
import { useMarkdownLinkOpener } from '@core/primitives/external-links/browser';
import { ConfirmButton } from '@core/primitives/keybindings/browser/confirm-button';
import { defineModal } from '@core/primitives/modals/react';
import { useCloseGuard } from '@core/primitives/modals/react/use-close-guard';
import { SkillIconRenderer } from './SkillIconRenderer';
import type {
  SkillInstallOptions,
  SkillSyncAgentsOptions,
  SkillUninstallOptions,
} from './useSkills';

const FEATURED_SLUG_SET = new Set<string>(GOOGLE_FEATURED_20_SLUGS);

const sourceMeta = {
  google: { name: 'Google Official', icon: 'https://github.com/google.png' },
  openai: { name: 'OpenAI', icon: 'https://github.com/openai.png' },
  anthropic: { name: 'Anthropic', icon: 'https://github.com/anthropics.png' },
  skillssh: { name: 'Skills.sh', icon: 'https://skills.sh/favicon.ico' },
} as const;

export interface SkillDetailModalProps {
  skill: CatalogSkill;
  onInstall: (skillId: string, options?: SkillInstallOptions) => Promise<boolean>;
  onUninstall: (skillId: string, options?: SkillUninstallOptions) => Promise<boolean>;
  onSyncAgents?: (
    skillId: string,
    agents: SkillAgentTarget[],
    options?: SkillSyncAgentsOptions
  ) => Promise<boolean>;
  onDispatch?: (skill: CatalogSkill) => Promise<boolean>;
  onUpdate?: (skill: CatalogSkill) => Promise<boolean>;
  updateStatus?: SkillUpdateCheckItem;
  defaultScope?: SkillScope;
  defaultProjectPath?: string;
  defaultAgents?: SkillAgentTarget[];
  onOpenTerminal?: (skillPath: string) => void;
}

export const SkillDetailModal: React.FC<SkillDetailModalProps> = ({
  skill,
  onInstall,
  onUninstall,
  onSyncAgents,
  onDispatch,
  onUpdate,
  updateStatus,
  defaultScope = 'global',
  defaultProjectPath = '',
  defaultAgents,
  onOpenTerminal,
}) => {
  const { dismiss } = useModalController('skillDetailModal');
  const [isProcessing, setIsProcessing] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [copiedCli, setCopiedCli] = useState(false);
  const [activeFilePath, setActiveFilePath] = useState<string>('SKILL.md');
  const [scopeError, setScopeError] = useState<string | null>(null);

  const [selectedScope, setSelectedScope] = useState<SkillScope>(skill.scope ?? defaultScope);
  const [selectedProjectPath, setSelectedProjectPath] = useState<string>(
    skill.projectPath ?? defaultProjectPath
  );
  const [selectedAgents, setSelectedAgents] = useState<SkillAgentTarget[]>(() => {
    if (skill.agents && skill.agents.length > 0) return [...skill.agents];
    if (defaultAgents && defaultAgents.length > 0) return [...defaultAgents];
    return [...DEFAULT_SKILL_AGENT_TARGETS];
  });

  const { data: detailedSkill = skill, isFetching: isLoading } = useQuery({
    queryKey: ['skills', 'detail', skill.id],
    queryFn: async () => {
      const client = await getCatalogClient();
      const result = await client.getSkillContent({ skillId: skill.id });
      if (result.success) return result.data;
      throw new Error(result.error.message);
    },
    placeholderData: skill,
  });

  useCloseGuard(isProcessing || isSyncing || isUpdating);

  const toggleAgent = useCallback((agentId: SkillAgentTarget) => {
    setScopeError(null);
    setSelectedAgents((prev) => {
      if (prev.includes(agentId)) {
        return prev.filter((item) => item !== agentId);
      }
      return [...prev, agentId];
    });
  }, []);

  const handleInstall = useCallback(async () => {
    setScopeError(null);
    if (selectedAgents.length === 0) {
      setScopeError('Select at least one target agent.');
      return;
    }
    if (selectedScope === 'project' && !selectedProjectPath.trim()) {
      setScopeError('Enter a project directory path for project-scoped installation.');
      return;
    }

    setIsProcessing(true);
    try {
      const success = await onInstall(detailedSkill.id, {
        agents: selectedAgents,
        scope: selectedScope,
        projectPath: selectedScope === 'project' ? selectedProjectPath.trim() : undefined,
      });
      if (success) dismiss();
    } finally {
      setIsProcessing(false);
    }
  }, [detailedSkill.id, dismiss, onInstall, selectedAgents, selectedProjectPath, selectedScope]);

  const handleSyncAgents = useCallback(async () => {
    if (!onSyncAgents) return;
    setScopeError(null);
    if (selectedAgents.length === 0) {
      setScopeError('Select at least one target agent.');
      return;
    }
    if (selectedScope === 'project' && !selectedProjectPath.trim()) {
      setScopeError('Project directory path is required for project scope.');
      return;
    }

    setIsSyncing(true);
    try {
      await onSyncAgents(detailedSkill.id, selectedAgents, {
        scope: selectedScope,
        projectPath: selectedScope === 'project' ? selectedProjectPath.trim() : undefined,
      });
    } finally {
      setIsSyncing(false);
    }
  }, [detailedSkill.id, onSyncAgents, selectedAgents, selectedProjectPath, selectedScope]);

  const handleUninstall = useCallback(async () => {
    setIsProcessing(true);
    try {
      const success = await onUninstall(detailedSkill.id, {
        scope: detailedSkill.scope,
        projectPath: detailedSkill.projectPath,
      });
      if (success) dismiss();
    } finally {
      setIsProcessing(false);
    }
  }, [detailedSkill.id, detailedSkill.projectPath, detailedSkill.scope, dismiss, onUninstall]);

  const handleUpdate = useCallback(async () => {
    if (!onUpdate) return;
    setIsUpdating(true);
    try {
      const ok = await onUpdate({
        ...detailedSkill,
        agents: selectedAgents,
        scope: selectedScope,
        projectPath: selectedScope === 'project' ? selectedProjectPath.trim() : undefined,
      });
      if (ok) dismiss();
    } finally {
      setIsUpdating(false);
    }
  }, [detailedSkill, dismiss, onUpdate, selectedAgents, selectedProjectPath, selectedScope]);

  const handleDispatch = useCallback(async () => {
    if (!onDispatch) return;
    await onDispatch(detailedSkill);
  }, [detailedSkill, onDispatch]);

  const handleOpen = useCallback(() => {
    if (detailedSkill.localPath && onOpenTerminal) {
      onOpenTerminal(detailedSkill.localPath);
    }
  }, [detailedSkill.localPath, onOpenTerminal]);

  const openLink = useMarkdownLinkOpener();

  const npxCommand = useMemo(() => {
    if (detailedSkill.source === 'local') return null;
    const packageSource =
      detailedSkill.repo ??
      detailedSkill.sourceRef ??
      (detailedSkill.source === 'google'
        ? 'google/skills'
        : detailedSkill.source === 'openai'
          ? 'openai/skills'
          : detailedSkill.source === 'anthropic'
            ? 'anthropics/skills'
            : detailedSkill.id);
    return buildNpxSkillsAddCommand({
      packageSource,
      skillNames: [detailedSkill.catalogSkillId ?? detailedSkill.id],
      scope: selectedScope,
      agents: selectedAgents,
    });
  }, [
    detailedSkill.catalogSkillId,
    detailedSkill.id,
    detailedSkill.repo,
    detailedSkill.source,
    detailedSkill.sourceRef,
    selectedAgents,
    selectedScope,
  ]);

  const handleCopyCli = useCallback(async () => {
    if (!npxCommand) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(npxCommand);
        setCopiedCli(true);
        window.setTimeout(() => setCopiedCli(false), 1800);
      }
    } catch {
      // Ignore clipboard permission errors in restricted contexts.
    }
  }, [npxCommand]);

  const body = detailedSkill.skillMdContent
    ? parseFrontmatter(detailedSkill.skillMdContent).body.trim()
    : '';
  const visibleBody = isSkillShPathBody(body) ? '' : body;
  const meta = detailedSkill.source === 'local' ? null : sourceMeta[detailedSkill.source];
  const showLoadingContent = isLoading && !detailedSkill.skillMdContent;
  const version = detailedSkill.version ?? detailedSkill.installedVersion;
  const isFeatured = Boolean(detailedSkill.featured) || FEATURED_SLUG_SET.has(detailedSkill.id);
  const groupMeta = detailedSkill.group ? SKILL_GROUP_META[detailedSkill.group] : null;
  const hasUpdate = Boolean(
    updateStatus?.status === 'update-available' || detailedSkill.updateAvailable
  );

  const companionFiles = detailedSkill.files ?? [];
  const activeCompanion =
    activeFilePath !== 'SKILL.md'
      ? companionFiles.find((file) => file.path === activeFilePath)
      : undefined;

  return (
    <>
      <Dialog.Header>
        <div className="flex items-start gap-3">
          <SkillIconRenderer skill={detailedSkill} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <Dialog.Title className="font-sans text-base tracking-normal text-foreground normal-case">
                {detailedSkill.displayName}
              </Dialog.Title>
              {isFeatured && (
                <Badge
                  tone="warning"
                  variant="soft"
                  className="inline-flex items-center gap-1 text-[10px]"
                >
                  <Star className="h-2.5 w-2.5 fill-current" />
                  Featured 20
                </Badge>
              )}
              {hasUpdate && (
                <Badge tone="warning" variant="outline" className="text-[10px]">
                  Update available
                  {updateStatus?.latestVersion
                    ? ` → v${updateStatus.latestVersion.replace(/^v/i, '')}`
                    : ''}
                </Badge>
              )}
            </div>

            {meta && (
              <div className="text-muted-foreground mt-0.5 flex items-center gap-1.5 text-xs">
                <img src={meta.icon} alt="" className="h-4 w-4 rounded-sm" />
                <span>From {meta.name} skill library</span>
              </div>
            )}

            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {version && (
                <Badge tone="neutral" variant="outline" className="font-mono text-[10px]">
                  v{version.replace(/^v/i, '')}
                </Badge>
              )}
              {detailedSkill.publisher && (
                <Badge tone="neutral" variant="soft" className="text-[10px]">
                  {detailedSkill.publisher}
                </Badge>
              )}
              {detailedSkill.category && (
                <Badge tone="info" variant="soft" className="text-[10px]">
                  {detailedSkill.category}
                </Badge>
              )}
              {groupMeta && (
                <Badge tone="neutral" variant="outline" className="text-[10px]">
                  {groupMeta.label}
                </Badge>
              )}
            </div>
          </div>
        </div>
      </Dialog.Header>

      <Dialog.Body>
        <div className="space-y-4">
          {npxCommand && (
            <div className="rounded-md border border-border bg-background-2 px-3 py-2">
              <div className="mb-1 flex items-center justify-between gap-2">
                <span className="text-muted-foreground flex items-center gap-1.5 text-[11px] font-medium">
                  <Terminal className="h-3.5 w-3.5" />
                  Install via CLI
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void handleCopyCli()}
                  className="h-6 px-2 text-xs"
                >
                  {copiedCli ? (
                    <>
                      <Check className="mr-1 h-3 w-3" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="mr-1 h-3 w-3" />
                      Copy
                    </>
                  )}
                </Button>
              </div>
              <pre className="overflow-x-auto font-mono text-[11px] text-foreground">
                {npxCommand}
              </pre>
            </div>
          )}

          <div className="space-y-3 rounded-md border border-border bg-background-2/50 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label className="text-xs font-medium">Scope &amp; Target Agents</Label>
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant={selectedScope === 'global' ? 'primary' : 'secondary'}
                  disabled={detailedSkill.installed}
                  onClick={() => {
                    setSelectedScope('global');
                    setScopeError(null);
                  }}
                >
                  Global
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={selectedScope === 'project' ? 'primary' : 'secondary'}
                  disabled={detailedSkill.installed}
                  onClick={() => {
                    setSelectedScope('project');
                    setScopeError(null);
                  }}
                >
                  Project
                </Button>
              </div>
            </div>

            {selectedScope === 'project' && (
              <div className="space-y-1">
                <Label htmlFor="detail-project-path" className="text-[11px] text-foreground-muted">
                  Project directory
                </Label>
                <Input
                  id="detail-project-path"
                  placeholder="/path/to/project"
                  value={selectedProjectPath}
                  disabled={detailedSkill.installed}
                  onChange={(e) => {
                    setSelectedProjectPath(e.target.value);
                    setScopeError(null);
                  }}
                  className="font-mono text-xs"
                />
              </div>
            )}

            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {SKILL_AGENT_TARGETS.map((target) => {
                const checked = selectedAgents.includes(target.id);
                return (
                  <label
                    key={target.id}
                    className="flex cursor-pointer items-center gap-2 rounded-md border border-border/60 bg-background px-2.5 py-1.5 text-xs hover:bg-background-2"
                  >
                    <Checkbox checked={checked} onCheckedChange={() => toggleAgent(target.id)} />
                    <span className="truncate">{target.label}</span>
                  </label>
                );
              })}
            </div>

            {scopeError && <p className="text-destructive text-xs">{scopeError}</p>}
          </div>

          {companionFiles.length > 0 && (
            <div className="flex items-center gap-1 overflow-x-auto border-b border-border pb-2">
              <Button
                type="button"
                size="sm"
                variant={activeFilePath === 'SKILL.md' ? 'primary' : 'ghost'}
                onClick={() => setActiveFilePath('SKILL.md')}
                className="shrink-0 text-xs"
              >
                <FileCode2 className="mr-1 h-3.5 w-3.5" />
                SKILL.md
              </Button>
              {companionFiles.map((file) => (
                <Button
                  key={file.path}
                  type="button"
                  size="sm"
                  variant={activeFilePath === file.path ? 'primary' : 'ghost'}
                  onClick={() => setActiveFilePath(file.path)}
                  className="shrink-0 font-mono text-xs"
                >
                  {file.path}
                </Button>
              ))}
            </div>
          )}

          {showLoadingContent && <SkillDetailShimmer />}

          {!showLoadingContent && activeCompanion ? (
            activeCompanion.path.toLowerCase().endsWith('.md') ? (
              <Markdown
                content={activeCompanion.content}
                variant="compact"
                className="bg-muted/20 text-muted-foreground rounded-md px-3 py-2 text-xs"
                onOpenLink={openLink}
              />
            ) : (
              <pre className="bg-muted/20 max-h-96 overflow-auto rounded-md border border-border p-3 font-mono text-xs text-foreground">
                <code>{activeCompanion.content}</code>
              </pre>
            )
          ) : (
            <>
              {!showLoadingContent && detailedSkill.defaultPrompt && (
                <div className="bg-muted/40 space-y-1 rounded-md p-2.5">
                  <p className="text-muted-foreground text-xs font-medium">Example prompt</p>
                  <pre className="text-xs wrap-break-word whitespace-pre-wrap text-foreground">
                    {detailedSkill.defaultPrompt}
                  </pre>
                </div>
              )}

              {!showLoadingContent && visibleBody && (
                <Markdown
                  content={visibleBody}
                  variant="compact"
                  className="bg-muted/20 text-muted-foreground rounded-md px-3 py-2 text-xs"
                  onOpenLink={openLink}
                />
              )}
            </>
          )}
        </div>
      </Dialog.Body>

      <Dialog.Footer className="gap-2 sm:gap-2">
        {detailedSkill.installed && (
          <>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void handleUninstall()}
              disabled={isProcessing || isSyncing || isUpdating}
              className="text-destructive hover:text-destructive"
            >
              <Trash2 className="mr-1.5 h-3.5 w-3.5" />
              Uninstall
            </Button>
            {detailedSkill.localPath && onOpenTerminal && (
              <Button variant="secondary" size="sm" onClick={handleOpen}>
                <FolderOpen className="mr-1.5 h-3.5 w-3.5" />
                Open
              </Button>
            )}
            {onSyncAgents && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void handleSyncAgents()}
                disabled={isSyncing || isProcessing || isUpdating}
              >
                <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
                {isSyncing ? 'Syncing...' : 'Sync Agents'}
              </Button>
            )}
          </>
        )}

        {onDispatch && (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void handleDispatch()}
            disabled={isProcessing}
          >
            <Play className="mr-1.5 h-3.5 w-3.5" />
            Dispatch
          </Button>
        )}

        {detailedSkill.installed && hasUpdate && onUpdate && (
          <Button
            variant="primary"
            size="sm"
            onClick={() => void handleUpdate()}
            disabled={isUpdating || isProcessing}
          >
            <ArrowUpCircle className={`mr-1.5 h-3.5 w-3.5 ${isUpdating ? 'animate-spin' : ''}`} />
            {isUpdating ? 'Updating...' : 'Update'}
          </Button>
        )}

        {!detailedSkill.installed && (
          <ConfirmButton
            variant="primary"
            size="sm"
            onClick={() => void handleInstall()}
            disabled={isProcessing}
          >
            {isProcessing ? 'Installing...' : 'Install'}
          </ConfirmButton>
        )}
      </Dialog.Footer>
    </>
  );
};

export const skillDetailModal = defineModal<void>()({
  id: 'skillDetailModal',
  component: SkillDetailModal,
  size: 'lg',
});

function isSkillShPathBody(body: string): boolean {
  return /^\.\.\/.*\/SKILL\.md$/.test(body);
}

function SkillDetailShimmer() {
  const lineClass = 'h-3 animate-pulse rounded-full bg-foreground/10';

  return (
    <div
      className="min-h-32 space-y-4 rounded-md border border-border bg-background-quaternary-1 px-3 py-3"
      aria-label="Loading skill details"
    >
      <div className="space-y-2">
        <div className={`${lineClass} w-24`} />
        <div className={`${lineClass} w-full`} />
        <div className={`${lineClass} w-5/6`} />
      </div>
      <div className="space-y-2">
        <div className={`${lineClass} w-32`} />
        <div className={`${lineClass} w-11/12`} />
        <div className={`${lineClass} w-2/3`} />
      </div>
    </div>
  );
}
