import type { GitChange } from '@orkestra/core/runtimes/git/api';
import { EmptyState } from '@orkestra/ui/react/components';
import { Button, toast } from '@orkestra/ui/react/primitives';
import { FlaskConicalOff, Plus, Undo2 } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { gitCheckoutStoreToken } from '@core/features/source-control/contributions/browser/workspace-store-tokens';
import { formatErrorType } from '@core/features/tasks/api/browser/utils';
import {
  useTaskComposition,
  useWorkspace,
} from '@core/features/workbench/api/browser/task-composition-context';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import { HEAD_REF } from '@core/primitives/git/api';
import { commitRef } from '@core/primitives/git/api';
import { activeDiffEntry } from '../pane-selectors';
import { ActionCard } from './components/action-card';
import { ChangesListOrTree } from './components/changes-list-or-tree';
import { ChangesViewModeToggle } from './components/changes-view-mode-toggle';
import { CommitCard } from './components/commit-card';
import { SectionHeader } from './components/section-header';
import { useChangesViewMode } from './hooks/use-changes-view-mode';
import { usePrefetchDiffModels } from './hooks/use-prefetch-diff-models';

/** Always-visible header row; rendered as a direct child of the sections group. */
export const UnstagedSectionHeader = observer(function UnstagedSectionHeader() {
  const taskView = useTaskComposition();
  const changesView = taskView.diffView?.changesView;
  const { mode: viewMode, setMode: setViewMode } = useChangesViewMode('unstaged');

  if (!changesView) return null;

  return (
    <SectionHeader
      label="Changed"
      collapsed={!changesView.expandedSections.unstaged}
      onToggleCollapsed={() => changesView.toggleExpanded('unstaged')}
      count={changesView.visibleUnstagedChanges.length}
      selectionState={changesView.unstagedSelectionState}
      onToggleAll={() => changesView.toggleAllUnstaged()}
      actions={
        <div className="flex items-center gap-1">
          <Button
            type="button"
            size="xs"
            icon
            variant={changesView.hideTestFiles ? 'secondary' : 'ghost'}
            onClick={(e) => {
              e.stopPropagation();
              changesView.toggleHideTestFiles();
            }}
            title={
              changesView.hideTestFiles
                ? 'Test dosyaları gizli (göstermek için tıklayın)'
                : 'Diff listesinde test dosyalarını gizle'
            }
            aria-label="Test dosyalarını gizle"
            aria-pressed={changesView.hideTestFiles}
          >
            <FlaskConicalOff className="size-3" />
          </Button>
          <ChangesViewModeToggle value={viewMode} onChange={setViewMode} label="Changed" />
        </div>
      }
    />
  );
});

/** Section body; mounted inside a Resizable.Panel only while the section is expanded. */
export const UnstagedSectionBody = observer(function UnstagedSectionBody() {
  const taskView = useTaskComposition();
  const workspace = useWorkspace();
  const git = workspace.get(gitCheckoutStoreToken);
  const diffView = taskView.diffView;
  const changesView = diffView?.changesView;

  const rawChanges = git.unstagedFileChanges;
  const changes = changesView?.visibleUnstagedChanges ?? rawChanges;
  const hasChanges = changes.length > 0;
  const hasStagedChanges = git.stagedFileChanges.length > 0;

  const _activeDiff = activeDiffEntry(taskView.activePane);
  const activePath = _activeDiff?.diffGroup === 'disk' ? _activeDiff.path : undefined;

  const prefetch = usePrefetchDiffModels('disk', HEAD_REF);

  const { mode: viewMode } = useChangesViewMode('unstaged');

  const openConfirmActionModal = useOpenModal('confirmActionModal');

  if (!diffView || !changesView) return null;

  const handleSelectChange = (change: GitChange) => {
    taskView.activePane.open(
      'diff',
      {
        activeFile: {
          path: change.path,
          type: 'disk',
          group: 'disk',
          originalRef: commitRef('HEAD'),
        },
        status: change.status,
      },
      { preview: true }
    );
  };

  const handleDoubleClickChange = (change: GitChange) => {
    taskView.activePane.open(
      'diff',
      {
        activeFile: {
          path: change.path,
          type: 'disk',
          group: 'disk',
          originalRef: commitRef('HEAD'),
        },
        status: change.status,
      },
      { preview: false }
    );
  };

  const handleDiscardSelection = () => {
    const paths = [...changesView.unstagedSelection];
    void (async () => {
      const outcome = await openConfirmActionModal({
        title: 'Discard Files Changes',
        variant: 'destructive',
        description:
          'Are you sure you want to discard the changes to the selected files? This can not be undone.',
      });
      if (!outcome.success) return;

      const result = await git.discardFiles(paths);
      if (!result.success) {
        toast.error(`Failed to discard changes: ${formatErrorType(result.error)} `);
        return;
      }
      changesView.removeUnstagedSelection(paths);
    })();
  };

  const handleDiscardAll = () => {
    const paths = changesView.filteredPaths;
    if (paths?.length === 0) return;
    void (async () => {
      const outcome = await openConfirmActionModal({
        title: paths ? 'Görünen değişiklikleri geri al' : 'Discard All Changes',
        variant: 'destructive',
        description: paths
          ? `Görünen ${paths.length} dosyadaki değişiklikler silinecek. Gizli test dosyaları korunacak. Bu işlem geri alınamaz.`
          : 'Are you sure you want to discard all changes? This can not be undone.',
      });
      if (!outcome.success) return;

      const result = paths ? await git.discardFiles(paths) : await git.discardAllFiles();
      if (!result.success) {
        toast.error(`Failed to discard changes: ${formatErrorType(result.error)} `);
      }
    })();
  };

  const handleStageSelection = () => {
    const paths = [...changesView.unstagedSelection];
    void git.stageFiles(paths).then((result) => {
      if (!result.success) {
        toast.error(`Failed to stage changes: ${formatErrorType(result.error)} `);
        return;
      }
      changesView.removeUnstagedSelection(paths);
    });
  };

  const handleStageAll = () => {
    void changesView.stageVisibleFiles().then((result) => {
      if (result && !result.success) {
        toast.error(`Failed to stage changes: ${formatErrorType(result.error)} `);
      }
    });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {!hasChanges && rawChanges.length > 0 ? (
        <EmptyState
          label="Test dosyaları gizli"
          description="Tüm değişiklikler filtreyle gizlendi."
        />
      ) : !hasChanges ? (
        <EmptyState label="Working tree clean" description="No uncommitted file changes." />
      ) : null}
      {hasChanges && (
        <ActionCard
          selectedCount={changesView.unstagedSelection.size}
          selectionActions={
            <>
              <Button
                variant="link"
                size="xs"
                onClick={handleDiscardSelection}
                title="Discard selected files"
                className="text-foreground-destructive"
              >
                <Undo2 className="size-3" />
                Discard
              </Button>
              <Button
                variant="secondary"
                size="xs"
                onClick={handleStageSelection}
                title="Stage selected files"
              >
                <Plus className="size-3" />
                Stage
              </Button>
            </>
          }
          generalActions={
            <>
              <Button
                variant="link"
                size="xs"
                disabled={!hasChanges}
                onClick={handleDiscardAll}
                title={
                  changesView.hideTestFiles
                    ? 'Görünen değişiklikleri geri al'
                    : 'Discard all changes'
                }
                className="text-foreground-destructive"
              >
                <Undo2 className="size-3" />
                {changesView.hideTestFiles ? 'Görünenleri geri al' : 'Discard all'}
              </Button>
              <Button
                variant="secondary"
                size="xs"
                disabled={!hasChanges}
                onClick={handleStageAll}
                title={changesView.hideTestFiles ? 'Görünenleri hazırla' : 'Stage all changes'}
              >
                <Plus className="size-3" />
                {changesView.hideTestFiles ? 'Görünenleri hazırla' : 'Stage all'}
              </Button>
            </>
          }
        />
      )}
      <div className="min-h-0 flex-1 px-1">
        <ChangesListOrTree
          viewMode={viewMode}
          changes={changes}
          rootPath={workspace.path}
          isSelected={(path) => changesView.unstagedSelection.has(path)}
          onToggleSelect={(path) => changesView.toggleUnstagedItem(path)}
          activePath={activePath}
          onSelectChange={handleSelectChange}
          onDoubleClickChange={handleDoubleClickChange}
          onPrefetch={(change) => prefetch(change.path)}
        />
      </div>
      {hasChanges && !hasStagedChanges && <CommitCard autoStage />}
    </div>
  );
});
