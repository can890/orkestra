import { SettingsCard } from '@orkestra/ui/react/patterns';
import { Select, SeparatedList, Switch } from '@orkestra/ui/react/primitives';
import React from 'react';
import { useAppSettingsKey } from '@core/features/settings/api/browser/use-app-settings-key';
import {
  SIDEBAR_PROJECT_VISIBLE_TASKS_DEFAULT,
  SIDEBAR_PROJECT_VISIBLE_TASKS_MAX,
} from '@core/primitives/app-settings/api';
import { ResetToDefaultButton } from './ResetToDefaultButton';
import { SettingRow } from './SettingRow';

/** Seçilebilir proje başı sohbet sayıları: 0–10 tek tek, sonra 15 ve 20. */
const PROJECT_VISIBLE_TASK_OPTIONS: readonly number[] = [
  ...Array.from({ length: 11 }, (_, index) => index),
  15,
  SIDEBAR_PROJECT_VISIBLE_TASKS_MAX,
];

function projectVisibleTasksLabel(count: number): string {
  return count === 0 ? '0 (yalnızca çalışanlar)' : String(count);
}

const SidebarMetadataSettingsCard: React.FC = () => {
  const {
    value: interfaceSettings,
    update,
    isLoading,
    isSaving,
    isFieldOverridden,
    resetField,
  } = useAppSettingsKey('interface');

  const busy = isLoading || isSaving;
  const showLineChanges = interfaceSettings?.showLeftSidebarLineChanges ?? true;
  const showPrStatus = interfaceSettings?.showLeftSidebarPrStatus ?? true;
  const showTimestamps = interfaceSettings?.showLeftSidebarTimestamps ?? true;
  const projectVisibleTasks =
    interfaceSettings?.sidebarProjectVisibleTasks ?? SIDEBAR_PROJECT_VISIBLE_TASKS_DEFAULT;

  return (
    <SettingsCard>
      <SeparatedList gap="1rem" direction="column">
        <SettingRow
          title="Proje başına görünen sohbet"
          description="Sol kenar çubuğunda her projenin altında kaç sohbet görüneceği. Kalanlar “Daha fazla göster” ile açılır; şu an çalışan sohbetler bu sayıdan bağımsız olarak her zaman görünür."
          control={
            <>
              <ResetToDefaultButton
                visible={isFieldOverridden('sidebarProjectVisibleTasks')}
                defaultLabel={String(SIDEBAR_PROJECT_VISIBLE_TASKS_DEFAULT)}
                onReset={() => resetField('sidebarProjectVisibleTasks')}
                disabled={busy}
              />
              <Select.Root
                value={String(projectVisibleTasks)}
                onValueChange={(value) => {
                  const next = Number(value);
                  if (Number.isInteger(next) && next >= 0) {
                    update({ sidebarProjectVisibleTasks: next });
                  }
                }}
                disabled={busy}
              >
                <Select.Trigger aria-label="Proje başına görünen sohbet sayısı">
                  <Select.Value>{projectVisibleTasksLabel(projectVisibleTasks)}</Select.Value>
                </Select.Trigger>
                <Select.Content>
                  {PROJECT_VISIBLE_TASK_OPTIONS.map((count) => (
                    <Select.Item key={count} value={String(count)}>
                      {projectVisibleTasksLabel(count)}
                    </Select.Item>
                  ))}
                </Select.Content>
              </Select.Root>
            </>
          }
        />
        <SettingRow
          title="Left sidebar line changes"
          description="Show added and removed line counts for tasks in the left sidebar."
          control={
            <>
              <ResetToDefaultButton
                visible={isFieldOverridden('showLeftSidebarLineChanges')}
                defaultLabel="on"
                onReset={() => resetField('showLeftSidebarLineChanges')}
                disabled={busy}
              />
              <Switch
                checked={showLineChanges}
                onCheckedChange={(checked) => update({ showLeftSidebarLineChanges: checked })}
                disabled={busy}
                aria-label="Show left sidebar line changes"
              />
            </>
          }
        />
        <SettingRow
          title="Left sidebar PR status"
          description="Show GitHub PR merge and status icons for tasks in the left sidebar."
          control={
            <>
              <ResetToDefaultButton
                visible={isFieldOverridden('showLeftSidebarPrStatus')}
                defaultLabel="on"
                onReset={() => resetField('showLeftSidebarPrStatus')}
                disabled={busy}
              />
              <Switch
                checked={showPrStatus}
                onCheckedChange={(checked) => update({ showLeftSidebarPrStatus: checked })}
                disabled={busy}
                aria-label="Show left sidebar PR status"
              />
            </>
          }
        />
        <SettingRow
          title="Left sidebar timestamps"
          description="Show the relative task timestamp in the left sidebar."
          control={
            <>
              <ResetToDefaultButton
                visible={isFieldOverridden('showLeftSidebarTimestamps')}
                defaultLabel="on"
                onReset={() => resetField('showLeftSidebarTimestamps')}
                disabled={busy}
              />
              <Switch
                checked={showTimestamps}
                onCheckedChange={(checked) => update({ showLeftSidebarTimestamps: checked })}
                disabled={busy}
                aria-label="Show left sidebar timestamps"
              />
            </>
          }
        />
      </SeparatedList>
    </SettingsCard>
  );
};

export default SidebarMetadataSettingsCard;
