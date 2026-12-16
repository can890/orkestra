import type { HostRef } from '@orkestra/core/primitives/host/api';
import {
  ADDITIONAL_GOOGLE_SKILL_REPOS,
  FEATURED_COMMUNITY_SKILL_REPOS,
  GOOGLE_FEATURED_20_SLUGS,
  SKILL_AGENT_TARGETS,
  SKILL_GROUP_META,
  buildNpxSkillsAddCommand,
  type CatalogSkill,
  type SkillAgentTarget,
  type SkillGroup,
  type SkillPackageInspectResult,
  type SkillScope,
} from '@orkestra/core/primitives/skills/api';
import { Badge, Button, Checkbox, Input, useToast } from '@orkestra/ui/react/primitives';
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  Copy,
  Download,
  FolderGit2,
  GitBranch,
  Globe,
  Loader2,
  Package,
  Plug,
  Search,
  Terminal,
} from 'lucide-react';
import React, { useCallback, useMemo, useState } from 'react';
import { getCatalogClient } from '@core/features/catalog/api/browser/client';
import { settingsViewDef } from '@core/features/settings/contributions/views';
import { useNavigate } from '@core/primitives/navigation/browser/navigation-hooks';
import { getSkillsClient } from '../client';
import { SkillIconRenderer } from './SkillIconRenderer';

export interface SkillImportTabProps {
  host: HostRef;
  defaultScope: SkillScope;
  defaultProjectPath: string;
  defaultAgents: SkillAgentTarget[];
  onInstalledBatch: (count: number) => void;
}

const FEATURED_20_SET = new Set<string>(GOOGLE_FEATURED_20_SLUGS);

const QUICK_REPOS = [
  {
    id: 'google-skills-official',
    name: 'Official Google Skills',
    repo: 'google/skills',
    description: '226+ official Google Cloud, Gemini, Firebase, Ads, and DevTools agent skills.',
    category: '226+ Skills',
  },
  ...ADDITIONAL_GOOGLE_SKILL_REPOS.map((item) => ({
    id: item.id,
    name: item.name,
    repo: item.repo,
    description: item.description,
    category: item.category,
  })),
  ...FEATURED_COMMUNITY_SKILL_REPOS.map((item) => ({
    id: item.id,
    name: item.name,
    repo: item.repo,
    description: item.description,
    category: item.category,
  })),
] as const;

function resolveGroup(skill: CatalogSkill): SkillGroup {
  if (skill.group && skill.group in SKILL_GROUP_META) {
    return skill.group;
  }
  return 'other';
}

function getSkillSelectionKey(skill: CatalogSkill): string {
  return skill.catalogSkillId ?? skill.id;
}

export const SkillImportTab: React.FC<SkillImportTabProps> = ({
  host,
  defaultScope,
  defaultProjectPath,
  defaultAgents,
  onInstalledBatch,
}) => {
  const { toast } = useToast();
  const { navigate } = useNavigate();

  const [sourceInput, setSourceInput] = useState('google/skills');
  const [inspectingSource, setInspectingSource] = useState<string | null>(null);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [inspectResult, setInspectResult] = useState<SkillPackageInspectResult | null>(null);

  const [filterQuery, setFilterQuery] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [scope, setScope] = useState<SkillScope>(defaultScope);
  const [projectPath, setProjectPath] = useState(defaultProjectPath);
  const [selectedAgents, setSelectedAgents] = useState<SkillAgentTarget[]>(() =>
    defaultAgents.length > 0 ? [...defaultAgents] : ['universal', 'antigravity', 'claude', 'codex']
  );

  const [copiedCmd, setCopiedCmd] = useState(false);
  const [isInstalling, setIsInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);

  const runInspect = useCallback(async (rawSource: string) => {
    const trimmed = rawSource.trim();
    if (!trimmed) return;

    setSourceInput(trimmed);
    setInspectingSource(trimmed);
    setInspectError(null);
    setInstallError(null);

    try {
      const client = await getCatalogClient();
      const result = await client.inspectSkillPackage({ source: trimmed });
      if (!result.success) {
        setInspectError(result.error.message);
        return;
      }

      const data = result.data;
      setInspectResult(data);
      setFilterQuery('');

      // Pre-select Featured 20 when inspecting large repos, otherwise select all
      const featuredMatches = data.skills.filter(
        (skill) => skill.featured || FEATURED_20_SET.has(getSkillSelectionKey(skill))
      );
      if (data.skills.length > 25 && featuredMatches.length > 0) {
        setSelectedIds(new Set(featuredMatches.map(getSkillSelectionKey)));
      } else {
        setSelectedIds(new Set(data.skills.map(getSkillSelectionKey)));
      }
    } catch (error) {
      setInspectError(error instanceof Error ? error.message : 'Failed to inspect repository');
    } finally {
      setInspectingSource(null);
    }
  }, []);

  const filteredSkills = useMemo(() => {
    if (!inspectResult) return [];
    const q = filterQuery.trim().toLowerCase();
    if (!q) return inspectResult.skills;
    return inspectResult.skills.filter(
      (skill) =>
        skill.displayName.toLowerCase().includes(q) ||
        skill.id.toLowerCase().includes(q) ||
        skill.description.toLowerCase().includes(q) ||
        (skill.category?.toLowerCase().includes(q) ?? false)
    );
  }, [filterQuery, inspectResult]);

  const toggleSkillSelection = useCallback((key: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.add(key);
      } else {
        next.delete(key);
      }
      return next;
    });
  }, []);

  const handleSelectAll = useCallback(() => {
    if (!inspectResult) return;
    setSelectedIds(new Set(filteredSkills.map(getSkillSelectionKey)));
  }, [filteredSkills, inspectResult]);

  const handleSelectFeatured20 = useCallback(() => {
    if (!inspectResult) return;
    const featured = inspectResult.skills.filter(
      (skill) => skill.featured || FEATURED_20_SET.has(getSkillSelectionKey(skill))
    );
    const target = featured.length > 0 ? featured : inspectResult.skills.slice(0, 20);
    setSelectedIds(new Set(target.map(getSkillSelectionKey)));
  }, [inspectResult]);

  const handleClearSelection = useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  const toggleAgent = useCallback((agent: SkillAgentTarget) => {
    setSelectedAgents((prev) => {
      if (prev.includes(agent)) {
        return prev.length > 1 ? prev.filter((item) => item !== agent) : prev;
      }
      return [...prev, agent];
    });
  }, []);

  const selectedList = useMemo(() => Array.from(selectedIds), [selectedIds]);

  const cliCommand = useMemo(() => {
    const pkgSource = inspectResult?.source ?? (sourceInput.trim() || 'google/skills');
    const allSelected =
      inspectResult !== null &&
      inspectResult.skills.length > 0 &&
      selectedList.length === inspectResult.skills.length;

    return buildNpxSkillsAddCommand({
      packageSource: pkgSource,
      skillNames: allSelected ? undefined : selectedList.slice(0, 12),
      scope,
      agents: selectedAgents,
      yes: true,
    });
  }, [inspectResult, scope, selectedAgents, selectedList, sourceInput]);

  const handleCopyCli = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(cliCommand);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // Clipboard may be unavailable
    }
  }, [cliCommand]);

  const handleInstallSelected = useCallback(async () => {
    if (!inspectResult || selectedList.length === 0) return;
    if (scope === 'project' && !projectPath.trim()) {
      setInstallError('Please enter a project directory path for project-scoped installation.');
      return;
    }

    setIsInstalling(true);
    setInstallError(null);

    try {
      const catalogClient = await getCatalogClient();
      const resolved = await catalogClient.resolvePackageSkills({
        source: inspectResult.source,
        skillNames: selectedList,
      });

      if (!resolved.success) {
        setInstallError(resolved.error.message);
        toast.error('Failed to resolve package skills', { description: resolved.error.message });
        return;
      }

      const payloads = resolved.data.map((payload) => ({
        ...payload,
        scope,
        projectPath: scope === 'project' ? projectPath.trim() : undefined,
        agents: selectedAgents,
      }));

      const skillsClient = await getSkillsClient();
      const batch = await skillsClient.installBatch({ host, skills: payloads });

      if (!batch.success) {
        setInstallError(batch.error.message);
        toast.error('Batch install failed', { description: batch.error.message });
        return;
      }

      const { installedCount, failed } = batch.data;
      if (failed.length > 0) {
        const failureSummary = failed
          .slice(0, 3)
          .map((item) => `${item.id}: ${item.message}`)
          .join('; ');
        setInstallError(`Installed ${installedCount}, failed ${failed.length}: ${failureSummary}`);
        toast.warning('Batch install completed with warnings', {
          description: `${installedCount} installed, ${failed.length} failed`,
        });
      } else {
        toast.success('Skills imported', {
          description: `${installedCount} skill${installedCount === 1 ? '' : 's'} installed from ${inspectResult.repo}`,
        });
      }

      onInstalledBatch(installedCount);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Batch install failed';
      setInstallError(message);
      toast.error('Batch install failed', { description: message });
    } finally {
      setIsInstalling(false);
    }
  }, [
    host,
    inspectResult,
    onInstalledBatch,
    projectPath,
    scope,
    selectedAgents,
    selectedList,
    toast,
  ]);

  const isInspecting = inspectingSource !== null;

  return (
    <div className="flex flex-col gap-5">
      {/* Repository Input Card */}
      <section className="bg-muted/30 flex flex-col gap-3 rounded-xl border border-border p-4">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <Package className="size-4 text-foreground" />
            <h2 className="text-sm font-semibold text-foreground">Import Skills Repository</h2>
            <Badge variant="outline" tone="neutral" className="font-mono text-[10px]">
              npx skills add
            </Badge>
          </div>
          <p className="text-muted-foreground text-xs">
            Inspect any GitHub repository (owner/repo or full URL) to preview and batch-install
            agent skills across your configured coding agents.
          </p>
        </div>

        <form
          className="flex flex-col gap-2 sm:flex-row"
          onSubmit={(e) => {
            e.preventDefault();
            void runInspect(sourceInput);
          }}
        >
          <Input
            value={sourceInput}
            onChange={(e) => setSourceInput(e.target.value)}
            placeholder="google/skills, android/skills, or https://github.com/owner/repo"
            className="flex-1 font-mono text-xs"
            disabled={isInspecting}
          />
          <Button type="submit" variant="primary" disabled={isInspecting || !sourceInput.trim()}>
            {isInspecting ? (
              <Loader2 className="mr-1.5 size-3.5 animate-spin" />
            ) : (
              <Search className="mr-1.5 size-3.5" />
            )}
            Inspect Package
          </Button>
        </form>

        {inspectError && (
          <div className="text-destructive flex items-start gap-2 rounded-lg border border-border bg-background px-3 py-2 text-xs">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span>{inspectError}</span>
          </div>
        )}
      </section>

      {/* Quick Official Google Repos Grid */}
      <section className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold tracking-tight text-foreground">
            Quick Official Google Repos
          </h3>
          <span className="text-muted-foreground text-[11px]">Click any repository to inspect</span>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
          {QUICK_REPOS.map((repo) => {
            const isActiveRepo = inspectResult?.repo === repo.repo;
            const isLoadingThis = inspectingSource === repo.repo;

            return (
              <button
                key={repo.id}
                type="button"
                disabled={isInspecting}
                onClick={() => void runInspect(repo.repo)}
                className={`flex flex-col gap-1.5 rounded-xl border p-3 text-left transition-colors ${
                  isActiveRepo
                    ? 'border-foreground/40 bg-background'
                    : 'bg-muted/30 hover:bg-muted/50 border-border'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-xs font-semibold text-foreground">
                    {repo.name}
                  </span>
                  {isLoadingThis ? (
                    <Loader2 className="text-muted-foreground size-3.5 shrink-0 animate-spin" />
                  ) : (
                    <Badge variant="soft" tone="info" className="shrink-0 text-[10px]">
                      {repo.category}
                    </Badge>
                  )}
                </div>
                <span className="text-muted-foreground truncate font-mono text-[11px]">
                  {repo.repo}
                </span>
                <p className="text-muted-foreground line-clamp-2 text-[11px]">{repo.description}</p>
              </button>
            );
          })}
        </div>
      </section>

      {/* Inspection Result & Batch Install Panel */}
      {inspectResult && (
        <section className="bg-muted/30 flex flex-col gap-4 rounded-xl border border-border p-4">
          {/* Result Header */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/80 pb-3">
            <div className="flex flex-wrap items-center gap-2">
              <FolderGit2 className="size-4 text-foreground" />
              <span className="font-mono text-sm font-semibold text-foreground">
                {inspectResult.repo}
              </span>
              <Badge variant="outline" tone="neutral" className="font-mono text-[10px]">
                <GitBranch className="mr-1 size-3" />
                {inspectResult.branch}
              </Badge>
              <Badge variant="soft" tone="info" className="font-mono text-[10px]">
                {inspectResult.skills.length} skills found
              </Badge>
              {inspectResult.hasIndexJson && (
                <Badge variant="soft" tone="success" className="font-mono text-[10px]">
                  index.json
                </Badge>
              )}
            </div>

            <span className="text-muted-foreground font-mono text-xs">
              {selectedList.length} selected
            </span>
          </div>

          {/* Plugin Marketplace Info Banner */}
          {inspectResult.hasPluginMarketplace && (
            <div className="flex flex-col gap-2 rounded-lg border border-border bg-background/80 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-2.5">
                <Plug className="mt-0.5 size-4 shrink-0 text-foreground" />
                <div className="text-xs">
                  <p className="font-medium text-foreground">Plugin Marketplace detected</p>
                  <p className="text-muted-foreground">
                    This repository also ships an agent plugin marketplace. You can manage full
                    plugin packs from the Plugins settings page.
                  </p>
                </div>
              </div>
              <Button
                size="sm"
                variant="secondary"
                className="shrink-0"
                onClick={() => navigate(settingsViewDef({ tab: 'plugins' }))}
              >
                Open Plugins
                <ArrowUpRight className="ml-1 size-3.5" />
              </Button>
            </div>
          )}

          {/* Selection Controls */}
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="relative flex-1 sm:max-w-sm">
              <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2" />
              <Input
                value={filterQuery}
                onChange={(e) => setFilterQuery(e.target.value)}
                placeholder="Filter inspected skills…"
                className="pl-8 text-xs"
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <Button size="sm" variant="secondary" onClick={handleSelectAll}>
                Select All
              </Button>
              <Button size="sm" variant="secondary" onClick={handleSelectFeatured20}>
                Select Featured 20
              </Button>
              <Button size="sm" variant="ghost" onClick={handleClearSelection}>
                Clear
              </Button>
            </div>
          </div>

          {/* Skills Checklist */}
          <div className="max-h-72 overflow-y-auto rounded-lg border border-border bg-background">
            {filteredSkills.length === 0 ? (
              <div className="text-muted-foreground px-4 py-8 text-center text-xs">
                No skills match &ldquo;{filterQuery}&rdquo;.
              </div>
            ) : (
              <div className="divide-y divide-border/60">
                {filteredSkills.map((skill) => {
                  const key = getSkillSelectionKey(skill);
                  const checked = selectedIds.has(key);
                  const groupMeta = SKILL_GROUP_META[resolveGroup(skill)];

                  return (
                    <label
                      key={key}
                      className="hover:bg-muted/30 flex cursor-pointer items-center gap-3 px-3 py-2 transition-colors"
                    >
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(value) => toggleSkillSelection(key, Boolean(value))}
                      />
                      <SkillIconRenderer skill={skill} size="sm" />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-xs font-medium text-foreground">
                            {skill.displayName}
                          </span>
                          <span className="text-muted-foreground truncate font-mono text-[10px]">
                            {key}
                          </span>
                          {skill.version && (
                            <span className="text-muted-foreground font-mono text-[10px]">
                              v{skill.version}
                            </span>
                          )}
                          <span
                            className="rounded px-1.5 py-0.5 font-mono text-[9px] font-semibold"
                            style={{
                              color: groupMeta.color,
                              backgroundColor: `${groupMeta.color}18`,
                            }}
                          >
                            {groupMeta.shortLabel}
                          </span>
                          {skill.installed && (
                            <Badge variant="soft" tone="success" className="text-[10px]">
                              Installed
                            </Badge>
                          )}
                        </div>
                        <p className="text-muted-foreground mt-0.5 line-clamp-1 text-[11px]">
                          {skill.description}
                        </p>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          {/* Scope & Target Agents */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {/* Scope Selector */}
            <div className="flex flex-col gap-2 rounded-lg border border-border bg-background/70 p-3">
              <span className="text-xs font-semibold text-foreground">Installation Scope</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setScope('global')}
                  className={`flex flex-1 items-center justify-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
                    scope === 'global'
                      ? 'bg-muted border-foreground/40 text-foreground'
                      : 'text-muted-foreground border-border bg-background hover:text-foreground'
                  }`}
                >
                  <Globe className="size-3.5" />
                  Global (~/)
                </button>
                <button
                  type="button"
                  onClick={() => setScope('project')}
                  className={`flex flex-1 items-center justify-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
                    scope === 'project'
                      ? 'bg-muted border-foreground/40 text-foreground'
                      : 'text-muted-foreground border-border bg-background hover:text-foreground'
                  }`}
                >
                  <FolderGit2 className="size-3.5" />
                  Project
                </button>
              </div>
              {scope === 'project' && (
                <Input
                  value={projectPath}
                  onChange={(e) => setProjectPath(e.target.value)}
                  placeholder="/path/to/your/project"
                  className="font-mono text-xs"
                />
              )}
            </div>

            {/* Agent Targets */}
            <div className="flex flex-col gap-2 rounded-lg border border-border bg-background/70 p-3">
              <span className="text-xs font-semibold text-foreground">Target Agents</span>
              <div className="flex flex-wrap gap-1.5">
                {SKILL_AGENT_TARGETS.map((target) => {
                  const active = selectedAgents.includes(target.id);
                  return (
                    <button
                      key={target.id}
                      type="button"
                      onClick={() => toggleAgent(target.id)}
                      className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                        active
                          ? 'bg-muted border-foreground/40 text-foreground'
                          : 'text-muted-foreground border-border bg-background hover:text-foreground'
                      }`}
                    >
                      <span
                        className={`size-1.5 rounded-full ${
                          active ? 'bg-foreground' : 'bg-muted-foreground/40'
                        }`}
                      />
                      {target.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Live CLI Preview */}
          <div className="flex flex-col gap-1.5">
            <span className="text-muted-foreground text-[11px] font-medium">
              Equivalent CLI command
            </span>
            <div className="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2">
              <Terminal className="text-muted-foreground size-3.5 shrink-0" />
              <code className="min-w-0 flex-1 overflow-x-auto font-mono text-xs whitespace-nowrap text-foreground">
                {cliCommand}
              </code>
              <Button
                size="sm"
                variant="secondary"
                className="h-7 shrink-0 px-2.5 text-xs"
                onClick={() => void handleCopyCli()}
              >
                {copiedCmd ? (
                  <>
                    <Check className="mr-1 size-3.5" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="mr-1 size-3.5" />
                    Copy
                  </>
                )}
              </Button>
            </div>
          </div>

          {installError && (
            <div className="text-destructive flex items-start gap-2 rounded-lg border border-border bg-background px-3 py-2 text-xs">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span>{installError}</span>
            </div>
          )}

          {/* Install Action Footer */}
          <div className="flex items-center justify-end gap-2 pt-1">
            <Button
              variant="primary"
              disabled={isInstalling || selectedList.length === 0}
              onClick={() => void handleInstallSelected()}
            >
              {isInstalling ? (
                <Loader2 className="mr-1.5 size-4 animate-spin" />
              ) : (
                <Download className="mr-1.5 size-4" />
              )}
              {isInstalling
                ? `Installing ${selectedList.length}...`
                : `Install Selected (${selectedList.length})`}
            </Button>
          </div>
        </section>
      )}
    </div>
  );
};
