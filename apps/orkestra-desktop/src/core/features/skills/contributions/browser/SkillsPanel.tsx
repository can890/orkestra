import { sshConnectionIdOf, type HostRef } from '@orkestra/core/primitives/host/api';
import type { CatalogSkill } from '@orkestra/core/primitives/skills/api';
import { EmptyState } from '@orkestra/ui/react/components';
import { PageLayout, PillTabs, type PillTab } from '@orkestra/ui/react/patterns';
import { Badge, Button, Input } from '@orkestra/ui/react/primitives';
import {
  ArrowUpCircle,
  CheckCircle2,
  Download,
  FolderGit2,
  Globe,
  LayoutGrid,
  Loader2,
  Sparkles,
  X,
} from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';
import { SkillImportTab } from '@core/features/skills/browser/components/SkillImportTab';
import { SkillsList } from '@core/features/skills/browser/components/SkillsList';
import { SkillsStudioTab } from '@core/features/skills/browser/components/SkillsStudioTab';
import { SkillsToolbar } from '@core/features/skills/browser/components/SkillsToolbar';
import {
  useSkills,
  type SkillSourceFilter,
} from '@core/features/skills/browser/components/useSkills';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import { getHostClient } from '@core/primitives/desktop-host/browser/host-client';

type SkillsPanelTab = 'studio' | 'catalog' | 'installed' | 'import';

type SkillsPanelProps = {
  host: HostRef;
  header?: { title: string; description: string };
};

const SOURCE_FILTERS: readonly { id: SkillSourceFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'google', label: 'Google Official' },
  { id: 'featured', label: 'Featured 20' },
  { id: 'openai', label: 'OpenAI' },
  { id: 'anthropic', label: 'Anthropic' },
  { id: 'skillssh', label: 'Skills.sh' },
  { id: 'local', label: 'Local' },
];

export function SkillsPanel({ host, header }: SkillsPanelProps) {
  const [activeTab, setActiveTab] = useState<SkillsPanelTab>('studio');
  const [searchQuery, setSearchQuery] = useState('');
  const skills = useSkills({ host, searchQuery });
  const openCreateSkillModal = useOpenModal('createSkillModal');
  const openSkillDetail = useOpenModal('skillDetailModal');
  const openConfirm = useOpenModal('confirmActionModal');
  const sshConnectionId = sshConnectionIdOf(host);

  const handleSearchQueryChange = useCallback(
    (nextQuery: string) => {
      setSearchQuery(nextQuery);
      if (nextQuery.trim().length > 0 && (activeTab === 'studio' || activeTab === 'import')) {
        setActiveTab('catalog');
      }
    },
    [activeTab]
  );

  const handleOpenTerminal = useCallback(
    (skillPath: string) => {
      void getHostClient().then((client) =>
        client.openIn({
          app: 'terminal',
          path: skillPath,
          isRemote: sshConnectionId !== undefined,
          sshConnectionId,
        })
      );
    },
    [sshConnectionId]
  );

  const handleUninstallRequest = useCallback(
    async (skillId: string): Promise<boolean> => {
      const displayName =
        skills.catalog?.skills.find((skill) => skill.id === skillId)?.displayName ?? skillId;
      const outcome = await openConfirm({
        title: 'Uninstall skill?',
        description: `This will uninstall "${displayName}" from all agents. This action cannot be undone.`,
        confirmLabel: 'Uninstall',
      });
      if (!outcome.success) return false;
      return skills.uninstall(skillId);
    },
    [openConfirm, skills]
  );

  const handleOpenDetail = useCallback(
    (skill: CatalogSkill) => {
      const updateStatus =
        skills.updateStatuses[skill.id] ??
        (skill.installId ? skills.updateStatuses[skill.installId] : undefined);
      void openSkillDetail({
        skill,
        onInstall: skills.install,
        onUninstall: handleUninstallRequest,
        onSyncAgents: skills.syncAgents,
        onDispatch: skills.dispatchSkill,
        onUpdate: skills.updateSkill,
        updateStatus,
        defaultScope: skills.scope,
        defaultProjectPath: skills.projectPath,
        defaultAgents: skills.targetAgents,
        onOpenTerminal: handleOpenTerminal,
      });
    },
    [
      handleOpenTerminal,
      handleUninstallRequest,
      openSkillDetail,
      skills.dispatchSkill,
      skills.install,
      skills.projectPath,
      skills.scope,
      skills.syncAgents,
      skills.targetAgents,
      skills.updateSkill,
      skills.updateStatuses,
    ]
  );

  const updateCount = useMemo(() => {
    const seen = new Set<string>();
    for (const item of Object.values(skills.updateStatuses)) {
      if (item.status === 'update-available') {
        seen.add(item.skillId);
      }
    }
    return seen.size;
  }, [skills.updateStatuses]);

  const installedCount = useMemo(
    () => (skills.catalog?.skills ?? []).filter((skill) => skill.installed).length,
    [skills.catalog]
  );

  const filteredProjectSkills = useMemo(() => {
    const q = searchQuery.toLowerCase().trim();
    if (!q) return skills.projectSkills;
    return skills.projectSkills.filter(
      (skill) =>
        skill.displayName.toLowerCase().includes(q) ||
        skill.description.toLowerCase().includes(q) ||
        skill.id.toLowerCase().includes(q)
    );
  }, [searchQuery, skills.projectSkills]);

  const tabItems: readonly PillTab<SkillsPanelTab>[] = useMemo(
    () => [
      { value: 'studio', label: 'Studio', icon: <Sparkles className="h-3.5 w-3.5" /> },
      { value: 'catalog', label: 'Catalog', icon: <LayoutGrid className="h-3.5 w-3.5" /> },
      {
        value: 'installed',
        label: `Installed (${installedCount})`,
        icon: <CheckCircle2 className="h-3.5 w-3.5" />,
      },
      {
        value: 'import',
        label: 'Import (npx skills)',
        icon: <Download className="h-3.5 w-3.5" />,
      },
    ],
    [installedCount]
  );

  const handleInstallStudioSkill = useCallback(
    async (skill: CatalogSkill): Promise<boolean> => skills.install(skill.id),
    [skills]
  );

  const handleDispatchStudioSkill = useCallback(
    async (skill: CatalogSkill): Promise<void> => {
      await skills.dispatchSkill(skill);
    },
    [skills]
  );

  const handleInstallStarterPack = useCallback(async (): Promise<void> => {
    await skills.installStarterPack();
  }, [skills]);

  const handleInstalledBatch = useCallback(
    (_count: number) => {
      skills.refresh();
      if (skills.projectPath.trim()) {
        void skills.refetchProjectSkills();
      }
    },
    [skills]
  );

  const toolbar = (
    <SkillsToolbar
      searchQuery={searchQuery}
      onSearchQueryChange={handleSearchQueryChange}
      onRefresh={skills.refresh}
      isRefreshing={skills.isRefreshing}
      onCreateSkill={() =>
        void openCreateSkillModal({
          host,
          defaultScope: skills.scope,
          defaultProjectPath: skills.projectPath,
          defaultAgents: skills.targetAgents,
        })
      }
      onCheckUpdates={() => void skills.checkUpdates()}
      isCheckingUpdates={skills.isCheckingUpdates}
      updateCount={updateCount}
    />
  );

  return (
    <div className="flex flex-col text-foreground">
      {header ? (
        <PageLayout.Header
          sticky
          title={header.title}
          description={header.description}
          actions={toolbar}
        />
      ) : (
        toolbar
      )}

      <div className="mt-3 mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <PillTabs
          items={tabItems}
          value={activeTab}
          onValueChange={setActiveTab}
          ariaLabel="Skills sections"
        />
        {updateCount > 0 && (
          <Badge tone="warning" variant="soft" className="text-xs">
            {updateCount} update{updateCount === 1 ? '' : 's'} available
          </Badge>
        )}
      </div>

      {activeTab === 'studio' && (
        <div className="pt-2 pb-8">
          <SkillsStudioTab
            skills={skills.catalog?.skills ?? []}
            telemetry={skills.telemetry}
            isInstallingId={skills.installingSkillId}
            isInstallingStarterPack={skills.isInstallingStarterPack}
            onSelectSkillDetail={handleOpenDetail}
            onInstallSkill={handleInstallStudioSkill}
            onDispatchSkill={handleDispatchStudioSkill}
            onInstallStarterPack={handleInstallStarterPack}
            onClearTelemetry={skills.clearTelemetry}
            onOpenCatalogTab={() => setActiveTab('catalog')}
            onOpenImportTab={() => setActiveTab('import')}
          />
        </div>
      )}

      {activeTab === 'catalog' && (
        <div className="flex flex-col gap-3 pt-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {SOURCE_FILTERS.map((filter) => (
              <Button
                key={filter.id}
                type="button"
                size="sm"
                variant={skills.sourceFilter === filter.id ? 'primary' : 'secondary'}
                onClick={() => skills.setSourceFilter(filter.id)}
              >
                {filter.label}
              </Button>
            ))}
          </div>

          {skills.availableCategories.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant={skills.categoryFilter === 'all' ? 'primary' : 'ghost'}
                onClick={() => skills.setCategoryFilter('all')}
              >
                All Categories
              </Button>
              {skills.availableCategories.map((category) => (
                <Button
                  key={category}
                  type="button"
                  size="sm"
                  variant={skills.categoryFilter === category ? 'primary' : 'ghost'}
                  onClick={() => skills.setCategoryFilter(category)}
                >
                  {category}
                </Button>
              ))}
            </div>
          )}

          {skills.selectedSkillIds.size > 0 && (
            <div className="border-primary/40 bg-primary/5 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2">
              <div className="flex items-center gap-2 text-xs">
                <Badge tone="info" variant="soft">
                  {skills.selectedSkillIds.size} selected
                </Badge>
                <span className="text-foreground-muted">
                  Ready to install across {skills.targetAgents.length} target agent
                  {skills.targetAgents.length === 1 ? '' : 's'}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={skills.clearSelectedSkills}
                  disabled={skills.isInstallingBatch}
                >
                  <X className="mr-1 h-3.5 w-3.5" />
                  Clear
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  disabled={skills.isInstallingBatch}
                  onClick={() => void skills.installBatch(Array.from(skills.selectedSkillIds))}
                >
                  {skills.isInstallingBatch ? (
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Download className="mr-1.5 h-3.5 w-3.5" />
                  )}
                  {skills.isInstallingBatch
                    ? 'Installing...'
                    : `Install Selected (${skills.selectedSkillIds.size})`}
                </Button>
              </div>
            </div>
          )}

          <SkillsList skills={skills} onOpenTerminal={handleOpenTerminal} selectable />
        </div>
      )}

      {activeTab === 'installed' && (
        <div className="flex flex-col gap-3 pt-2">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background-2/50 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant={skills.scope === 'global' ? 'primary' : 'secondary'}
                onClick={() => skills.setScope('global')}
              >
                <Globe className="mr-1.5 h-3.5 w-3.5" />
                Global
              </Button>
              <Button
                type="button"
                size="sm"
                variant={skills.scope === 'project' ? 'primary' : 'secondary'}
                onClick={() => skills.setScope('project')}
              >
                <FolderGit2 className="mr-1.5 h-3.5 w-3.5" />
                Project
              </Button>

              {skills.scope === 'project' && (
                <Input
                  value={skills.projectPath}
                  onChange={(e) => skills.setProjectPath(e.target.value)}
                  placeholder="/path/to/project"
                  className="w-64 font-mono text-xs sm:w-80"
                />
              )}
            </div>

            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => void skills.checkUpdates()}
              disabled={skills.isCheckingUpdates}
            >
              <ArrowUpCircle
                className={`mr-1.5 h-3.5 w-3.5 ${skills.isCheckingUpdates ? 'animate-spin' : ''}`}
              />
              Check Updates
            </Button>
          </div>

          {skills.scope === 'project' ? (
            !skills.projectPath.trim() ? (
              <EmptyState
                label="Select a project path"
                description="Enter a project directory path above to inspect and manage project-scoped agent skills."
              />
            ) : skills.isLoadingProjectSkills ? (
              <div className="flex min-h-48 items-center justify-center">
                <Loader2 className="text-muted-foreground h-6 w-6 animate-spin" />
              </div>
            ) : filteredProjectSkills.length === 0 ? (
              <EmptyState
                label="No project skills installed"
                description="Install skills with Project scope from Catalog or Import to populate this project."
              />
            ) : (
              <SkillsList
                skills={skills}
                onOpenTerminal={handleOpenTerminal}
                mode="installed-only"
                overrideInstalledSkills={filteredProjectSkills}
              />
            )
          ) : skills.installedSkills.length === 0 && !skills.isLoading ? (
            <EmptyState
              label="No installed skills yet"
              description="Install Google Official, OpenAI, Anthropic, or Skills.sh skills from Studio or Catalog."
            />
          ) : (
            <SkillsList skills={skills} onOpenTerminal={handleOpenTerminal} mode="installed-only" />
          )}
        </div>
      )}

      {activeTab === 'import' && (
        <div className="pt-2 pb-8">
          <SkillImportTab
            host={host}
            defaultScope={skills.scope}
            defaultProjectPath={skills.projectPath}
            defaultAgents={skills.targetAgents}
            onInstalledBatch={handleInstalledBatch}
          />
        </div>
      )}
    </div>
  );
}
