import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_REF } from '@orkestra/core/primitives/host/api';
import { ok } from '@orkestra/shared';
import { noopLogger } from '@orkestra/shared/logger';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FREE_CHAT_PROJECT_ID } from '@core/primitives/projects/api';
import {
  T3AgentTools,
  parseSecretDialogOutput,
  purgeLeftoverSecretFiles,
} from './t3-agent-tools';

describe('parseSecretDialogOutput', () => {
  it('returns the typed value only when the user pressed Gönder', () => {
    expect(parseSecretDialogOutput('button returned:Gönder, text returned:s3cr3t\n')).toBe(
      's3cr3t'
    );
    // Değerin içinde aynı kalıp geçse de bütünüyle korunur.
    expect(
      parseSecretDialogOutput('button returned:Gönder, text returned:a, text returned:b')
    ).toBe('a, text returned:b');
    expect(parseSecretDialogOutput('button returned:Gönder, text returned:')).toBe('');
  });

  it('never delivers what was typed when the dialog was cancelled or the output is unknown', () => {
    expect(parseSecretDialogOutput('button returned:İptal, text returned:s3cr3t\n')).toBeNull();
    expect(parseSecretDialogOutput('text returned:s3cr3t')).toBeNull();
    expect(parseSecretDialogOutput('button returned:Tamam, text returned:s3cr3t')).toBeNull();
    expect(parseSecretDialogOutput('')).toBeNull();
  });
});

describe('purgeLeftoverSecretFiles', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it('removes secret files left by an earlier process and keeps everything else', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orkestra-secrets-'));
    dirs.push(dir);
    const stale = 'secret-11111111-1111-4111-8111-111111111111.tmp';
    const fresh = 'secret-22222222-2222-4222-8222-222222222222.tmp';
    await writeFile(join(dir, stale), 'old');
    await writeFile(join(dir, fresh), 'new');
    await writeFile(join(dir, 'notes.txt'), 'keep');
    const startedAt = Date.now();
    await utimes(join(dir, stale), new Date(startedAt - 60_000), new Date(startedAt - 60_000));
    await utimes(join(dir, fresh), new Date(startedAt + 60_000), new Date(startedAt + 60_000));

    expect(await purgeLeftoverSecretFiles(dir, startedAt)).toBe(1);
    expect((await readdir(dir)).sort()).toEqual(['notes.txt', fresh]);
  });

  it('is a no-op when the directory does not exist', async () => {
    expect(await purgeLeftoverSecretFiles(join(tmpdir(), 'orkestra-no-such-dir'), Date.now())).toBe(
      0
    );
  });
});

describe('T3AgentTools project creation & chat migration', () => {
  it('exposes create_project_and_move_chat and move_chat_to_project and delegates cleanly', async () => {
    let registeredHandler:
      | ((conversationId: string, method: string, params: Record<string, unknown>) => Promise<unknown>)
      | undefined;
    const toolsHost = {
      register: vi.fn((spec: { handle: typeof registeredHandler }) => {
        registeredHandler = spec.handle;
        return () => undefined;
      }),
      bridgeServer: vi.fn(async () => ({
        name: 'orkestra-extras',
        command: 'node',
        args: [],
      })),
    };
    const createProject = vi.fn(async () =>
      ok({
        created: true,
        projectId: 'proj-standalone',
        projectName: 'donutbrowser',
        projectPath: '/Users/test/Developer/donutbrowser',
        workspaceId: 'ws-standalone',
        note: 'added',
      })
    );
    const createProjectAndMoveChat = vi.fn(async () =>
      ok({
        created: true,
        moved: true,
        projectId: 'proj-new',
        projectName: 'fatura-takip',
        projectPath: '/Users/test/orkestra/repositories/fatura-takip',
        workspaceId: 'ws-new',
        previousProjectId: FREE_CHAT_PROJECT_ID,
        taskId: 'task-1',
        taskName: 'fatura-takip',
        conversationIds: ['conv-1'],
        note: 'ready',
      })
    );
    const moveChatToProject = vi.fn(async () =>
      ok({
        created: false,
        moved: true,
        projectId: 'proj-existing',
        projectName: 'cansellerai',
        projectPath: '/Users/test/cansellerai',
        workspaceId: 'ws-existing',
        previousProjectId: FREE_CHAT_PROJECT_ID,
        taskId: 'task-1',
        taskName: 'cansellerai',
        conversationIds: ['conv-1'],
        note: 'moved',
      })
    );

    const service = new T3AgentTools({
      tools: toolsHost as never,
      secretsTmpDir: join(tmpdir(), 'orkestra-test-secrets'),
      logger: noopLogger,
      projectChatActions: { createProject, createProjectAndMoveChat, moveChatToProject },
    });

    await service.conversationMcpServers({
      conversationId: 'conv-1',
      projectId: FREE_CHAT_PROJECT_ID,
      taskId: 'task-1',
      workspaceId: 'ws-free',
      host: LOCAL_HOST_REF,
      workspacePath: '/Users/test/.local/share/orkestra/free-chats',
    });

    const described = (await registeredHandler!('conv-1', 'describe', {})) as {
      tools: Array<{ name: string }>;
    };
    expect(described.tools.map((t) => t.name)).toContain('create_project');
    expect(described.tools.map((t) => t.name)).toContain('create_project_and_move_chat');
    expect(described.tools.map((t) => t.name)).toContain('move_chat_to_project');

    const standaloneResult = (await registeredHandler!('conv-1', 'call', {
      name: 'create_project',
      arguments: { name: 'donutbrowser', path: '/Users/test/Developer/donutbrowser' },
    })) as { content: Array<{ text: string }>; isError?: boolean };
    expect(standaloneResult.isError).toBeUndefined();
    expect(createProject).toHaveBeenCalledWith({
      name: 'donutbrowser',
      parentDirectory: undefined,
      path: '/Users/test/Developer/donutbrowser',
      initGit: false,
    });

    const createdResult = (await registeredHandler!('conv-1', 'call', {
      name: 'create_project_and_move_chat',
      arguments: { name: 'fatura-takip', init_git: true },
    })) as { content: Array<{ text: string }>; isError?: boolean };
    expect(createdResult.isError).toBeUndefined();
    expect(createProjectAndMoveChat).toHaveBeenCalledWith({
      taskId: 'task-1',
      name: 'fatura-takip',
      parentDirectory: undefined,
      path: undefined,
      initGit: true,
      chatTitle: undefined,
    });
    expect(JSON.parse(createdResult.content[0]!.text)).toMatchObject({
      projectId: 'proj-new',
      projectPath: '/Users/test/orkestra/repositories/fatura-takip',
      moved: true,
    });

    const movedResult = (await registeredHandler!('conv-1', 'call', {
      name: 'move_chat_to_project',
      arguments: { project_name: 'cansellerai' },
    })) as { content: Array<{ text: string }>; isError?: boolean };
    expect(movedResult.isError).toBeUndefined();
    expect(moveChatToProject).toHaveBeenCalledWith({
      taskId: 'task-1',
      projectId: undefined,
      projectName: 'cansellerai',
      projectPath: undefined,
      chatTitle: undefined,
    });

    service.dispose();
  });
});
