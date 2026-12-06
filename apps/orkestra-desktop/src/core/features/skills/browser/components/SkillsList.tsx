import type { CatalogSkill, SkillUpdateCheckItem } from '@orkestra/core/primitives/skills/api';
import { CardGridSection } from '@orkestra/ui/react/components';
import { Loader2 } from 'lucide-react';
import React, { useCallback } from 'react';
import { SkillCard } from '@core/features/skills/browser/components/SkillCard';
import type {
  SkillUninstallOptions,
  UseSkillsResult,
} from '@core/features/skills/browser/components/useSkills';
import { useOpenModal } from '@core/manifests/browser/modal-api';

const EMPTY_SKILLS: CatalogSkill[] = [];
const EMPTY_UPDATE_STATUSES: Record<string, SkillUpdateCheckItem> = {};

type SkillsListProps = {
  skills: UseSkillsResult;
  onOpenTerminal?: (skillPath: string) => void;
  selectable?: boolean;
  mode?: 'all' | 'installed-only';
  overrideInstalledSkills?: CatalogSkill[];
};

export const SkillsList: React.FC<SkillsListProps> = ({
  skills,
  onOpenTerminal,
  selectable = false,
  mode = 'all',
  overrideInstalledSkills,
}) => {
  const openConfirm = useOpenModal('confirmActionModal');
  const openSkillDetail = useOpenModal('skillDetailModal');

  const updateStatuses = skills.updateStatuses ?? EMPTY_UPDATE_STATUSES;
  const selectedSkillIds = skills.selectedSkillIds;
  const installingSkillId = skills.installingSkillId ?? null;
  const installedList = overrideInstalledSkills ?? skills.installedSkills ?? EMPTY_SKILLS;
  const recommendedList =
    mode === 'installed-only' ? EMPTY_SKILLS : (skills.recommendedSkills ?? EMPTY_SKILLS);
  const skillShList =
    mode === 'installed-only' ? EMPTY_SKILLS : (skills.skillShSearchSkills ?? EMPTY_SKILLS);

  const handleUninstallRequest = useCallback(
    async (skillId: string, options?: SkillUninstallOptions): Promise<boolean> => {
      const displayName =
        skills.catalog?.skills.find((skill) => skill.id === skillId)?.displayName ??
        installedList.find((skill) => skill.id === skillId)?.displayName ??
        skillId;
      const outcome = await openConfirm({
        title: 'Uninstall skill?',
        description: `This will uninstall "${displayName}" from all agents. This action cannot be undone.`,
        confirmLabel: 'Uninstall',
      });
      if (!outcome.success) return false;
      return skills.uninstall(skillId, options);
    },
    [installedList, openConfirm, skills]
  );

  const handleOpenDetail = useCallback(
    (skill: CatalogSkill) => {
      const updateStatus =
        updateStatuses[skill.id] ?? (skill.installId ? updateStatuses[skill.installId] : undefined);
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
        onOpenTerminal,
      });
    },
    [
      handleUninstallRequest,
      onOpenTerminal,
      openSkillDetail,
      skills.dispatchSkill,
      skills.install,
      skills.projectPath,
      skills.scope,
      skills.syncAgents,
      skills.targetAgents,
      skills.updateSkill,
      updateStatuses,
    ]
  );

  const hasDispatch = typeof skills.dispatchSkill === 'function';

  const handleDispatch = useCallback(
    (skill: CatalogSkill) => {
      if (typeof skills.dispatchSkill === 'function') {
        void skills.dispatchSkill(skill);
      }
    },
    [skills]
  );

  const isUpdateAvailable = (skill: CatalogSkill): boolean => {
    const status =
      updateStatuses[skill.id] ?? (skill.installId ? updateStatuses[skill.installId] : undefined);
    return Boolean(skill.updateAvailable || status?.status === 'update-available');
  };

  if (skills.isLoading) {
    return (
      <div className="flex min-h-64 items-center justify-center text-foreground">
        <Loader2 className="text-muted-foreground h-6 w-6 animate-spin" />
      </div>
    );
  }

  return (
    <div className="flex flex-col text-foreground">
      <div className="flex flex-col gap-8 pt-3 pb-8">
        {installedList.length > 0 && (
          <CardGridSection title="Installed">
            {installedList.map((skill) => (
              <SkillCard
                key={`${skill.scope ?? 'global'}-${skill.id}`}
                skill={skill}
                isInstalled={true}
                onInstall={skills.install}
                onUninstall={handleUninstallRequest}
                onDispatch={hasDispatch ? handleDispatch : undefined}
                onClick={() => handleOpenDetail(skill)}
                isInstalling={installingSkillId === skill.id}
                updateAvailable={isUpdateAvailable(skill)}
              />
            ))}
          </CardGridSection>
        )}
        {recommendedList.length > 0 && (
          <CardGridSection title="Recommended">
            {recommendedList.map((skill) => (
              <SkillCard
                key={skill.id}
                skill={skill}
                isInstalled={false}
                onInstall={skills.install}
                onUninstall={handleUninstallRequest}
                onDispatch={hasDispatch ? handleDispatch : undefined}
                onClick={() => handleOpenDetail(skill)}
                isInstalling={installingSkillId === skill.id}
                selectable={selectable}
                selected={selectedSkillIds?.has(skill.id) ?? false}
                onToggleSelect={skills.toggleSelectSkill}
              />
            ))}
          </CardGridSection>
        )}
        {mode !== 'installed-only' && (skills.isSearchingSkillSh || skillShList.length > 0) && (
          <CardGridSection
            title={skills.isSearchingSkillSh ? 'Searching Skills.sh...' : 'Skills.sh'}
          >
            {skillShList.map((skill) => (
              <SkillCard
                key={skill.id}
                skill={skill}
                isInstalled={false}
                onInstall={skills.install}
                onUninstall={handleUninstallRequest}
                onDispatch={hasDispatch ? handleDispatch : undefined}
                onClick={() => handleOpenDetail(skill)}
                isInstalling={installingSkillId === skill.id}
                selectable={selectable}
                selected={selectedSkillIds?.has(skill.id) ?? false}
                onToggleSelect={skills.toggleSelectSkill}
              />
            ))}
          </CardGridSection>
        )}
      </div>
    </div>
  );
};
