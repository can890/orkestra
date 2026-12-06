import { ContextMenu, Tooltip } from '@orkestra/ui/react/primitives';
import {
  Check,
  ChevronRight,
  Copy,
  FolderClosed,
  FolderInput,
  FolderOpen,
  Loader2,
  Pencil,
  Plus,
  SlidersHorizontal,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { observer } from 'mobx-react-lite';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ConnectionStatusDot } from '@core/features/machines/contributions/browser/connection-status-dot';
import {
  isUnregisteredProject,
  type ProjectCreationStage,
} from '@core/features/projects/api/browser/stores/project';
import {
  getProjectHostAccess,
  getProjectStore,
  projectViewKind,
} from '@core/features/projects/api/browser/stores/project-selectors';
import { useConfirmDeleteProject } from '@core/features/projects/contributions/browser/use-confirm-delete-project';
import { projectViewDef } from '@core/features/projects/contributions/views';
import { getGitRepositoryStore } from '@core/features/source-control/api/browser/stores/source-control-selectors';
import { quickCreateTask } from '@core/features/tasks/api/browser/quick-create-task';
import { taskHostActionAvailability } from '@core/features/tasks/api/browser/task-state/task-selectors';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import { getSidebarStore } from '@core/features/workbench/contributions/browser/app-stores';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import { projectAvailabilityUi } from '@core/manifests/browser/project-availability-ui';
import { BoundShortcut } from '@core/primitives/keybindings/browser/shortcut';
import {
  useNavigate,
  useViewParams,
  useWorkspaceSlots,
} from '@core/primitives/navigation/browser/navigation-hooks';
import { cn } from '@core/primitives/styling/browser/cn';
import {
  copyProjectPath,
  getOpenProjectFolderLabel,
  openLocalProjectFolder,
} from './project-path-action';
import {
  isPointOverMainDropZone,
  resolveMainDropTarget,
  sidebarDragStore,
} from './sidebar-drag-store';
import {
  SidebarItemMiniButton,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuRow,
} from './sidebar-primitives';

const CREATE_DRAG_THRESHOLD_PX = 6;

const UNREGISTERED_STAGE_LABEL: Record<ProjectCreationStage, string> = {
  'creating-repo': 'Depo oluşturuluyor…',
  cloning: 'Klonlanıyor…',
  registering: 'Kaydediliyor…',
};

export const SidebarProjectItem = observer(function SidebarProjectItem({
  projectId,
}: {
  projectId: string;
}) {
  const { navigate } = useNavigate();
  const { currentView } = useWorkspaceSlots();
  const projectParams = useViewParams(projectViewDef);
  const taskParams = useViewParams(taskViewDef);
  const openCreateTaskModal = useOpenModal('taskModal');
  const confirmDeleteProject = useConfirmDeleteProject();
  const openRenameProject = useOpenModal('renameProjectModal');
  const [copiedPath, setCopiedPath] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressCreateClickRef = useRef(false);
  const cleanupCreateDragRef = useRef<(() => void) | null>(null);
  const [createDragChipPos, setCreateDragChipPos] = useState<{ x: number; y: number } | null>(null);

  const project = getProjectStore(projectId);

  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      cleanupCreateDragRef.current?.();
    },
    []
  );

  const handleCopyProjectPath = useCallback(async (targetPath: string) => {
    const ok = await copyProjectPath(targetPath);
    if (!ok) return;
    setCopiedPath(true);
    if (copiedTimerRef.current !== null) {
      clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = setTimeout(() => {
      setCopiedPath(false);
      copiedTimerRef.current = null;
    }, 1800);
  }, []);

  const prefetchRepository = useCallback(() => {
    const repo = getGitRepositoryStore(projectId);
    void repo?.localData.load();
    void repo?.remoteData.load();
  }, [projectId]);

  const currentProjectId =
    currentView === 'task'
      ? taskParams?.projectId
      : currentView === 'project'
        ? projectParams?.projectId
        : null;
  const currentTaskId = currentView === 'task' ? taskParams?.taskId : null;

  const isProjectActive = currentProjectId === projectId && !currentTaskId;

  useEffect(() => {
    if (isProjectActive) prefetchRepository();
  }, [isProjectActive, prefetchRepository]);

  const isExpanded = getSidebarStore().effectiveExpandedProjectIds.has(projectId);

  if (!project) return null;

  const sshConnectionId = project.data?.type === 'ssh' ? project.data.connectionId : null;
  const isSshProject = sshConnectionId !== null;
  const hostAccess = getProjectHostAccess(projectId);
  const hostAccessState = hostAccess?.state;
  const displayedSshConnectionState =
    !hostAccessState || hostAccessState.kind !== 'ready'
      ? hostAccessState &&
        ['connecting', 'provisioning', 'handshaking', 'attaching', 'recovering'].includes(
          hostAccessState.situation
        )
        ? 'connecting'
        : 'disconnected'
      : 'connected';
  const ProjectIcon = isSshProject ? FolderInput : isExpanded ? FolderOpen : FolderClosed;
  const projectLabel = project.name ?? 'project';
  const projectPath = project.data?.path?.trim() || null;
  const isPathActionDisabled = project.state === 'unregistered' || !projectPath;
  const openFolderLabel = getOpenProjectFolderLabel();
  const createAvailability = taskHostActionAvailability(projectId);
  const createDisabledReason =
    createAvailability.kind === 'disabled'
      ? (projectAvailabilityUi.getLiveActionDisabledReason(projectId) ??
        projectAvailabilityUi.defaultLiveActionDisabledReason)
      : undefined;
  const isCreateDisabled = project.state === 'unregistered' || Boolean(createDisabledReason);
  const navigateToProject = () => navigate(projectViewDef({ projectId }));

  const startCreateDragToBoard = (e: React.PointerEvent<HTMLButtonElement>) => {
    // Üst SortableRow'un proje satırı sürüklemesini tetiklemesini engelle; yalnızca "+" butonundan
    // yana sürükleyince bu projede yeni sohbet açılıp Panoya yerleşsin.
    e.stopPropagation();
    if (e.button !== 0 || isCreateDisabled) return;

    const startX = e.clientX;
    const startY = e.clientY;
    const dragLabel = `${projectLabel} · Yeni sohbet`;
    let dragging = false;

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onEnd, true);
      window.removeEventListener('pointercancel', onCancel, true);
      cleanupCreateDragRef.current = null;
      setCreateDragChipPos(null);
      sidebarDragStore.reset();
    };

    const onMove = (moveEvent: PointerEvent) => {
      const point = { x: moveEvent.clientX, y: moveEvent.clientY };
      if (!dragging) {
        if (Math.hypot(point.x - startX, point.y - startY) < CREATE_DRAG_THRESHOLD_PX) return;
        dragging = true;
        suppressCreateClickRef.current = true;
        prefetchRepository();
        sidebarDragStore.start(true, isPointOverMainDropZone(point), dragLabel, null);
      }
      sidebarDragStore.updatePoint(point);
      setCreateDragChipPos(point);
    };

    const onEnd = (endEvent: PointerEvent) => {
      const point = { x: endEvent.clientX, y: endEvent.clientY };
      const hit = dragging ? resolveMainDropTarget(point, null) : null;
      cleanup();
      if (hit) {
        getSidebarStore().expandProject(projectId);
        void quickCreateTask({
          projectId,
          navigate,
          reuseEmpty: false,
          dropTarget: {
            side: hit.side,
            ...(hit.targetTaskId ? { targetTaskId: hit.targetTaskId } : {}),
          },
        });
      }
      if (dragging) {
        window.setTimeout(() => {
          suppressCreateClickRef.current = false;
        }, 0);
      }
    };

    const onCancel = () => {
      cleanup();
      suppressCreateClickRef.current = false;
    };

    cleanupCreateDragRef.current?.();
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onEnd, true);
    window.addEventListener('pointercancel', onCancel, true);
    cleanupCreateDragRef.current = cleanup;
  };

  const renderSpinnerWithTooltip = () => {
    if (!isUnregisteredProject(project)) return null;
    const label =
      project.creation.kind === 'failed'
        ? 'Failed'
        : UNREGISTERED_STAGE_LABEL[project.creation.stage];
    return (
      <Tooltip.Root>
        <Tooltip.Trigger>
          <SidebarItemMiniButton type="button" disabled aria-label="Yükleniyor">
            <Loader2 className="h-4 w-4 animate-spin text-foreground/60" />
          </SidebarItemMiniButton>
        </Tooltip.Trigger>
        <Tooltip.Content>{label}</Tooltip.Content>
      </Tooltip.Root>
    );
  };

  return (
    <>
      <ContextMenu.Root>
      <ContextMenu.Trigger>
        <SidebarMenuRow
          className={cn(
            'group/row flex h-8 items-center justify-between px-2 text-[12.5px] font-medium text-foreground-muted hover:bg-foreground/[0.04] hover:text-foreground'
          )}
          data-active={isProjectActive || undefined}
          isActive={isProjectActive}
          onMouseDown={(e) => e.preventDefault()}
          onClick={navigateToProject}
        >
          <div className="flex min-w-0 flex-1 items-center gap-1">
            {project.state === 'unregistered' ? (
              renderSpinnerWithTooltip()
            ) : (
              <SidebarItemMiniButton
                type="button"
                aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${projectLabel}`}
                className="relative"
                onClick={(e) => {
                  e.stopPropagation();
                  getSidebarStore().toggleProjectExpanded(projectId);
                }}
              >
                <ProjectIcon className="absolute h-4 w-4 opacity-100 transition-opacity duration-150 group-hover/row:opacity-0" />
                <ChevronRight
                  className={cn(
                    'absolute h-4 w-4 transition-all duration-150 opacity-0 group-hover/row:opacity-100',
                    isExpanded && 'rotate-90'
                  )}
                />
              </SidebarItemMiniButton>
            )}
            <SidebarMenuAction
              aria-label={`Open project ${projectLabel}`}
              className={cn(
                'truncate transition-colors select-none',
                projectViewKind(getProjectStore(projectId)) === 'hydrating' &&
                  'text-foreground-tertiary-passive'
              )}
            >
              {isSshProject ? (
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate">{project.name}</span>
                  <ConnectionStatusDot state={displayedSshConnectionState} />
                </span>
              ) : (
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate">{project.name}</span>
                  {projectViewKind(project) === 'context_error' && (
                    <Tooltip.Root>
                      <Tooltip.Trigger>
                        <TriangleAlert className="h-3.5 w-3.5 shrink-0 text-foreground-destructive" />
                      </Tooltip.Trigger>
                      <Tooltip.Content>Proje bağlamı kullanılamıyor</Tooltip.Content>
                    </Tooltip.Root>
                  )}
                </span>
              )}
            </SidebarMenuAction>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <Tooltip.Root>
              <Tooltip.Trigger
                className="h-6"
                render={
                  <SidebarItemMiniButton
                    type="button"
                    aria-label={
                      isSshProject
                        ? `${projectLabel} dosya yolunu kopyala`
                        : `${projectLabel} klasörünü aç`
                    }
                    className={cn(
                      'opacity-55 transition-opacity duration-150 hover:opacity-100 group-hover/row:opacity-100',
                      copiedPath && 'opacity-100'
                    )}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!projectPath) return;
                      if (isSshProject) {
                        void handleCopyProjectPath(projectPath);
                      } else {
                        void openLocalProjectFolder(projectPath);
                      }
                    }}
                    disabled={isPathActionDisabled}
                  >
                    {isSshProject ? (
                      copiedPath ? (
                        <Check className="h-3.5 w-3.5 text-foreground-success" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )
                    ) : (
                      <FolderOpen className="h-3.5 w-3.5" />
                    )}
                  </SidebarItemMiniButton>
                }
              />
              <Tooltip.Content>
                <div className="flex max-w-72 flex-col gap-0.5">
                  <span>
                    {isSshProject
                      ? copiedPath
                        ? 'Dosya yolu kopyalandı'
                        : 'Dosya yolunu kopyala'
                      : openFolderLabel}
                  </span>
                  {projectPath && (
                    <span className="truncate font-mono text-[11px] opacity-70">{projectPath}</span>
                  )}
                </div>
              </Tooltip.Content>
            </Tooltip.Root>
            <Tooltip.Root>
              <Tooltip.Trigger
                className="h-6"
                render={
                  <SidebarItemMiniButton
                    type="button"
                    aria-label={
                      createDisabledReason
                        ? `${projectLabel} altında yeni sohbet. ${createDisabledReason}`
                        : `${projectLabel} altında yeni sohbet`
                    }
                    className={
                      'opacity-55 transition-opacity duration-150 group-hover/row:opacity-100 hover:opacity-100'
                    }
                    onPointerEnter={() => prefetchRepository()}
                    onPointerDown={startCreateDragToBoard}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (suppressCreateClickRef.current) {
                        suppressCreateClickRef.current = false;
                        return;
                      }
                      getSidebarStore().expandProject(projectId);
                      void quickCreateTask({ projectId, navigate });
                    }}
                    disabled={isCreateDisabled}
                  >
                    <Plus className="h-4 w-4" />
                  </SidebarItemMiniButton>
                }
              />
              <Tooltip.Content>
                {createDisabledReason ?? (
                  <div className="flex flex-col gap-0.5">
                    <span className="flex items-center gap-1.5">
                      <span>Yeni sohbet</span>
                      <BoundShortcut command="app.newTask" variant="keycaps" />
                    </span>
                    <span className="text-[11px] opacity-70">Panoya açmak için yana sürükle</span>
                  </div>
                )}
              </Tooltip.Content>
            </Tooltip.Root>
          </div>
        </SidebarMenuRow>
      </ContextMenu.Trigger>
      <ContextMenu.Content>
        <ContextMenu.Item
          disabled={project.state === 'unregistered' || !!createDisabledReason}
          onClick={() => {
            getSidebarStore().expandProject(projectId);
            void quickCreateTask({ projectId, navigate });
          }}
        >
          <Plus className="size-4" />
          Yeni sohbet
        </ContextMenu.Item>
        <ContextMenu.Item
          disabled={project.state === 'unregistered' || !!createDisabledReason}
          onClick={() => {
            void openCreateTaskModal({ projectId });
          }}
        >
          <SlidersHorizontal className="size-4" />
          Seçeneklerle Görev Oluştur…
        </ContextMenu.Item>
        <ContextMenu.Separator />
        {!isSshProject && (
          <ContextMenu.Item
            disabled={isPathActionDisabled}
            onClick={() => {
              if (projectPath) void openLocalProjectFolder(projectPath);
            }}
          >
            <FolderOpen className="size-4" />
            {openFolderLabel}
          </ContextMenu.Item>
        )}
        <ContextMenu.Item
          disabled={isPathActionDisabled}
          onClick={() => {
            if (projectPath) void handleCopyProjectPath(projectPath);
          }}
        >
          <Copy className="size-4" />
          Dosya Yolunu Kopyala
        </ContextMenu.Item>
        <ContextMenu.Separator />
        <ContextMenu.Item
          disabled={project.state === 'unregistered'}
          onClick={() => {
            void openRenameProject({ projectId, currentName: project.name ?? '' });
          }}
        >
          <Pencil className="size-4" />
          Projeyi Yeniden Adlandır
        </ContextMenu.Item>
        <ContextMenu.Separator />
        <ContextMenu.Item
          variant="destructive"
          onClick={() => {
            void confirmDeleteProject({
              projectId,
              projectLabel: project.name ?? 'this project',
            });
          }}
        >
          <Trash2 className="size-4" />
          Projeyi Kaldır
        </ContextMenu.Item>
      </ContextMenu.Content>
    </ContextMenu.Root>
      {createDragChipPos && typeof document !== 'undefined'
        ? createPortal(
            <div
              data-testid="project-create-drag-chip"
              className="pointer-events-none fixed z-[9999] flex max-w-64 items-center gap-1.5 truncate rounded-md border border-border bg-background-tertiary-2 px-2.5 py-1 text-xs font-medium text-foreground shadow-lg"
              style={{ left: createDragChipPos.x + 12, top: createDragChipPos.y + 8 }}
            >
              <Plus className="size-3.5 shrink-0 text-primary" />
              <span className="truncate">{projectLabel} · Yeni sohbet</span>
            </div>,
            document.body
          )
        : null}
    </>
  );
});

interface BaseProjectItemProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  isActive: boolean;
}

export function BaseProjectItem({ isActive, className, ...props }: BaseProjectItemProps) {
  return (
    <SidebarMenuButton
      className={cn('justify-between flex item px-1 py-1', className)}
      isActive={isActive}
      {...props}
    />
  );
}
