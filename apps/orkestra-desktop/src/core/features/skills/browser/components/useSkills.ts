import type { HostRef } from '@orkestra/core/primitives/host/api';
import {
  DEFAULT_SKILL_AGENT_TARGETS,
  GOOGLE_FEATURED_20_SLUGS,
  mergeSkillsInstalledState,
  type CatalogIndex,
  type CatalogSkill,
  type SkillAgentTarget,
  type SkillInstallPayload,
  type SkillScope,
  type SkillUpdateCheckItem,
} from '@orkestra/core/primitives/skills/api';
import { useToast } from '@orkestra/ui/react/primitives';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';
import { getCatalogClient } from '@core/features/catalog/api/browser/client';
import { log } from '@core/primitives/logging/browser/logger';
import { useDebounce } from '@core/primitives/react-hooks/browser/useDebounce';
import { captureTelemetry } from '@core/primitives/telemetry/browser/telemetry-client';
import { getSkillsClient } from '../client';
import { useInstalledSkillsLiveModel, useSkillTelemetryLiveModel } from '../live-model-hooks';

const CATALOG_QUERY_KEY = ['skills', 'catalog'] as const;
const FEATURED_SLUG_SET = new Set<string>(GOOGLE_FEATURED_20_SLUGS);

export type SkillSourceFilter =
  | 'all'
  | 'google'
  | 'featured'
  | 'openai'
  | 'anthropic'
  | 'skillssh'
  | 'local';

export interface SkillInstallOptions {
  agents?: SkillAgentTarget[];
  scope?: SkillScope;
  projectPath?: string;
}

export interface SkillUninstallOptions {
  scope?: SkillScope;
  projectPath?: string;
  agents?: SkillAgentTarget[];
}

export interface SkillSyncAgentsOptions {
  scope?: SkillScope;
  projectPath?: string;
}

function buildInstallPayloadWithOptions(
  payload: SkillInstallPayload,
  options: SkillInstallOptions | undefined,
  defaultAgents: SkillAgentTarget[],
  defaultScope: SkillScope,
  defaultProjectPath: string
): SkillInstallPayload {
  const effectiveScope = options?.scope ?? defaultScope;
  const effectiveAgents =
    options?.agents && options.agents.length > 0 ? options.agents : defaultAgents;
  const effectiveProjectPath =
    effectiveScope === 'project'
      ? (options?.projectPath ?? defaultProjectPath).trim() || undefined
      : undefined;

  return {
    ...payload,
    agents: effectiveAgents,
    scope: effectiveScope,
    projectPath: effectiveProjectPath,
  };
}

export function useSkills({ host, searchQuery = '' }: { host: HostRef; searchQuery?: string }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data: installedLiveSkills, isLoading: isLoadingInstalled } =
    useInstalledSkillsLiveModel(host);
  const { data: telemetry } = useSkillTelemetryLiveModel();

  const [sourceFilter, setSourceFilter] = useState<SkillSourceFilter>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [scope, setScope] = useState<SkillScope>('global');
  const [projectPath, setProjectPath] = useState<string>('');
  const [targetAgents, setTargetAgents] = useState<SkillAgentTarget[]>([
    ...DEFAULT_SKILL_AGENT_TARGETS,
  ]);
  const [selectedSkillIds, setSelectedSkillIds] = useState<Set<string>>(() => new Set());
  const [updateStatuses, setUpdateStatuses] = useState<Record<string, SkillUpdateCheckItem>>({});
  const [installingSkillId, setInstallingSkillId] = useState<string | null>(null);

  const { data: rawCatalog = null, isPending: isLoadingCatalog } = useQuery({
    queryKey: CATALOG_QUERY_KEY,
    queryFn: async () => {
      const client = await getCatalogClient();
      const result = await client.getSkillsCatalog(undefined);
      if (result.success) return result.data;
      throw new Error(result.error.message);
    },
  });

  const trimmedProjectPath = projectPath.trim();
  const {
    data: projectSkills = [],
    isFetching: isLoadingProjectSkills,
    refetch: refetchProjectSkills,
  } = useQuery({
    queryKey: ['skills', 'project', host, trimmedProjectPath],
    queryFn: async () => {
      const client = await getSkillsClient();
      const result = await client.listProject({ host, projectPath: trimmedProjectPath });
      if (result.success) return result.data.skills;
      throw new Error(result.error.message);
    },
    enabled: trimmedProjectPath.length > 0,
  });

  const catalog = useMemo(() => {
    if (!rawCatalog) return null;
    const merged = mergeSkillsInstalledState(rawCatalog, installedLiveSkills);
    if (Object.keys(updateStatuses).length === 0) return merged;
    return {
      ...merged,
      skills: merged.skills.map((skill) => {
        const status =
          updateStatuses[skill.id] ??
          (skill.installId ? updateStatuses[skill.installId] : undefined);
        if (!status) return skill;
        return {
          ...skill,
          updateAvailable: status.status === 'update-available',
        };
      }),
    };
  }, [rawCatalog, installedLiveSkills, updateStatuses]);

  const isLoading = isLoadingCatalog || isLoadingInstalled;

  const availableCategories = useMemo(() => {
    const categories = new Set<string>();
    for (const skill of catalog?.skills ?? []) {
      if (skill.category && skill.category.trim().length > 0) {
        categories.add(skill.category.trim());
      }
    }
    return Array.from(categories).sort((a, b) => a.localeCompare(b));
  }, [catalog]);

  const refreshMutation = useMutation({
    mutationFn: async () => {
      const client = await getCatalogClient();
      const result = await client.refreshSkillsCatalog(undefined);
      if (result.success) return result.data;
      throw new Error(result.error.message);
    },
    onSuccess: (data) => {
      queryClient.setQueryData(CATALOG_QUERY_KEY, data);
    },
    onError: (error) => {
      log.error('Failed to refresh catalog:', error);
    },
  });

  const refresh = useCallback(() => refreshMutation.mutate(), [refreshMutation]);

  const installMutation = useMutation({
    mutationFn: async ({
      skillId,
      options,
    }: {
      skillId: string;
      options?: SkillInstallOptions;
    }) => {
      setInstallingSkillId(skillId);
      try {
        const catalogClient = await getCatalogClient();
        const payload = await catalogClient.resolveSkillInstall({ skillId });
        if (!payload.success) throw new Error(payload.error.message);
        const skillPayload = buildInstallPayloadWithOptions(
          payload.data,
          options,
          targetAgents,
          scope,
          projectPath
        );
        const skillsClient = await getSkillsClient();
        const result = await skillsClient.install({ host, skill: skillPayload });
        if (!result.success) throw new Error(result.error.message);
        return skillId;
      } finally {
        setInstallingSkillId((current) => (current === skillId ? null : current));
      }
    },
    onError: (error) => {
      toast.error('Install failed', { description: error.message });
    },
    onSuccess: (skillId) => {
      const skill = queryClient
        .getQueryData<CatalogIndex>(CATALOG_QUERY_KEY)
        ?.skills.find((s) => s.id === skillId);

      captureTelemetry('skill_installed', { source: skill?.source });
      toast('Skill installed', { description: `${skillId} is now available across your agents` });
      void queryClient.invalidateQueries({ queryKey: ['skills', 'skillssh-search'] });
      void queryClient.invalidateQueries({ queryKey: ['skills', 'project', host] });
      queryClient.removeQueries({ queryKey: ['skills', 'detail'] });
    },
  });

  const install = useCallback(
    async (skillId: string, options?: SkillInstallOptions): Promise<boolean> => {
      try {
        await installMutation.mutateAsync({ skillId, options });
        return true;
      } catch {
        return false;
      }
    },
    [installMutation]
  );

  const installBatchMutation = useMutation({
    mutationFn: async ({
      skillIds,
      options,
    }: {
      skillIds: string[];
      options?: SkillInstallOptions;
    }) => {
      const catalogClient = await getCatalogClient();
      const resolvedPayloads: SkillInstallPayload[] = [];
      const resolveErrors: string[] = [];

      const chunkSize = 5;
      for (let i = 0; i < skillIds.length; i += chunkSize) {
        const chunk = skillIds.slice(i, i + chunkSize);
        const results = await Promise.all(
          chunk.map(async (skillId) => {
            const resolved = await catalogClient.resolveSkillInstall({ skillId });
            return { skillId, resolved };
          })
        );
        for (const { skillId, resolved } of results) {
          if (resolved.success) {
            resolvedPayloads.push(
              buildInstallPayloadWithOptions(
                resolved.data,
                options,
                targetAgents,
                scope,
                projectPath
              )
            );
          } else {
            resolveErrors.push(`${skillId}: ${resolved.error.message}`);
          }
        }
      }

      if (resolvedPayloads.length === 0) {
        throw new Error(resolveErrors[0] ?? 'No skills could be resolved for installation');
      }

      const skillsClient = await getSkillsClient();
      const batchResult = await skillsClient.installBatch({
        host,
        skills: resolvedPayloads,
      });
      if (!batchResult.success) throw new Error(batchResult.error.message);

      return {
        installedCount: batchResult.data.installedCount,
        failedCount: batchResult.data.failed.length + resolveErrors.length,
      };
    },
    onError: (error) => {
      toast.error('Batch install failed', { description: error.message });
    },
    onSuccess: ({ installedCount, failedCount }) => {
      captureTelemetry('skill_installed', {});
      if (failedCount > 0) {
        toast('Batch install completed with warnings', {
          description: `Installed ${installedCount} skills (${failedCount} failed)`,
        });
      } else {
        toast('Skills installed', {
          description: `${installedCount} skills installed across selected agents`,
        });
      }
      setSelectedSkillIds(new Set());
      void queryClient.invalidateQueries({ queryKey: ['skills', 'skillssh-search'] });
      void queryClient.invalidateQueries({ queryKey: ['skills', 'project', host] });
      queryClient.removeQueries({ queryKey: ['skills', 'detail'] });
    },
  });

  const installBatch = useCallback(
    async (skillIds: string[], options?: SkillInstallOptions): Promise<boolean> => {
      if (skillIds.length === 0) return false;
      try {
        const result = await installBatchMutation.mutateAsync({ skillIds, options });
        return result.installedCount > 0;
      } catch {
        return false;
      }
    },
    [installBatchMutation]
  );

  const starterPackMutation = useMutation({
    mutationFn: async (options?: SkillInstallOptions) => {
      const installedKeys = new Set<string>();
      for (const skill of installedLiveSkills) {
        installedKeys.add(skill.id);
        if (skill.installId) installedKeys.add(skill.installId);
        if (skill.catalogSkillId) installedKeys.add(skill.catalogSkillId);
      }
      for (const skill of catalog?.skills ?? []) {
        if (!skill.installed) continue;
        installedKeys.add(skill.id);
        if (skill.installId) installedKeys.add(skill.installId);
        if (skill.catalogSkillId) installedKeys.add(skill.catalogSkillId);
      }

      const missingSlugs = GOOGLE_FEATURED_20_SLUGS.filter((slug) => !installedKeys.has(slug));
      if (missingSlugs.length === 0) {
        return { installedCount: 0, alreadyComplete: true, failedCount: 0 };
      }

      const catalogClient = await getCatalogClient();
      const resolvedPayloads: SkillInstallPayload[] = [];
      let resolveFailures = 0;

      const chunkSize = 5;
      for (let i = 0; i < missingSlugs.length; i += chunkSize) {
        const chunk = missingSlugs.slice(i, i + chunkSize);
        const resolvedChunk = await Promise.all(
          chunk.map((skillId) => catalogClient.resolveSkillInstall({ skillId }))
        );
        for (const item of resolvedChunk) {
          if (item.success) {
            resolvedPayloads.push(
              buildInstallPayloadWithOptions(item.data, options, targetAgents, scope, projectPath)
            );
          } else {
            resolveFailures += 1;
          }
        }
      }

      if (resolvedPayloads.length === 0) {
        throw new Error('Could not resolve Google Featured 20 starter pack skills');
      }

      const skillsClient = await getSkillsClient();
      const result = await skillsClient.installBatch({ host, skills: resolvedPayloads });
      if (!result.success) throw new Error(result.error.message);

      return {
        installedCount: result.data.installedCount,
        alreadyComplete: false,
        failedCount: result.data.failed.length + resolveFailures,
      };
    },
    onError: (error) => {
      toast.error('Starter pack install failed', { description: error.message });
    },
    onSuccess: ({ installedCount, alreadyComplete, failedCount }) => {
      if (alreadyComplete) {
        toast('Google Starter Pack ready', {
          description: 'All 20 Featured Google skills are already installed.',
        });
        return;
      }
      captureTelemetry('skill_installed', { source: 'google' });
      toast('Google Starter Pack installed', {
        description:
          failedCount > 0
            ? `Installed ${installedCount} skills (${failedCount} failed)`
            : `Installed ${installedCount} official Google skills`,
      });
      void queryClient.invalidateQueries({ queryKey: ['skills', 'skillssh-search'] });
      void queryClient.invalidateQueries({ queryKey: ['skills', 'project', host] });
      queryClient.removeQueries({ queryKey: ['skills', 'detail'] });
    },
  });

  const installStarterPack = useCallback(
    async (options?: SkillInstallOptions): Promise<boolean> => {
      try {
        await starterPackMutation.mutateAsync(options);
        return true;
      } catch {
        return false;
      }
    },
    [starterPackMutation]
  );

  const uninstallMutation = useMutation({
    mutationFn: async ({
      skillId,
      options,
    }: {
      skillId: string;
      options?: SkillUninstallOptions;
    }) => {
      const skill =
        catalog?.skills.find((candidate) => candidate.id === skillId) ??
        installedLiveSkills.find(
          (candidate) => candidate.id === skillId || candidate.installId === skillId
        ) ??
        projectSkills.find(
          (candidate) => candidate.id === skillId || candidate.installId === skillId
        );
      const name = skill?.installId ?? skillId;
      const effectiveScope = options?.scope ?? skill?.scope;
      const effectiveProjectPath =
        effectiveScope === 'project' ? (options?.projectPath ?? skill?.projectPath) : undefined;
      const skillsClient = await getSkillsClient();
      const result = await skillsClient.remove({
        host,
        name,
        scope: effectiveScope,
        projectPath: effectiveProjectPath,
        agents: options?.agents,
      });
      if (!result.success) throw new Error(result.error.message);
      return skillId;
    },
    onError: (error) => {
      toast.error('Uninstall failed', { description: error.message });
    },
    onSuccess: () => {
      captureTelemetry('skill_uninstalled');

      toast('Skill removed', { description: 'Skill has been uninstalled' });
      void queryClient.invalidateQueries({ queryKey: ['skills', 'skillssh-search'] });
      void queryClient.invalidateQueries({ queryKey: ['skills', 'project', host] });
      queryClient.removeQueries({ queryKey: ['skills', 'detail'] });
    },
  });

  const uninstall = useCallback(
    async (skillId: string, options?: SkillUninstallOptions): Promise<boolean> => {
      try {
        await uninstallMutation.mutateAsync({ skillId, options });
        return true;
      } catch {
        return false;
      }
    },
    [uninstallMutation]
  );

  const syncAgentsMutation = useMutation({
    mutationFn: async ({
      skillId,
      agents,
      options,
    }: {
      skillId: string;
      agents: SkillAgentTarget[];
      options?: SkillSyncAgentsOptions;
    }) => {
      const skill =
        catalog?.skills.find((candidate) => candidate.id === skillId) ??
        installedLiveSkills.find(
          (candidate) => candidate.id === skillId || candidate.installId === skillId
        ) ??
        projectSkills.find(
          (candidate) => candidate.id === skillId || candidate.installId === skillId
        );
      const name = skill?.installId ?? skillId;
      const effectiveScope = options?.scope ?? skill?.scope ?? 'global';
      const effectiveProjectPath =
        effectiveScope === 'project'
          ? (options?.projectPath ?? skill?.projectPath ?? projectPath).trim() || undefined
          : undefined;
      const skillsClient = await getSkillsClient();
      const result = await skillsClient.syncAgents({
        host,
        name,
        agents,
        scope: effectiveScope,
        projectPath: effectiveProjectPath,
      });
      if (!result.success) throw new Error(result.error.message);
      return { skillId, agents };
    },
    onError: (error) => {
      toast.error('Agent sync failed', { description: error.message });
    },
    onSuccess: ({ skillId, agents }) => {
      toast('Agents synced', {
        description: `${skillId} synced to ${agents.length} target${agents.length === 1 ? '' : 's'}`,
      });
      void queryClient.invalidateQueries({ queryKey: ['skills', 'project', host] });
      queryClient.removeQueries({ queryKey: ['skills', 'detail'] });
    },
  });

  const syncAgents = useCallback(
    async (
      skillId: string,
      agents: SkillAgentTarget[],
      options?: SkillSyncAgentsOptions
    ): Promise<boolean> => {
      try {
        await syncAgentsMutation.mutateAsync({ skillId, agents, options });
        return true;
      } catch {
        return false;
      }
    },
    [syncAgentsMutation]
  );

  const checkUpdatesMutation = useMutation({
    mutationFn: async () => {
      const installedToCheck =
        scope === 'project' && projectSkills.length > 0 ? projectSkills : installedLiveSkills;
      const client = await getCatalogClient();
      const result = await client.checkSkillUpdates({ installed: installedToCheck });
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
    onError: (error) => {
      toast.error('Update check failed', { description: error.message });
    },
    onSuccess: (items) => {
      const nextMap: Record<string, SkillUpdateCheckItem> = {};
      let updatesAvailable = 0;
      for (const item of items) {
        nextMap[item.skillId] = item;
        if (item.installId) nextMap[item.installId] = item;
        if (item.status === 'update-available') updatesAvailable += 1;
      }
      setUpdateStatuses(nextMap);
      toast(
        updatesAvailable > 0
          ? `${updatesAvailable} update${updatesAvailable === 1 ? '' : 's'} available`
          : 'Skills are up to date',
        {
          description:
            updatesAvailable > 0
              ? 'Open a skill with an update badge to upgrade it.'
              : `Checked ${items.length} installed skill${items.length === 1 ? '' : 's'}.`,
        }
      );
    },
  });

  const checkUpdates = useCallback(async (): Promise<SkillUpdateCheckItem[]> => {
    try {
      return await checkUpdatesMutation.mutateAsync();
    } catch {
      return [];
    }
  }, [checkUpdatesMutation]);

  const updateSkill = useCallback(
    async (skill: CatalogSkill): Promise<boolean> => {
      const ok = await install(skill.id, {
        agents: skill.agents && skill.agents.length > 0 ? skill.agents : targetAgents,
        scope: skill.scope ?? 'global',
        projectPath: skill.projectPath,
      });
      if (ok) {
        setUpdateStatuses((prev) => {
          const next = { ...prev };
          const existing = next[skill.id] ?? (skill.installId ? next[skill.installId] : undefined);
          if (existing) {
            const updated: SkillUpdateCheckItem = {
              ...existing,
              currentVersion: existing.latestVersion ?? existing.currentVersion,
              currentHash: existing.latestHash ?? existing.currentHash,
              status: 'up-to-date',
            };
            next[skill.id] = updated;
            if (skill.installId) next[skill.installId] = updated;
          }
          return next;
        });
        void getSkillsClient().then((client) =>
          client.recordActivity({
            skillId: skill.id,
            skillName: skill.displayName,
            category: skill.category,
            group: skill.group ?? 'other',
            version: skill.version ?? skill.installedVersion,
            status: 'ok',
            trigger: 'update',
            detail: 'skill-updated',
          })
        );
      }
      return ok;
    },
    [install, targetAgents]
  );

  const dispatchSkill = useCallback(
    async (skill: CatalogSkill): Promise<boolean> => {
      const prompt =
        skill.defaultPrompt?.trim() ||
        `Use the ${skill.id} skill (${skill.displayName}) to help with: `;

      try {
        const skillsClient = await getSkillsClient();
        await skillsClient.recordActivity({
          skillId: skill.id,
          skillName: skill.displayName,
          category: skill.category,
          group: skill.group ?? 'other',
          version: skill.version ?? skill.installedVersion,
          status: 'ok',
          trigger: 'dispatch',
          detail: 'studio-dispatch',
        });
      } catch (error) {
        log.error('Failed to record skill dispatch activity:', error);
      }

      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(prompt);
        }
      } catch (error) {
        log.error('Failed to copy skill prompt to clipboard:', error);
      }

      toast('Skill prompt copied', {
        description: `Dispatched ${skill.displayName} — paste into any agent chat.`,
      });
      return true;
    },
    [toast]
  );

  const clearTelemetry = useCallback(async (): Promise<void> => {
    try {
      const skillsClient = await getSkillsClient();
      const result = await skillsClient.clearActivity(undefined);
      if (!result.success) {
        toast.error('Failed to clear activity', { description: result.error.message });
      }
    } catch (error) {
      log.error('Failed to clear skill telemetry:', error);
    }
  }, [toast]);

  const toggleSelectSkill = useCallback((skillId: string) => {
    setSelectedSkillIds((prev) => {
      const next = new Set(prev);
      if (next.has(skillId)) {
        next.delete(skillId);
      } else {
        next.add(skillId);
      }
      return next;
    });
  }, []);

  const clearSelectedSkills = useCallback(() => {
    setSelectedSkillIds(new Set());
  }, []);

  const skillShQuery = useDebounce(searchQuery.trim(), 300);
  const { data: skillShSkills = [], isFetching: isSearchingSkillSh } = useQuery({
    queryKey: ['skills', 'skillssh-search', skillShQuery],
    queryFn: async () => {
      const client = await getCatalogClient();
      const result = await client.searchSkillSh({ query: skillShQuery });
      if (result.success) return result.data;
      throw new Error(result.error.message);
    },
    enabled: skillShQuery.length >= 2,
    staleTime: 60_000,
  });

  const mergedSkillShSkills = useMemo(() => {
    const index: CatalogIndex = {
      version: rawCatalog?.version ?? 0,
      lastUpdated: rawCatalog?.lastUpdated ?? new Date(0).toISOString(),
      skills: skillShSkills,
    };
    return mergeSkillsInstalledState(index, installedLiveSkills).skills;
  }, [rawCatalog, skillShSkills, installedLiveSkills]);

  const filteredSkills = useMemo(() => {
    if (!catalog) return [];
    const q = searchQuery.toLowerCase().trim();
    const filtered = catalog.skills.filter((s) => {
      if (sourceFilter === 'featured') {
        if (!s.featured && !FEATURED_SLUG_SET.has(s.id)) return false;
      } else if (sourceFilter !== 'all') {
        if (s.source !== sourceFilter) return false;
      }

      if (categoryFilter !== 'all') {
        if (s.category !== categoryFilter) return false;
      }

      if (!q) return true;
      return (
        s.displayName.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q) ||
        (s.category?.toLowerCase().includes(q) ?? false) ||
        (s.publisher?.toLowerCase().includes(q) ?? false) ||
        (s.repo?.toLowerCase().includes(q) ?? false)
      );
    });

    if (sourceFilter === 'featured') {
      return [...filtered].sort((a, b) => (a.featuredRank ?? 999) - (b.featuredRank ?? 999));
    }
    return filtered;
  }, [catalog, searchQuery, sourceFilter, categoryFilter]);

  const installedSkills = useMemo(
    () => filteredSkills.filter((s) => s.installed),
    [filteredSkills]
  );

  const recommendedSkills = useMemo(
    () => filteredSkills.filter((s) => !s.installed),
    [filteredSkills]
  );

  const skillShSearchSkills = useMemo(() => {
    if (sourceFilter !== 'all' && sourceFilter !== 'skillssh') return [];
    const installedKeys = new Set<string>();
    for (const skill of catalog?.skills ?? []) {
      if (!skill.installed) continue;
      installedKeys.add(skill.id);
      if (skill.installId) installedKeys.add(skill.installId);
    }

    return mergedSkillShSkills.filter(
      (skill) =>
        !skill.installed &&
        !installedKeys.has(skill.id) &&
        (!skill.installId || !installedKeys.has(skill.installId))
    );
  }, [catalog, mergedSkillShSkills, sourceFilter]);

  return {
    catalog,
    isLoading,
    isRefreshing: refreshMutation.isPending,
    searchQuery,
    filteredSkills,
    installedSkills,
    recommendedSkills,
    skillShSearchSkills,
    isSearchingSkillSh,
    refresh,
    install,
    uninstall,
    telemetry,
    clearTelemetry,
    sourceFilter,
    setSourceFilter,
    categoryFilter,
    setCategoryFilter,
    availableCategories,
    scope,
    setScope,
    projectPath,
    setProjectPath,
    projectSkills,
    isLoadingProjectSkills,
    refetchProjectSkills,
    targetAgents,
    setTargetAgents,
    selectedSkillIds,
    toggleSelectSkill,
    clearSelectedSkills,
    installBatch,
    isInstallingBatch: installBatchMutation.isPending,
    installStarterPack,
    syncAgents,
    checkUpdates,
    updateStatuses,
    isCheckingUpdates: checkUpdatesMutation.isPending,
    updateSkill,
    dispatchSkill,
    installingSkillId,
    isInstallingStarterPack: starterPackMutation.isPending,
  };
}

export type UseSkillsResult = ReturnType<typeof useSkills>;
