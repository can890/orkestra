import { openFixture } from '@tooling/utils/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conversationRegistryTable as conversations } from '@core/features/conversations/api/node/registry';
import { workspaceRegistryTable as workspaces } from '@core/features/workspaces/api/node/registry';
import { FREE_CHAT_PROJECT_ID } from '@core/primitives/projects/api';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { projects, tasks, terminals } from '@core/services/app-db/node/schema';
import { taskWireEvents } from '../event-host';
import { moveTaskToProject } from './moveTaskToProject';

describe('moveTaskToProject', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;

  beforeEach(async () => {
    fixture = await openFixture('empty');
    await fixture.db.insert(workspaces).values([
      {
        id: 'ws-free',
        type: 'local',
        kind: 'repository',
        location: 'local',
        path: '/Users/test/.local/share/orkestra/free-chats',
      },
      {
        id: 'ws-target',
        type: 'local',
        kind: 'repository',
        location: 'local',
        path: '/Users/test/orkestra/repositories/fatura-takip',
      },
    ]);
    await fixture.db.insert(projects).values([
      {
        id: FREE_CHAT_PROJECT_ID,
        name: 'Sohbetler',
        repositoryWorkspaceId: 'ws-free',
      },
      {
        id: 'proj-target',
        name: 'Fatura Takip',
        repositoryWorkspaceId: 'ws-target',
      },
    ]);
    await fixture.db.insert(tasks).values({
      id: 'task-1',
      projectId: FREE_CHAT_PROJECT_ID,
      name: 'Yeni sohbet',
      status: 'in_progress',
      workspaceId: 'ws-free',
      type: 'task',
    });
    await fixture.db.insert(conversations).values({
      id: 'conv-1',
      projectId: FREE_CHAT_PROJECT_ID,
      taskId: 'task-1',
      title: 'Antigravity',
      provider: 'antigravity',
      type: 'acp',
      cwd: '/Users/test/.local/share/orkestra/free-chats',
      workspacePath: '/Users/test/.local/share/orkestra/free-chats',
      location: 'local',
    });
    await fixture.db.insert(terminals).values({
      id: 'term-1',
      projectId: FREE_CHAT_PROJECT_ID,
      taskId: 'task-1',
      name: 'Terminal',
      shellId: 'system',
    });
  });

  afterEach(() => {
    fixture.close();
    vi.restoreAllMocks();
  });

  it('moves a free chat task, its conversations, and terminals into the target project', async () => {
    const rebindTaskProject = vi.fn(() => true);
    const emit = vi.spyOn(taskWireEvents, 'emit');
    const pokeTasks = vi.spyOn(appDbPokes.tasks, 'poke');
    const pokeConvs = vi.spyOn(appDbPokes.conversations, 'poke');

    const result = await moveTaskToProject(
      { db: fixture.db, sessions: { rebindTaskProject } },
      { taskId: 'task-1', toProjectId: 'proj-target', createdProject: true }
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({
      fromProjectId: FREE_CHAT_PROJECT_ID,
      toProjectId: 'proj-target',
      toProjectName: 'Fatura Takip',
      toProjectPath: '/Users/test/orkestra/repositories/fatura-takip',
      toWorkspaceId: 'ws-target',
      conversationIds: ['conv-1'],
      moved: true,
    });
    // Yer tutucu "Yeni sohbet" başlığı yeni proje adına terfi ettirilir.
    expect(result.data.task.name).toBe('Fatura Takip');

    const [taskRow] = await fixture.db.select().from(tasks).where(eq(tasks.id, 'task-1'));
    expect(taskRow?.projectId).toBe('proj-target');
    expect(taskRow?.workspaceId).toBe('ws-target');
    expect(taskRow?.name).toBe('Fatura Takip');

    const [convRow] = await fixture.db
      .select()
      .from(conversations)
      .where(eq(conversations.id, 'conv-1'));
    expect(convRow?.projectId).toBe('proj-target');
    expect(convRow?.taskId).toBe('task-1');
    expect(convRow?.workspacePath).toBe('/Users/test/orkestra/repositories/fatura-takip');
    expect(convRow?.cwd).toBe('/Users/test/orkestra/repositories/fatura-takip');

    const [termRow] = await fixture.db.select().from(terminals).where(eq(terminals.id, 'term-1'));
    expect(termRow?.projectId).toBe('proj-target');

    expect(rebindTaskProject).toHaveBeenCalledWith(
      'task-1',
      expect.objectContaining({
        projectId: 'proj-target',
        workspaceId: 'ws-target',
      })
    );
    expect(emit).toHaveBeenCalledWith(undefined, {
      type: 'task-moved',
      taskId: 'task-1',
      fromProjectId: FREE_CHAT_PROJECT_ID,
      toProjectId: 'proj-target',
      toProjectName: 'Fatura Takip',
      toProjectPath: '/Users/test/orkestra/repositories/fatura-takip',
      toWorkspaceId: 'ws-target',
      createdProject: true,
    });
    expect(pokeTasks).toHaveBeenCalledWith({ projectId: 'proj-target', taskId: 'task-1' });
    expect(pokeTasks).toHaveBeenCalledWith({
      projectId: FREE_CHAT_PROJECT_ID,
      taskId: 'task-1',
    });
    expect(pokeConvs).toHaveBeenCalledWith({ projectId: 'proj-target', taskId: 'task-1' });
  });

  it('preserves a custom task title and rejects moving into the free chat project', async () => {
    await fixture.db
      .update(tasks)
      .set({ name: 'İlk mimari konuşma' })
      .where(eq(tasks.id, 'task-1'));

    const rejected = await moveTaskToProject(
      { db: fixture.db, sessions: { rebindTaskProject: vi.fn(() => false) } },
      { taskId: 'task-1', toProjectId: FREE_CHAT_PROJECT_ID }
    );
    expect(rejected.success).toBe(false);

    const moved = await moveTaskToProject(
      { db: fixture.db, sessions: { rebindTaskProject: vi.fn(() => false) } },
      { taskId: 'task-1', toProjectId: 'proj-target' }
    );
    expect(moved.success).toBe(true);
    if (!moved.success) return;
    expect(moved.data.task.name).toBe('İlk mimari konuşma');
  });
});
