import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { LOCAL_HOST_REF, type HostRef } from '@orkestra/core/primitives/host/api';
import { err, ok, type Result } from '@orkestra/shared';
import type {
  MoveTaskToProjectError,
  MoveTaskToProjectInput,
  MoveTaskToProjectSuccess,
} from '@core/features/tasks/api/wire-contract';
import type { WorkspacePlacementResolver } from '@core/features/workspaces/api/node/placement/workspace-placement-resolver';
import {
  FREE_CHAT_PROJECT_ID,
  type CreateProjectParams,
  type CreateProjectResult,
  type Project,
  type ProjectPlacementError,
} from '@core/primitives/projects/api';

export type CreateProjectOnlyInput = {
  name: string;
  parentDirectory?: string;
  path?: string;
  initGit?: boolean;
};

export type CreateProjectOnlySuccess = {
  created: boolean;
  projectId: string;
  projectName: string;
  projectPath: string;
  workspaceId: string | null;
  note: string;
};

export type CreateProjectAndMoveChatInput = {
  taskId: string;
  name: string;
  parentDirectory?: string;
  path?: string;
  initGit?: boolean;
  chatTitle?: string;
};

export type MoveChatToExistingProjectInput = {
  taskId: string;
  projectId?: string;
  projectName?: string;
  projectPath?: string;
  chatTitle?: string;
};

export type ProjectChatActionSuccess = {
  created: boolean;
  moved: boolean;
  projectId: string;
  projectName: string;
  projectPath: string;
  workspaceId: string;
  previousProjectId: string;
  taskId: string;
  taskName: string;
  conversationIds: string[];
  note: string;
};

export type ProjectChatActions = {
  createProject?(
    input: CreateProjectOnlyInput
  ): Promise<Result<CreateProjectOnlySuccess, string>>;
  createProjectAndMoveChat(
    input: CreateProjectAndMoveChatInput
  ): Promise<Result<ProjectChatActionSuccess, string>>;
  moveChatToProject(
    input: MoveChatToExistingProjectInput
  ): Promise<Result<ProjectChatActionSuccess, string>>;
};

export type ProjectChatActionsDeps = {
  placement: Pick<
    WorkspacePlacementResolver,
    'resolveRepositoriesRoot' | 'resolveRepositoryDestination'
  >;
  ensureDefaultRepositoriesRoot: (host: HostRef) => Promise<Result<string, ProjectPlacementError>>;
  createProject: (params: CreateProjectParams) => Promise<CreateProjectResult>;
  getProjectById: (projectId: string) => Promise<Project | undefined>;
  getProjectByPath: (host: HostRef, projectPath: string) => Promise<Project | undefined>;
  getProjects: () => Promise<Project[]>;
  moveTaskToProject: (
    input: MoveTaskToProjectInput
  ) => Promise<Result<MoveTaskToProjectSuccess, MoveTaskToProjectError>>;
};

export function expandLocalPath(rawPath: string, home = homedir()): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return resolve(join(home, trimmed.slice(2)));
  }
  return resolve(trimmed);
}

function normalizePathForCompare(value: string): string {
  const normalized = value.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * `orkestra-extras` MCP araçları için yerel proje klasörü oluşturma ve aktif sohbeti o projeye
 * taşıma akışlarını yürütür.
 */
export function createProjectChatActions(deps: ProjectChatActionsDeps): ProjectChatActions {
  async function moveAndFormat(
    project: Project,
    taskId: string,
    created: boolean,
    chatTitle?: string
  ): Promise<Result<ProjectChatActionSuccess, string>> {
    const moved = await deps.moveTaskToProject({
      taskId,
      toProjectId: project.id,
      ...(chatTitle ? { chatTitle } : {}),
      createdProject: created,
    });
    if (!moved.success) {
      return err(moved.error.message);
    }
    return ok({
      created,
      moved: moved.data.moved,
      projectId: project.id,
      projectName: project.name,
      projectPath: project.path,
      workspaceId: moved.data.toWorkspaceId,
      previousProjectId: moved.data.fromProjectId,
      taskId,
      taskName: moved.data.task.name,
      conversationIds: moved.data.conversationIds,
      note: created
        ? `Project "${project.name}" was created at "${project.path}", added to Sovra Projects, and this chat was moved under it. Create, edit, and run all project files inside "${project.path}".`
        : `This chat was moved under existing project "${project.name}" at "${project.path}". Create, edit, and run all project files inside "${project.path}".`,
    });
  }

  async function ensureLocalProject(input: {
    name: string;
    parentDirectory?: string;
    path?: string;
    initGit: boolean;
  }): Promise<Result<{ project: Project; created: boolean }, string>> {
    const displayName = input.name.trim();
    if (!displayName) {
      return err('Project name cannot be empty.');
    }

    let targetPath: string;
    let existingProject: Project | undefined;

    if (input.path?.trim()) {
      targetPath = expandLocalPath(input.path);
      existingProject = await deps.getProjectByPath(LOCAL_HOST_REF, targetPath);
    } else if (input.parentDirectory?.trim()) {
      const parentDir = expandLocalPath(input.parentDirectory);
      await mkdir(parentDir, { recursive: true });
      const dest = await deps.placement.resolveRepositoryDestination(
        LOCAL_HOST_REF,
        displayName,
        parentDir
      );
      if (!dest.success) {
        return err(dest.error.message);
      }
      targetPath = dest.data;
    } else {
      const ensuredRoot = await deps.ensureDefaultRepositoriesRoot(LOCAL_HOST_REF);
      if (!ensuredRoot.success) {
        return err(ensuredRoot.error.message);
      }
      const dest = await deps.placement.resolveRepositoryDestination(LOCAL_HOST_REF, displayName);
      if (!dest.success) {
        return err(dest.error.message);
      }
      targetPath = dest.data;
    }

    if (existingProject && existingProject.id !== FREE_CHAT_PROJECT_ID) {
      return ok({ project: existingProject, created: false });
    }

    await mkdir(targetPath, { recursive: true });

    const created = await deps.createProject({
      type: 'local',
      name: displayName,
      path: targetPath,
      initGitRepository: input.initGit,
    });
    if (!created.success) {
      // Yol zaten başka bir projeye bağlıysa (yarış durumu), o projeyi döndür.
      const fallback = await deps.getProjectByPath(LOCAL_HOST_REF, targetPath);
      if (fallback && fallback.id !== FREE_CHAT_PROJECT_ID) {
        return ok({ project: fallback, created: false });
      }
      const errMessage =
        'message' in created.error && typeof created.error.message === 'string'
          ? created.error.message
          : `Could not create project (${created.error.type}).`;
      return err(errMessage);
    }

    return ok({ project: created.data, created: true });
  }

  return {
    async createProject(input) {
      const ensured = await ensureLocalProject({
        name: input.name,
        parentDirectory: input.parentDirectory,
        path: input.path,
        initGit: input.initGit ?? false,
      });
      if (!ensured.success) return ensured;
      const { project, created } = ensured.data;
      return ok({
        created,
        projectId: project.id,
        projectName: project.name,
        projectPath: project.path,
        workspaceId: project.repositoryWorkspaceId ?? null,
        note: created
          ? `Project "${project.name}" was added to Sovra Projects at "${project.path}". Users can open chats directly under it in the sidebar.`
          : `Project "${project.name}" is already registered in Sovra Projects at "${project.path}".`,
      });
    },

    async createProjectAndMoveChat(input) {
      const ensured = await ensureLocalProject({
        name: input.name,
        parentDirectory: input.parentDirectory,
        path: input.path,
        initGit: input.initGit ?? true,
      });
      if (!ensured.success) return ensured;
      return moveAndFormat(ensured.data.project, input.taskId, ensured.data.created, input.chatTitle);
    },

    async moveChatToProject(input) {
      let target: Project | undefined;

      if (input.projectId?.trim()) {
        target = await deps.getProjectById(input.projectId.trim());
      } else if (input.projectPath?.trim()) {
        const expanded = expandLocalPath(input.projectPath);
        target = await deps.getProjectByPath(LOCAL_HOST_REF, expanded);
        if (!target) {
          const all = await deps.getProjects();
          const wanted = normalizePathForCompare(expanded);
          target = all.find(
            (project) =>
              project.id !== FREE_CHAT_PROJECT_ID &&
              normalizePathForCompare(project.path) === wanted
          );
        }
      } else if (input.projectName?.trim()) {
        const wanted = input.projectName.trim().toLocaleLowerCase('tr-TR');
        const all = (await deps.getProjects()).filter((p) => p.id !== FREE_CHAT_PROJECT_ID);
        target =
          all.find((p) => p.name.trim().toLocaleLowerCase('tr-TR') === wanted) ??
          all.find((p) => basename(p.path).toLocaleLowerCase('tr-TR') === wanted);
      } else {
        return err('Provide project_id, project_name, or project_path.');
      }

      if (!target || target.id === FREE_CHAT_PROJECT_ID) {
        const available = (await deps.getProjects())
          .filter((p) => p.id !== FREE_CHAT_PROJECT_ID)
          .map((p) => p.name);
        const hint =
          available.length > 0
            ? ` Available projects: ${available.join(', ')}. Use create_project_and_move_chat to create a new project.`
            : ' No existing projects found. Use create_project_and_move_chat to create a new project.';
        return err(`Target project not found.${hint}`);
      }

      return moveAndFormat(target, input.taskId, false, input.chatTitle);
    },
  };
}
