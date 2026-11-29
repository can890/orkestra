/**
 * T3AgentTools — Extra agent MCP server (`orkestra-extras`) providing:
 * - `request_secret` (one-use 0600 file or token ref without leaking plaintext into transcript)
 * - `worktree_status` (branch, worktree path, origin ahead/behind, dirty count)
 * - `pull_request_status` (PR readiness, reviews, required checks via `gh`)
 * - `ci_logs` (failed GitHub Actions check logs via `gh run view --log-failed`)
 * - `ci_rerun` (re-run failed GitHub Actions jobs via `gh run rerun --failed`)
 *
 * Adapted from T3 Code (MIT License) SecretRequests.ts, WorktreeMcpService.ts,
 * and toolkits/pullRequests/.
 */

import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isLocalHostRef } from '@orkestra/core/primitives/host/api';
import {
  MINI_TERMINAL_MAX_COMMAND_LENGTH,
  MINI_TERMINAL_MAX_CWD_LENGTH,
  MINI_TERMINAL_MAX_DESCRIPTION_LENGTH,
  MINI_TERMINAL_MAX_TITLE_LENGTH,
  MINI_TERMINAL_TOOL_NAME,
  validateMiniTerminalInput,
} from '@orkestra/core/runtimes/acp/api/client';
import type { Logger } from '@orkestra/shared/logger';
import { BrowserWindow, dialog } from 'electron';
import type {
  AgentToolCallResult,
  AgentToolsMcpServer,
  ConversationMcpServerProvider,
  ConversationToolContext,
} from '@core/services/agent-tools/api/agent-tools';
import { AGENT_TOOLS_BRIDGE_ENV } from '@core/services/agent-tools/node/agent-tools-bridge';
import type { AgentToolsBridgeHost } from '@core/services/agent-tools/node/agent-tools-host';
import type { PeerChatActions, PeerMessageDelivery } from './peer-chat-actions';
import type { ProjectChatActions } from './project-chat-actions';

const execFileAsync = promisify(execFile);

export const T3_EXTRAS_MCP_SERVER_NAME = 'orkestra-extras';
export const T3_EXTRAS_TOOLS_SERVER_ID = 't3-extras';

const T3_EXTRAS_INSTRUCTIONS = [
  'Orkestra workflow tools for live step checklists, interactive in-chat mini terminals, chat-to-chat messaging, automatic project creation/chat migration, secrets, git worktrees, and GitHub PR/CI checks.',
  '- Use update_steps to show and update a live checklist in the chat UI for any multi-step task (mark active step in_progress and completed steps completed).',
  '- Use open_mini_terminal whenever the user should run, watch, or interact with a shell command right inside the chat (e.g. dev servers, interactive logins/QR pairing, sudo/ssh commands, installs, tests, or quick diagnostics). Sovra renders an interactive mini terminal card in the conversation where the user can edit/run it inline or launch it in the side terminal.',
  '- Use list_chats, read_chat_messages, and send_chat_message to discover other Sovra chats, inspect their recent messages, and send messages directly to another chat (ACP or PTY). Always check list_chats if you are unsure of the exact target ID or title.',
  '- Use create_project to add a local directory as a standalone Project in Sovra’s sidebar (under Projects) without moving the current chat, so the user can open chats directly under that project.',
  '- Use create_project_and_move_chat whenever the user asks to create/register a project folder/workspace and move this conversation into it. Sovra creates or registers the directory, adds it to Projects in the sidebar (expanded and scrolled into view), and moves this chat there automatically.',
  '- Use move_chat_to_project when the user asks to move the current chat into an existing Sovra project.',
  '- Use request_secret when a command needs a secret/token/PIN from the user; never ask for secrets in plain chat.',
  '- Use worktree_status to inspect current branch, worktree path, and origin/main divergence.',
  '- Use pull_request_status, ci_logs, and ci_rerun to inspect PR readiness and debug failed GitHub Actions runs.',
].join('\n');

const REMOTE_EXTRAS_INSTRUCTIONS = [
  'Orkestra workflow tools for live step checklists, interactive in-chat mini terminals, and chat-to-chat messaging.',
  '- Use update_steps to post and tick off steps in the chat UI for multi-step work.',
  '- Use open_mini_terminal to render an interactive mini terminal card in the conversation so the user can run shell commands directly inside Sovra.',
  '- Use list_chats, read_chat_messages, and send_chat_message to discover other Sovra chats, read recent messages, and deliver messages across chats.',
].join('\n');

const OPEN_MINI_TERMINAL_TOOL = {
  name: MINI_TERMINAL_TOOL_NAME,
  description:
    'Show an interactive mini terminal card directly inside the chat conversation. The user can run the command live inside the card (with streaming output and interactive input) or launch it in the right-panel terminal.',
  inputSchema: {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        maxLength: MINI_TERMINAL_MAX_TITLE_LENGTH,
        description: 'Short title for the mini terminal card (e.g. "Git Durumu" or "Dev Sunucusu").',
      },
      command: {
        type: 'string',
        maxLength: MINI_TERMINAL_MAX_COMMAND_LENGTH,
        description:
          'Optional shell command pre-filled in the mini terminal (omit to give the user a blank interactive prompt).',
      },
      cwd: {
        type: 'string',
        maxLength: MINI_TERMINAL_MAX_CWD_LENGTH,
        description: 'Optional working directory (relative to workspace or absolute).',
      },
      description: {
        type: 'string',
        maxLength: MINI_TERMINAL_MAX_DESCRIPTION_LENGTH,
        description: 'Optional brief note describing what the command does.',
      },
    },
    required: ['title'],
    additionalProperties: false,
  },
  annotations: { title: 'Open in-chat mini terminal', readOnlyHint: true, openWorldHint: false },
} as const;

const UPDATE_STEPS_TOOL = {
  name: 'update_steps',
  description:
    'Show and update a live step-by-step checklist card in the chat UI. Send the full ordered list (2-12 steps); mark the active step "in_progress" and finished steps "completed". Call at the start of multi-step work and whenever a step changes status.',
  inputSchema: {
    type: 'object',
    properties: {
      steps: {
        type: 'array',
        description: 'Full ordered list of steps replacing the previous list.',
        items: {
          type: 'object',
          properties: {
            title: {
              type: 'string',
              description: 'Short imperative step title (2-8 words) in the user’s language.',
            },
            status: {
              type: 'string',
              enum: ['pending', 'in_progress', 'completed', 'done'],
              description: 'Current step status.',
            },
          },
          required: ['title', 'status'],
          additionalProperties: false,
        },
      },
    },
    required: ['steps'],
    additionalProperties: false,
  },
  annotations: { title: 'Update live step checklist', readOnlyHint: true, openWorldHint: false },
} as const;

const CREATE_PROJECT_TOOL = {
  name: 'create_project',
  description:
    'Create or register a local folder as a standalone Project in Sovra’s sidebar (under Projects) without moving the current chat, so chats can be opened directly under that project.',
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Project display name and folder name (e.g. "donutbrowser" or "Fatura Takip").',
      },
      parent_directory: {
        type: 'string',
        description:
          'Optional parent directory in which to create the project folder (e.g. "~/Developer"). Omit to use Sovra’s default projects directory.',
      },
      path: {
        type: 'string',
        description:
          'Optional exact full path for an existing or new local project folder (e.g. "/Users/selim/Developer/donutbrowser").',
      },
      init_git: {
        type: 'boolean',
        description: 'Whether to initialize a git repository if missing (default: false).',
      },
    },
    required: ['name'],
    additionalProperties: false,
  },
  annotations: {
    title: 'Create standalone project',
    readOnlyHint: false,
    openWorldHint: false,
  },
} as const;

const CREATE_PROJECT_AND_MOVE_CHAT_TOOL = {
  name: 'create_project_and_move_chat',
  description:
    'Create a new local project folder on disk, register it as a Project in Sovra (under Projects in the sidebar), and automatically move the current chat into that project. Use this whenever the user asks to create a project folder/workspace for what you are discussing and move the chat there.',
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description:
          'Project display name and folder name (e.g. "fatura-takip" or "Fatura Takip").',
      },
      parent_directory: {
        type: 'string',
        description:
          'Optional parent directory in which to create the project folder (e.g. "~/Developer"). Omit to use Sovra’s default projects directory.',
      },
      path: {
        type: 'string',
        description:
          'Optional exact full path for the new project folder (e.g. "/Users/selim/Developer/fatura-takip"). Omit to derive automatically from name.',
      },
      init_git: {
        type: 'boolean',
        description: 'Whether to initialize a git repository in the new project folder (default: true).',
      },
      chat_title: {
        type: 'string',
        description:
          'Optional concise title for this chat once moved into the project (defaults to the current title or project name if still "Yeni sohbet").',
      },
    },
    required: ['name'],
    additionalProperties: false,
  },
  annotations: {
    title: 'Create project & move chat',
    readOnlyHint: false,
    openWorldHint: false,
  },
} as const;

const MOVE_CHAT_TO_PROJECT_TOOL = {
  name: 'move_chat_to_project',
  description:
    'Move the current chat into an existing Sovra project by project_id, project_name, or project_path.',
  inputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string', description: 'Existing Sovra project ID.' },
      project_name: {
        type: 'string',
        description: 'Existing Sovra project name (case-insensitive match).',
      },
      project_path: {
        type: 'string',
        description: 'Existing Sovra project directory path.',
      },
      chat_title: {
        type: 'string',
        description: 'Optional concise title for this chat once moved.',
      },
    },
    additionalProperties: false,
  },
  annotations: {
    title: 'Move chat to existing project',
    readOnlyHint: false,
    openWorldHint: false,
  },
} as const;

const LIST_CHATS_TOOL = {
  name: 'list_chats',
  description:
    'List active Sovra chats across projects with conversationId, taskId, title, projectName, provider, type (acp/pty), and agentStatus. Use this to find a target chat before reading or sending messages.',
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description:
          'Optional case-insensitive filter matching chat title, task name, project name, provider, or IDs.',
      },
      project_id: {
        type: 'string',
        description: 'Optional Sovra project ID to filter chats.',
      },
      include_current: {
        type: 'boolean',
        description: 'Whether to include the current chat in the list (default: false).',
      },
      limit: {
        type: 'number',
        description: 'Maximum number of chats to return (default: 20, max: 100).',
      },
    },
    additionalProperties: false,
  },
  annotations: { title: 'List Sovra chats', readOnlyHint: true, openWorldHint: false },
} as const;

const READ_CHAT_MESSAGES_TOOL = {
  name: 'read_chat_messages',
  description:
    'Read recent user and assistant messages from another Sovra chat by conversationId, taskId, provider sessionId, sovra://task/<id> link, or chat title.',
  inputSchema: {
    type: 'object',
    properties: {
      target: {
        type: 'string',
        description:
          'Target chat identifier: conversationId, taskId, sessionId, ID prefix (>=6 chars), sovra://task/<id> deep-link, or chat title.',
      },
      limit: {
        type: 'number',
        description: 'Maximum number of recent messages to return (default: 12, max: 30).',
      },
      wake_if_needed: {
        type: 'boolean',
        description:
          'If cached transcript is empty for an ACP chat, attach and load live history from the session (default: false).',
      },
    },
    required: ['target'],
    additionalProperties: false,
  },
  annotations: { title: 'Read peer chat messages', readOnlyHint: true, openWorldHint: false },
} as const;

const SEND_CHAT_MESSAGE_TOOL = {
  name: 'send_chat_message',
  description:
    'Send a message from this chat to another Sovra chat (ACP or PTY). Clearly identifies the sender in the target chat and enforces relay loop/rate limits.',
  inputSchema: {
    type: 'object',
    properties: {
      target: {
        type: 'string',
        description:
          'Target chat identifier: conversationId, taskId, sessionId, ID prefix (>=6 chars), sovra://task/<id> deep-link, or chat title.',
      },
      message: {
        type: 'string',
        description: 'Message text to deliver to the target chat.',
      },
      delivery: {
        type: 'string',
        enum: ['auto', 'queue', 'steer'],
        description:
          'Delivery mode for ACP chats: "auto" (default: start if idle, queue if busy), "queue" (always queue), or "steer" (inject into running turn when supported).',
      },
      expect_reply: {
        type: 'boolean',
        description:
          'Set true when the target chat should send an answer back to this chat once done (default: false).',
      },
    },
    required: ['target', 'message'],
    additionalProperties: false,
  },
  annotations: { title: 'Send message to peer chat', readOnlyHint: false, openWorldHint: false },
} as const;

const PEER_CHAT_TOOLS = [LIST_CHATS_TOOL, READ_CHAT_MESSAGES_TOOL, SEND_CHAT_MESSAGE_TOOL] as const;

const T3_EXTRAS_TOOLS = [
  UPDATE_STEPS_TOOL,
  OPEN_MINI_TERMINAL_TOOL,
  ...PEER_CHAT_TOOLS,
  CREATE_PROJECT_TOOL,
  CREATE_PROJECT_AND_MOVE_CHAT_TOOL,
  MOVE_CHAT_TO_PROJECT_TOOL,
  {
    name: 'request_secret',
    description:
      'Prompt the user securely for a single secret value and deliver it via a temporary 0600 file path (so the plaintext never enters the chat transcript).',
    inputSchema: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'Short label for the secret (e.g. "GitHub Token").' },
        reason: { type: 'string', description: 'Why this secret is needed.' },
      },
      required: ['label', 'reason'],
      additionalProperties: false,
    },
    annotations: { title: 'Request secret securely', readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'worktree_status',
    description: 'Inspect current git worktree path, branch name, upstream divergence, and modified file count.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Optional working directory override.' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Worktree status', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'pull_request_status',
    description: 'Read current branch or numbered pull request state, reviews, mergeability, and CI check status.',
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'number', description: 'Optional PR number; defaults to current branch PR.' },
        cwd: { type: 'string', description: 'Optional repository directory.' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Pull request status', readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'ci_logs',
    description: 'Fetch failed step logs for a GitHub Actions workflow run (or the latest failed run on the current branch).',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string', description: 'Optional workflow run ID. Omit to inspect the latest failed run.' },
        cwd: { type: 'string', description: 'Optional repository directory.' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Read CI failure logs', readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'ci_rerun',
    description: 'Re-run failed jobs in a GitHub Actions workflow run.',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string', description: 'Workflow run ID to rerun.' },
        cwd: { type: 'string', description: 'Optional repository directory.' },
      },
      required: ['run_id'],
      additionalProperties: false,
    },
    annotations: { title: 'Rerun failed CI jobs', readOnlyHint: false, openWorldHint: true },
  },
] as const;

export type T3AgentToolsDeps = {
  tools: AgentToolsBridgeHost;
  secretsTmpDir: string;
  logger: Logger;
  projectChatActions?: ProjectChatActions;
  peerChatActions?: PeerChatActions;
};

async function secureDelete(filePath: string): Promise<void> {
  try {
    const fh = await open(filePath, 'r+');
    try {
      const info = await fh.stat();
      if (info.size > 0) {
        await fh.write(Buffer.alloc(info.size, 0), 0, info.size, 0);
      }
    } finally {
      await fh.close();
    }
  } catch {
    // ignore overwrite errors
  }
  await unlink(filePath).catch(() => undefined);
}

const SECRET_DIALOG_SEND = 'Gönder';
const SECRET_DIALOG_CANCEL = 'İptal';
const SECRET_FILE_RE = /^secret-[0-9a-f-]{36}\.tmp$/;

/**
 * `display dialog` çıktısını (`button returned:…, text returned:…`) ayrıştırır. Değer YALNIZCA
 * kullanıcı "Gönder"e bastıysa döner: İptal'e basılan (ya da tanınmayan) bir yanıtta yazılmış
 * metin ajana asla teslim edilmez.
 */
export function parseSecretDialogOutput(stdout: string): string | null {
  const match = /^button returned:(.*?), text returned:(.*)$/s.exec(stdout.replace(/\r?\n$/, ''));
  if (!match || match[1]!.normalize('NFC') !== SECRET_DIALOG_SEND) return null;
  return match[2]!;
}

/** AppleScript dize sabitine güvenle girecek tek satırlık metin (tırnak, ters bölü, kontrol karakteri yok). */
function dialogText(value: string, max: number): string {
  return value
    .replace(/["\\\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * Önceki süreçten kalan (çökme ya da zorla kapatma) düz metin sır dosyalarını siler. Yalnızca bu
 * süreç başlamadan önce yazılmış dosyalara dokunur.
 */
export async function purgeLeftoverSecretFiles(dir: string, startedAt: number): Promise<number> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!SECRET_FILE_RE.test(name)) continue;
    const filePath = join(dir, name);
    try {
      if ((await stat(filePath)).mtimeMs >= startedAt) continue;
    } catch {
      continue;
    }
    await secureDelete(filePath);
    removed += 1;
  }
  return removed;
}

async function promptSecretViaDialog(label: string, reason: string): Promise<string | null> {
  if (process.platform === 'darwin') {
    const safeLabel = dialogText(label, 120);
    const safeReason = dialogText(reason, 260);
    // İlk ve son satır uygulamanın sabit metnidir: istek ajandan gelir ve gerekçeyi ajan yazar.
    const message = [
      'Bir yapay zekâ ajanı senden gizli bir değer istiyor.',
      `Ajanın gerekçesi: ${safeReason}`,
      'Mac oturum parolanı ya da hesap parolalarını buraya yazma.',
    ].join('\\n\\n');
    const script = `display dialog "${message}" with title "Sovra · ${safeLabel}" default answer "" with hidden answer buttons {"${SECRET_DIALOG_CANCEL}", "${SECRET_DIALOG_SEND}"} default button "${SECRET_DIALOG_SEND}" cancel button "${SECRET_DIALOG_CANCEL}"`;
    try {
      const { stdout } = await execFileAsync('/usr/bin/osascript', ['-e', script], {
        timeout: 120_000,
      });
      return parseSecretDialogOutput(stdout);
    } catch {
      // İptal (-128), zaman aşımı ya da osascript hatası: değer teslim edilmez.
      return null;
    }
  }
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  await dialog.showMessageBox(win ?? ({} as BrowserWindow), {
    type: 'info',
    title: `Sovra · ${label}`,
    message: reason,
    detail: 'Güvenli gizli değer istemi yalnızca macOS iletişim kutusuyla desteklenir.',
  });
  return null;
}

export class T3AgentTools implements ConversationMcpServerProvider {
  private readonly tokens = new Map<string, string>();
  private readonly contextByToken = new Map<
    string,
    { conversationId: string; cwd?: string; projectId?: string; taskId?: string; isLocal: boolean }
  >();
  private readonly contextByConv = new Map<
    string,
    { cwd?: string; projectId?: string; taskId?: string; isLocal: boolean }
  >();
  private readonly secretFiles = new Set<string>();
  private readonly unregister: () => void;
  private peerChatActions?: PeerChatActions;

  constructor(private readonly deps: T3AgentToolsDeps) {
    this.peerChatActions = deps.peerChatActions;
    void purgeLeftoverSecretFiles(deps.secretsTmpDir, Date.now()).catch(() => 0);
    this.unregister = deps.tools.register({
      id: T3_EXTRAS_TOOLS_SERVER_ID,
      authenticate: (token) => this.contextByToken.get(token)?.conversationId ?? null,
      handle: (conversationId, method, params) => this.handle(conversationId, method, params),
    });
  }

  setPeerChatActions(actions: PeerChatActions): void {
    this.peerChatActions = actions;
  }

  async conversationMcpServers(context: ConversationToolContext): Promise<AgentToolsMcpServer[]> {
    const isLocal = isLocalHostRef(context.host);
    const cwd = (context as { cwd?: string; workspacePath?: string | null }).cwd ??
      context.workspacePath ??
      undefined;
    this.contextByConv.set(context.conversationId, {
      cwd,
      projectId: context.projectId,
      taskId: context.taskId,
      isLocal,
    });
    const server = await this.deps.tools.bridgeServer({
      name: T3_EXTRAS_MCP_SERVER_NAME,
      host: context.host,
      token: this.tokenFor(context.conversationId, cwd, context.projectId, context.taskId, isLocal),
      env: AGENT_TOOLS_BRIDGE_ENV,
      serverId: T3_EXTRAS_TOOLS_SERVER_ID,
    });
    return server ? [server] : [];
  }

  dispose(): void {
    this.unregister();
    for (const file of this.secretFiles) {
      void secureDelete(file);
    }
    this.secretFiles.clear();
  }

  private tokenFor(
    conversationId: string,
    cwd: string | undefined,
    projectId: string | undefined,
    taskId: string | undefined,
    isLocal: boolean
  ): string {
    let token = this.tokens.get(conversationId);
    if (!token) {
      token = randomBytes(32).toString('hex');
      this.tokens.set(conversationId, token);
    }
    this.contextByToken.set(token, { conversationId, cwd, projectId, taskId, isLocal });
    return token;
  }

  private updateMovedConversationContext(
    conversationIds: readonly string[],
    projectId: string,
    projectPath: string
  ): void {
    for (const convId of conversationIds) {
      const existing = this.contextByConv.get(convId);
      if (existing) {
        this.contextByConv.set(convId, { ...existing, projectId, cwd: projectPath });
      }
      const token = this.tokens.get(convId);
      const tokenCtx = token ? this.contextByToken.get(token) : undefined;
      if (token && tokenCtx) {
        this.contextByToken.set(token, { ...tokenCtx, projectId, cwd: projectPath });
      }
    }
  }

  private async handle(
    conversationId: string,
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    const convCtx = this.contextByConv.get(conversationId);
    const isLocal = convCtx?.isLocal ?? true;
    if (method === 'describe') {
      const hasProjectActions = Boolean(this.deps.projectChatActions);
      const hasPeerActions = Boolean(this.peerChatActions);
      const localTools = T3_EXTRAS_TOOLS.filter((tool) => {
        if (
          !hasProjectActions &&
          (tool.name === 'create_project' ||
            tool.name === 'create_project_and_move_chat' ||
            tool.name === 'move_chat_to_project')
        ) {
          return false;
        }
        if (
          !hasPeerActions &&
          (tool.name === 'list_chats' ||
            tool.name === 'read_chat_messages' ||
            tool.name === 'send_chat_message')
        ) {
          return false;
        }
        return true;
      });
      const remoteTools = hasPeerActions
        ? [UPDATE_STEPS_TOOL, OPEN_MINI_TERMINAL_TOOL, ...PEER_CHAT_TOOLS]
        : [UPDATE_STEPS_TOOL, OPEN_MINI_TERMINAL_TOOL];
      return {
        name: T3_EXTRAS_MCP_SERVER_NAME,
        instructions: isLocal ? T3_EXTRAS_INSTRUCTIONS : REMOTE_EXTRAS_INSTRUCTIONS,
        tools: isLocal ? localTools : remoteTools,
      };
    }
    if (method !== 'call') throw new Error(`Unknown method: ${method}`);
    const name = typeof params.name === 'string' ? params.name : '';
    const args =
      typeof params.arguments === 'object' && params.arguments !== null
        ? (params.arguments as Record<string, unknown>)
        : {};
    const defaultCwd = convCtx?.cwd;
    const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : defaultCwd;

    this.deps.logger.debug('Orkestra extras aracı çağrıldı', { conversationId, tool: name });

    if (name === 'update_steps') {
      return this.runUpdateSteps(args);
    }
    if (name === MINI_TERMINAL_TOOL_NAME) {
      return this.runOpenMiniTerminal(args);
    }
    if (name === 'list_chats') {
      return this.runListChats(conversationId, args);
    }
    if (name === 'read_chat_messages') {
      return this.runReadChatMessages(conversationId, args);
    }
    if (name === 'send_chat_message') {
      return this.runSendChatMessage(conversationId, args);
    }
    if (!isLocal) {
      return failure(`Tool "${name}" is only available on local workspaces.`);
    }

    switch (name) {
      case 'create_project':
        return this.runCreateProject(args);
      case 'create_project_and_move_chat':
        return this.runCreateProjectAndMoveChat(conversationId, convCtx?.taskId, args);
      case 'move_chat_to_project':
        return this.runMoveChatToProject(conversationId, convCtx?.taskId, args);
      case 'request_secret':
        return this.runRequestSecret(args);
      case 'worktree_status':
        return this.runWorktreeStatus(cwd);
      case 'pull_request_status':
        return this.runPrStatus(args, cwd);
      case 'ci_logs':
        return this.runCiLogs(args, cwd);
      case 'ci_rerun':
        return this.runCiRerun(args, cwd);
      default:
        return failure(`Unknown tool: ${name}`);
    }
  }

  private async runListChats(
    conversationId: string,
    args: Record<string, unknown>
  ): Promise<AgentToolCallResult> {
    if (!this.peerChatActions) {
      return failure('Chat-to-chat messaging is not enabled in this session.');
    }
    const query =
      typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined;
    const rawProjectId = args.project_id ?? args.projectId;
    const projectId =
      typeof rawProjectId === 'string' && rawProjectId.trim() ? rawProjectId.trim() : undefined;
    const rawIncludeCurrent = args.include_current ?? args.includeCurrent;
    const includeCurrent = typeof rawIncludeCurrent === 'boolean' ? rawIncludeCurrent : undefined;
    const limit =
      typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined;

    const result = await this.peerChatActions.listChats({
      callerConversationId: conversationId,
      query,
      projectId,
      includeCurrent,
      limit,
    });
    if (!result.success) {
      return failure(result.error);
    }
    return text(JSON.stringify(result.data, null, 2));
  }

  private async runReadChatMessages(
    conversationId: string,
    args: Record<string, unknown>
  ): Promise<AgentToolCallResult> {
    if (!this.peerChatActions) {
      return failure('Chat-to-chat messaging is not enabled in this session.');
    }
    const target = typeof args.target === 'string' ? args.target.trim() : '';
    if (!target) {
      return failure('Parameter "target" must be a non-empty chat identifier or title.');
    }
    const limit =
      typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined;
    const rawWakeIfNeeded = args.wake_if_needed ?? args.wakeIfNeeded;
    const wakeIfNeeded = typeof rawWakeIfNeeded === 'boolean' ? rawWakeIfNeeded : undefined;

    const result = await this.peerChatActions.readChatMessages({
      callerConversationId: conversationId,
      target,
      limit,
      wakeIfNeeded,
    });
    if (!result.success) {
      return failure(result.error);
    }
    return text(JSON.stringify(result.data, null, 2));
  }

  private async runSendChatMessage(
    conversationId: string,
    args: Record<string, unknown>
  ): Promise<AgentToolCallResult> {
    if (!this.peerChatActions) {
      return failure('Chat-to-chat messaging is not enabled in this session.');
    }
    const target = typeof args.target === 'string' ? args.target.trim() : '';
    if (!target) {
      return failure('Parameter "target" must be a non-empty chat identifier or title.');
    }
    const message = typeof args.message === 'string' ? args.message.trim() : '';
    if (!message) {
      return failure('Parameter "message" must be a non-empty string.');
    }
    let delivery: PeerMessageDelivery | undefined;
    if (args.delivery !== undefined) {
      if (args.delivery === 'auto' || args.delivery === 'queue' || args.delivery === 'steer') {
        delivery = args.delivery;
      } else {
        return failure('Parameter "delivery" must be one of "auto", "queue", or "steer".');
      }
    }
    const rawExpectReply = args.expect_reply ?? args.expectReply;
    const expectReply = typeof rawExpectReply === 'boolean' ? rawExpectReply : undefined;

    const result = await this.peerChatActions.sendChatMessage({
      callerConversationId: conversationId,
      target,
      message,
      delivery,
      expectReply,
    });
    if (!result.success) {
      return failure(result.error);
    }
    return text(JSON.stringify(result.data, null, 2));
  }

  private async runCreateProject(args: Record<string, unknown>): Promise<AgentToolCallResult> {
    if (!this.deps.projectChatActions?.createProject) {
      return failure('Project creation is not enabled in this session.');
    }
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    if (!name) {
      return failure('Parameter "name" must be a non-empty project name.');
    }
    const parentDirectory =
      typeof args.parent_directory === 'string' && args.parent_directory.trim()
        ? args.parent_directory.trim()
        : undefined;
    const path =
      typeof args.path === 'string' && args.path.trim() ? args.path.trim() : undefined;
    const initGit = typeof args.init_git === 'boolean' ? args.init_git : false;

    const result = await this.deps.projectChatActions.createProject({
      name,
      parentDirectory,
      path,
      initGit,
    });
    if (!result.success) {
      return failure(result.error);
    }
    return text(JSON.stringify(result.data, null, 2));
  }

  private async runCreateProjectAndMoveChat(
    conversationId: string,
    taskId: string | undefined,
    args: Record<string, unknown>
  ): Promise<AgentToolCallResult> {
    if (!this.deps.projectChatActions) {
      return failure('Project creation and chat migration is not enabled in this session.');
    }
    if (!taskId) {
      return failure('Cannot identify the current chat task to move.');
    }
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    if (!name) {
      return failure('Parameter "name" must be a non-empty project name.');
    }
    const parentDirectory =
      typeof args.parent_directory === 'string' && args.parent_directory.trim()
        ? args.parent_directory.trim()
        : undefined;
    const path =
      typeof args.path === 'string' && args.path.trim() ? args.path.trim() : undefined;
    const initGit = typeof args.init_git === 'boolean' ? args.init_git : true;
    const chatTitle =
      typeof args.chat_title === 'string' && args.chat_title.trim()
        ? args.chat_title.trim()
        : undefined;

    const result = await this.deps.projectChatActions.createProjectAndMoveChat({
      taskId,
      name,
      parentDirectory,
      path,
      initGit,
      chatTitle,
    });
    if (!result.success) {
      return failure(result.error);
    }
    const ids = new Set<string>([conversationId, ...result.data.conversationIds]);
    this.updateMovedConversationContext([...ids], result.data.projectId, result.data.projectPath);
    return text(JSON.stringify(result.data, null, 2));
  }

  private async runMoveChatToProject(
    conversationId: string,
    taskId: string | undefined,
    args: Record<string, unknown>
  ): Promise<AgentToolCallResult> {
    if (!this.deps.projectChatActions) {
      return failure('Chat migration is not enabled in this session.');
    }
    if (!taskId) {
      return failure('Cannot identify the current chat task to move.');
    }
    const projectId =
      typeof args.project_id === 'string' && args.project_id.trim()
        ? args.project_id.trim()
        : undefined;
    const projectName =
      typeof args.project_name === 'string' && args.project_name.trim()
        ? args.project_name.trim()
        : undefined;
    const projectPath =
      typeof args.project_path === 'string' && args.project_path.trim()
        ? args.project_path.trim()
        : undefined;
    const chatTitle =
      typeof args.chat_title === 'string' && args.chat_title.trim()
        ? args.chat_title.trim()
        : undefined;

    const result = await this.deps.projectChatActions.moveChatToProject({
      taskId,
      projectId,
      projectName,
      projectPath,
      chatTitle,
    });
    if (!result.success) {
      return failure(result.error);
    }
    const ids = new Set<string>([conversationId, ...result.data.conversationIds]);
    this.updateMovedConversationContext([...ids], result.data.projectId, result.data.projectPath);
    return text(JSON.stringify(result.data, null, 2));
  }

  private runUpdateSteps(args: Record<string, unknown>): AgentToolCallResult {
    const steps = args.steps;
    if (!Array.isArray(steps) || steps.length === 0) {
      return failure('steps must be a non-empty array of { title, status }.');
    }
    const validCount = steps.filter(
      (step) =>
        step &&
        typeof step === 'object' &&
        typeof (step as { title?: unknown }).title === 'string' &&
        (step as { title: string }).title.trim().length > 0
    ).length;
    if (validCount === 0) {
      return failure('At least one step must include a non-empty title.');
    }
    return text('OK');
  }

  private runOpenMiniTerminal(args: Record<string, unknown>): AgentToolCallResult {
    const checked = validateMiniTerminalInput(args);
    if (!checked.success) return failure(`Mini terminal rejected: ${checked.error}`);
    return text(
      `Mini terminal "${checked.data.title}" is now displayed in the chat. The user can edit or run it directly inside the card or open it in the side terminal.`
    );
  }

  private async runRequestSecret(args: Record<string, unknown>): Promise<AgentToolCallResult> {
    const label = typeof args.label === 'string' ? args.label.trim() : 'Gizli Değer';
    const reason = typeof args.reason === 'string' ? args.reason.trim() : 'Bu işlem için gizli değer gerekiyor.';
    const value = await promptSecretViaDialog(label, reason);
    if (value === null || value.length === 0) {
      return failure('Kullanıcı gizli değer girişini iptal etti.');
    }
    await mkdir(this.deps.secretsTmpDir, { recursive: true, mode: 0o700 });
    const filePath = join(this.deps.secretsTmpDir, `secret-${randomUUID()}.tmp`);
    await writeFile(filePath, value, { mode: 0o600, encoding: 'utf8' });
    await chmod(filePath, 0o600);
    this.secretFiles.add(filePath);
    // 10 dakika sonra otomatik güvenli silme
    const timer = setTimeout(() => {
      this.secretFiles.delete(filePath);
      void secureDelete(filePath);
    }, 10 * 60_000);
    timer.unref();
    return text(
      JSON.stringify({
        delivered: true,
        delivery: 'file',
        filePath,
        note: 'Read this 0600 file directly in your shell command (e.g. "$(cat <filePath>)"). Never print its contents to the transcript.',
      })
    );
  }

  private async runWorktreeStatus(cwd?: string): Promise<AgentToolCallResult> {
    if (!cwd) return failure('Working directory (cwd) is required for worktree_status.');
    try {
      const [top, branch, status, div] = await Promise.all([
        execFileAsync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeout: 10_000 }),
        execFileAsync('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 10_000 }),
        execFileAsync('git', ['-C', cwd, 'status', '--porcelain'], { timeout: 10_000 }),
        execFileAsync('git', ['-C', cwd, 'rev-list', '--left-right', '--count', 'origin/main...HEAD'], {
          timeout: 10_000,
        }).catch(() => ({ stdout: '' })),
      ]);
      const dirtyLines = status.stdout
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const [behind, ahead] = div.stdout
        .trim()
        .split(/\s+/)
        .map((n) => Number.parseInt(n, 10));
      return text(
        JSON.stringify(
          {
            worktreePath: top.stdout.trim(),
            branch: branch.stdout.trim(),
            dirtyFileCount: dirtyLines.length,
            behindOriginMain: Number.isFinite(behind) ? behind : null,
            aheadOfOriginMain: Number.isFinite(ahead) ? ahead : null,
          },
          null,
          2
        )
      );
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
  }

  private async runPrStatus(args: Record<string, unknown>, cwd?: string): Promise<AgentToolCallResult> {
    const argv = ['pr', 'view'];
    if (typeof args.number === 'number' && Number.isInteger(args.number) && args.number > 0) {
      argv.push(String(args.number));
    }
    argv.push(
      '--json',
      'number,title,state,url,isDraft,mergeable,reviewDecision,headRefName,baseRefName,statusCheckRollup'
    );
    try {
      const { stdout } = await execFileAsync('gh', argv, { cwd, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 });
      return text(stdout.trim() || '{}');
    } catch (error) {
      return failure(`gh pr view failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async runCiLogs(args: Record<string, unknown>, cwd?: string): Promise<AgentToolCallResult> {
    try {
      let runId = typeof args.run_id === 'string' ? args.run_id.trim() : '';
      if (!runId) {
        const list = await execFileAsync(
          'gh',
          ['run', 'list', '--status', 'failure', '--limit', '1', '--json', 'databaseId,name,headBranch'],
          { cwd, timeout: 20_000 }
        );
        const parsed = JSON.parse(list.stdout || '[]') as Array<{ databaseId?: number }>;
        if (!parsed[0]?.databaseId) {
          return text('No failed GitHub Actions runs found.');
        }
        runId = String(parsed[0].databaseId);
      }
      if (!/^\d+$/.test(runId)) return failure('run_id must be numeric.');
      const { stdout } = await execFileAsync('gh', ['run', 'view', runId, '--log-failed'], {
        cwd,
        timeout: 30_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      const trimmed = stdout.trim();
      return text(trimmed.length > 24_000 ? `${trimmed.slice(-24_000)}` : trimmed || 'No failed log output.');
    } catch (error) {
      return failure(`ci_logs failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async runCiRerun(args: Record<string, unknown>, cwd?: string): Promise<AgentToolCallResult> {
    const runId = typeof args.run_id === 'string' ? args.run_id.trim() : '';
    if (!/^\d+$/.test(runId)) return failure('run_id must be a numeric GitHub Actions run ID.');
    try {
      await execFileAsync('gh', ['run', 'rerun', runId, '--failed'], { cwd, timeout: 20_000 });
      return text(`Triggered rerun of failed jobs for workflow run ${runId}.`);
    } catch (error) {
      return failure(`ci_rerun failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function text(value: string): AgentToolCallResult {
  return { content: [{ type: 'text', text: value }] };
}

function failure(message: string): AgentToolCallResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}
