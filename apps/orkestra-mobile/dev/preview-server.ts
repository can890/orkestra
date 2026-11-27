/**
 * Geliştirme önizlemesi: gerçek Wire uzak sunucusunu (127.0.0.1) sahte masaüstü verisiyle açar.
 * Telefon ya da gerçek Mac gerekmez; tarayıcıdaki Vite uygulaması buna eşleşir.
 *
 *   NODE_OPTIONS=--conditions=development pnpm exec tsx dev/preview-server.ts
 *
 * Eşleşme kodu stdout'a `PAIRING=` satırıyla ve /tmp/sovra-preview-payload.json dosyasına yazılır.
 * Yalnızca geliştirme içindir; uygulama paketine girmez.
 */
import { writeFileSync } from 'node:fs';
import { base64UrlEncode, randomBytes } from '@orkestra/wire/remote';
import { createRemoteServer, listenRemoteServer } from '@orkestra/wire/remote/node';
import {
  defineContract,
  createController,
  liveModel,
  liveState,
  type Controller,
} from '@orkestra/wire/rpc';
import { cell, expose, type Cell } from '@orkestra/wire/state';
import { z } from 'zod';
import {
  buildFixtures,
  FREE_ID,
  PERMISSION_CONVERSATION_ID,
  QUESTION_CONVERSATION_ID,
  RICH_CONVERSATION_ID,
} from './preview-fixtures';

const PORT = Number(process.env['SOVRA_PREVIEW_PORT'] ?? 47999);
const DEVICE_ID = 'preview-device-0001';
const SECRET = randomBytes(32);
const fx = buildFixtures();
const ok = <T>(data: T) => ({ success: true as const, data });
/** Geçmişi boş sohbet: boş başlangıç ekranını görmek için. */
const EMPTY_CONVERSATION_ID = 'conv-dmg';
/** Oturumu kapanmış sohbet: kapalı mesaj kutusunu görmek için. */
const CLOSED_CONVERSATION_ID = 'conv-wa';
const any = z.any();
const state = (key: z.ZodType) => liveModel({ key, states: { list: liveState({ data: any }) } });

// ── Canlı konular ───────────────────────────────────────────────────────────────────────────
const projectsCell = cell<unknown>(fx.projects);
const authCell = cell<unknown>(fx.auth);
const notificationsCell = cell<unknown>(fx.notifications);
const sessionsCell = cell<unknown>(fx.sessions);
const taskCells = new Map<string, Cell<unknown>>();
const statsCell = cell<unknown>(fx.taskStats);

type SessionCells = {
  state: Cell<unknown>;
  config: Cell<unknown>;
  usage: Cell<unknown>;
  plan: Cell<unknown>;
  agents: Cell<unknown>;
  activeTurn: Cell<unknown>;
};
const sessionCells = new Map<string, SessionCells>();

function baseSession(conversationId: string): Record<string, unknown> {
  const generating = conversationId === RICH_CONVERSATION_ID;
  const closed = conversationId === CLOSED_CONVERSATION_ID;
  return {
    lifecycle: generating ? 'working' : closed ? 'closed' : 'ready',
    activeTurnId: generating ? fx.activeTurn.id : null,
    historyRevision: 0,
    transcript: {
      generation: 'gen-1',
      historyRevision: 0,
      lastCommittedTurnSeq: null,
      activeTurn: generating ? fx.activeTurn : null,
    },
    pendingPermissions: conversationId === PERMISSION_CONVERSATION_ID ? [fx.pendingPermission] : [],
    pendingElicitations: conversationId === QUESTION_CONVERSATION_ID ? [fx.pendingElicitation] : [],
    queuedPrompts: [],
    lastStopReason: null,
    lastTurnErrored: false,
    agentTurnActive: generating,
    backgroundAgentCount: 0,
    isGenerating: generating,
    canSubmit: !closed,
    canCancel: generating,
    supportsSteering: true,
    activity: generating
      ? { turnStartedAt: Date.now() - 3 * 60_000, lastActivityAt: Date.now() }
      : null,
  };
}

function session(conversationId: string): SessionCells {
  let cells = sessionCells.get(conversationId);
  if (!cells) {
    cells = {
      state: cell<unknown>(baseSession(conversationId)),
      config: cell<unknown>(fx.sessionConfig),
      usage: cell<unknown>({ contextUsed: 84_000, contextSize: 200_000 }),
      plan: cell<unknown>([]),
      agents: cell<unknown>([]),
      activeTurn: cell<unknown>(null),
    };
    sessionCells.set(conversationId, cells);
  }
  return cells;
}

const topicContracts = {
  projects: defineContract({ projectList: state(z.void()) }),
  tasks: defineContract({
    taskList: state(z.object({ projectId: z.string() })),
    taskStats: liveModel({
      key: z.object({ projectId: z.string() }),
      states: { stats: liveState({ data: any }) },
    }),
  }),
  agents: defineContract({ auth: state(z.object({ host: any })) }),
  notifications: defineContract({ feed: state(z.void()) }),
  conversations: defineContract({
    acp: defineContract({
      sessions: state(z.object({ host: any, projectId: z.string() })),
      session: liveModel({
        key: z.object({ conversationId: z.string() }),
        states: {
          state: liveState({ data: any }),
          config: liveState({ data: any }),
          usage: liveState({ data: any }),
          plan: liveState({ data: any }),
          agents: liveState({ data: any }),
          activeTurn: liveState({ data: any }),
        },
      }),
    }),
  }),
};

const topicControllers: Record<string, Controller> = {
  projects: createController(topicContracts.projects, {
    projectList: expose(topicContracts.projects.projectList, { list: () => projectsCell }),
  }),
  tasks: createController(topicContracts.tasks, {
    taskList: expose(topicContracts.tasks.taskList, {
      list: (key) => {
        let c = taskCells.get(key.projectId);
        if (!c) {
          c = cell<unknown>({ tasks: fx.tasksByProject[key.projectId] ?? [] });
          taskCells.set(key.projectId, c);
        }
        return c;
      },
    }),
    taskStats: expose(topicContracts.tasks.taskStats, { stats: () => statsCell }),
  }),
  agents: createController(topicContracts.agents, {
    auth: expose(topicContracts.agents.auth, { list: () => authCell }),
  }),
  notifications: createController(topicContracts.notifications, {
    feed: expose(topicContracts.notifications.feed, { list: () => notificationsCell }),
  }),
  conversations: createController(topicContracts.conversations, {
    acp: {
      sessions: expose(topicContracts.conversations.acp.sessions, { list: () => sessionsCell }),
      session: expose(topicContracts.conversations.acp.session, {
        state: (key) => session(key.conversationId).state,
        config: (key) => session(key.conversationId).config,
        usage: (key) => session(key.conversationId).usage,
        plan: (key) => session(key.conversationId).plan,
        agents: (key) => session(key.conversationId).agents,
        activeTurn: (key) => session(key.conversationId).activeTurn,
      }),
    },
  }),
};

// ── Yordamlar ───────────────────────────────────────────────────────────────────────────────
function historyFor(conversationId: string): unknown[] {
  if (conversationId === RICH_CONVERSATION_ID) return fx.richHistory;
  if (conversationId === PERMISSION_CONVERSATION_ID) return fx.permissionHistory;
  if (conversationId === QUESTION_CONVERSATION_ID) return fx.questionHistory;
  if (conversationId === EMPTY_CONVERSATION_ID) return [];
  const conv = fx.conversationList.find((c) => c.id === conversationId);
  return [
    {
      id: `${conversationId}-t1`,
      seq: 1,
      initiator: 'user',
      items: [
        {
          kind: 'message',
          id: `${conversationId}-u`,
          role: 'user',
          text: conv?.title ?? 'Merhaba',
        },
        {
          kind: 'message',
          id: `${conversationId}-a`,
          role: 'assistant',
          text: 'Tamamdır, hallettim. Ayrıntılar yukarıda.',
        },
      ],
    },
  ];
}

const sideChatMessages: Array<{ id: string; role: 'user' | 'assistant'; text: string }> = [
  { id: 'sc-1', role: 'user', text: 'Ana ekran sıralaması neye göre?' },
  {
    id: 'sc-2',
    role: 'assistant',
    text: 'Önce seni bekleyenler, sonra çalışanlar, sabitlenenler ve tarih grupları geliyor.',
  },
];

const procedures: Record<string, (input: Record<string, unknown>) => unknown> = {
  'projects.resolveRepositoryDestination': (input) =>
    ok({ targetPath: `/Users/demo/Developer/${String(input['name'] ?? 'yeni')}` }),
  'projects.createProject': (input) =>
    ok({ id: `p-${Date.now()}`, name: input['name'], repositoryWorkspaceId: null }),
  'projects.ensureFreeChatProject': () => ok({ id: FREE_ID, repositoryWorkspaceId: null }),
  'tasks.createTask': () => ok({}),
  'mementos.getSidebarSnoozes': () => ok({}),
  'mementos.patchSidebarSnooze': () => ok({}),
  'conversations.getConversations': () => fx.conversationList,
  'conversations.getConversationsForTask': (input) =>
    fx.conversationList.filter((c) => c.taskId === input['taskId']),
  'conversations.getConversationsForProject': (input) =>
    fx.conversationList.filter((c) => c.projectId === input['projectId']),
  'conversations.createConversation': () => ok({}),
  'conversations.markConversationSeen': () => undefined,
  'conversations.readMediaPreview': () => {
    throw new Error('Önizlemede medya yok');
  },
  // Masaüstü yan sohbet yordamları sayfayı zarfsız döner (wire-controller `sideChatPage`).
  'conversations.sideChat.get': () => ({ messages: sideChatMessages }),
  'conversations.sideChat.send': (input) => {
    const text = String(input['text'] ?? '');
    sideChatMessages.push(
      { id: `sc-${sideChatMessages.length + 1}`, role: 'user', text },
      { id: `sc-${sideChatMessages.length + 2}`, role: 'assistant', text: 'Önizleme yanıtı.' }
    );
    return { messages: sideChatMessages };
  },
  'conversations.sideChat.clear': () => {
    sideChatMessages.length = 0;
    return { messages: sideChatMessages };
  },
  'conversations.acp.attach': () => ok(undefined),
  'conversations.acp.loadHistory': (input) => {
    const turns = historyFor(String(input['conversationId']));
    return ok({
      turns,
      nextCursor: null,
      position: { generation: 'gen-1', historyRevision: 0, lastCommittedTurnSeq: turns.length },
    });
  },
  'conversations.acp.sendPrompt': () => ok({ queued: false }),
  'conversations.acp.cancelTurn': () => ok(undefined),
  'conversations.acp.deleteQueuedPrompt': () => ok(undefined),
  'conversations.acp.changeQueuePromptOrder': () => ok(undefined),
  'conversations.acp.setOption': () => ok(undefined),
  'conversations.acp.cancelSubagent': () => ok(undefined),
  'conversations.acp.resolvePermission': () => ok(undefined),
  'conversations.acp.resolveElicitation': () => ok(undefined),
  'conversations.handoff.listAll': () => ok({ records: [], superseded: {} }),
  'conversations.handoff.put': () => ok(undefined),
  'conversations.handoff.markSuperseded': () => ok(undefined),
  'agents.listMetadata': () => fx.agentMeta,
  'agents.accountUsage': () => ok([]),
  'usageLimits.get': () => fx.usage,
  'sourceControl.checkout.getChangedFiles': () =>
    ok([
      {
        path: 'apps/orkestra-mobile/src/core/inbox.ts',
        status: 'added',
        additions: 260,
        deletions: 0,
      },
      {
        path: 'apps/orkestra-mobile/src/ui/screens/HomeScreen.tsx',
        status: 'modified',
        additions: 180,
        deletions: 720,
      },
    ]),
  'sourceControl.checkout.getFileHunks': () => ok([]),
  'sourceControl.review.list': () => ok([]),
  'sourceControl.review.files': () => ok([]),
  'sourceControl.review.hunks': () => ok([]),
  'sourceControl.review.setViewed': () => ok(undefined),
  'notifications.feed.markRead': () => ok(undefined),
  'notifications.feed.markAllRead': () => ok(undefined),
  'notifications.feed.dismiss': () => ok(undefined),
  'textGeneration.generatePromptSuggestions': () => ({
    source: 'heuristic',
    suggestions: ['Ekran görüntülerini karşılaştır', 'Değişiklikleri özetle'],
  }),
};

function routeTopic(topic: string) {
  const [domain, ...rest] = topic.split('.');
  const controller = domain ? topicControllers[domain] : undefined;
  return controller ? { controller, rest: rest.join('.') } : null;
}

const controller: Controller = {
  async call(path, input) {
    const handler = procedures[path];
    if (!handler) throw new Error(`Önizlemede tanımsız yordam: ${path}`);
    return handler((input ?? {}) as Record<string, unknown>);
  },
  resolveLive(topic) {
    const routed = routeTopic(topic);
    return routed ? routed.controller.resolveLive(routed.rest) : null;
  },
  acquireLive(topic) {
    const routed = routeTopic(topic);
    return routed ? routed.controller.acquireLive(routed.rest) : null;
  },
} as Controller;

const server = createRemoteServer({
  controller,
  lookupSecret: async (id) => (id === DEVICE_ID ? SECRET : null),
  hostInfo: () => ({
    hostId: 'host-preview',
    hostName: 'Demo MacBook',
    addresses: ['127.0.0.1'],
    port: PORT,
  }),
});
await listenRemoteServer(server, { host: '127.0.0.1', port: PORT });

const payload = JSON.stringify({
  k: 'orkestra-pair',
  v: 1,
  h: 'host-preview',
  n: 'Demo MacBook',
  a: ['127.0.0.1'],
  p: PORT,
  d: DEVICE_ID,
  s: base64UrlEncode(SECRET),
});
writeFileSync('/tmp/sovra-preview-payload.json', payload);
console.log(`PAIRING=${payload}`);
console.log(`Önizleme masaüstü 127.0.0.1:${PORT} üzerinde hazır.`);
