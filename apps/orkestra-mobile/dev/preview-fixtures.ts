/**
 * Önizleme sunucusunun (dev/preview-server.ts) gerçekçi örnek verileri. Biçimler
 * `src/core/mappers.ts` eşleyicilerinin kabul ettiği masaüstü yanıtlarıdır.
 */

export const FREE_ID = '__orkestra_free_chats__';
export const RICH_CONVERSATION_ID = 'conv-mobil-arayuz';
export const PERMISSION_CONVERSATION_ID = 'conv-prime-kargo';
export const QUESTION_CONVERSATION_ID = 'conv-stok-havuzu';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export function buildFixtures(now = Date.now()) {
  const iso = (ago: number) => new Date(now - ago).toISOString();

  const projects = {
    projects: [
      {
        type: 'local',
        id: 'p-orkestra',
        name: 'Orkestra',
        path: '/Users/demo/Developer/orkestra',
        repositoryWorkspaceId: 'ws-orkestra',
      },
      {
        type: 'local',
        id: 'p-seller',
        name: 'Mağaza Paneli',
        path: '/Users/demo/magaza-paneli',
        repositoryWorkspaceId: 'ws-seller',
      },
      {
        type: 'local',
        id: 'p-site',
        name: 'Açılış Sitesi',
        path: '/Users/demo/acilis-sitesi',
        repositoryWorkspaceId: 'ws-site',
      },
      {
        type: 'local',
        id: 'p-arsiv',
        name: 'Film Arşivi',
        path: '/Users/demo/Developer/film-arsivi',
        repositoryWorkspaceId: 'ws-arsiv',
      },
      {
        type: 'ssh',
        id: 'p-notlar',
        name: 'Notlar',
        path: '/home/demo/notlar',
        connectionId: 'huawei',
        repositoryWorkspaceId: 'ws-notlar',
      },
      {
        type: 'local',
        id: FREE_ID,
        name: 'Serbest sohbetler',
        path: '/Users/demo/.sovra/free',
        repositoryWorkspaceId: null,
      },
    ],
  };

  type Conv = {
    id: string;
    taskId: string;
    projectId: string;
    title: string;
    providerId: string;
    ago: number;
    agentStatus?: string;
    seen?: boolean;
    type?: string;
  };
  const conversations: Conv[] = [
    {
      id: RICH_CONVERSATION_ID,
      taskId: 't-mobil',
      projectId: 'p-orkestra',
      title: 'Mobil arayüz yenileme',
      providerId: 'claude',
      ago: 2 * MIN,
      agentStatus: 'working',
    },
    {
      id: 'conv-mobil-codex',
      taskId: 't-mobil',
      projectId: 'p-orkestra',
      title: 'Mobil arayüz — inceleme',
      providerId: 'codex',
      ago: 40 * MIN,
    },
    {
      id: PERMISSION_CONVERSATION_ID,
      taskId: 't-prime',
      projectId: 'p-seller',
      title: 'Kargo entegrasyonu yaması',
      providerId: 'codex',
      ago: 6 * MIN,
      agentStatus: 'awaiting-input',
    },
    {
      id: QUESTION_CONVERSATION_ID,
      taskId: 't-stok',
      projectId: 'p-seller',
      title: 'Stok kontrol havuzu',
      providerId: 'antigravity',
      ago: 12 * MIN,
      agentStatus: 'awaiting-input',
    },
    {
      id: 'conv-film',
      taskId: 't-film',
      projectId: 'p-arsiv',
      title: 'Film yükleyici dayanıklılığı',
      providerId: 'claude',
      ago: 25 * MIN,
      agentStatus: 'working',
    },
    {
      id: 'conv-limit',
      taskId: 't-limit',
      projectId: 'p-orkestra',
      title: 'Limit sıfırlama hakkı',
      providerId: 'antigravity',
      ago: 2 * HOUR,
      agentStatus: 'completed',
      seen: false,
    },
    {
      id: 'conv-landing',
      taskId: 't-landing',
      projectId: 'p-site',
      title: 'Açılış sayfası fiyat tablosu',
      providerId: 'gemini',
      ago: 3 * HOUR,
      agentStatus: 'error',
      seen: false,
    },
    {
      id: 'conv-free-1',
      taskId: 't-free-1',
      projectId: FREE_ID,
      title: 'Tanıtım videosu senaryosu',
      providerId: 'claude',
      ago: 5 * HOUR,
      agentStatus: 'completed',
      seen: true,
    },
    {
      id: 'conv-sidebar',
      taskId: 't-sidebar',
      projectId: 'p-orkestra',
      title: 'Kenar çubuğu sohbet sekmeleri',
      providerId: 'claude',
      ago: 22 * HOUR,
    },
    {
      id: 'conv-notlar',
      taskId: 't-notlar',
      projectId: 'p-notlar',
      title: 'FTS5 arama indeksi',
      providerId: 'kimi',
      ago: 26 * HOUR,
    },
    {
      id: 'conv-free-2',
      taskId: 't-free-2',
      projectId: FREE_ID,
      title: 'Sözleşme taslağı özeti',
      providerId: 'grok',
      ago: 30 * HOUR,
    },
    {
      id: 'conv-stok-senkron',
      taskId: 't-stok-senkron',
      projectId: 'p-seller',
      title: 'Stok senkronu bakiye kontrolü',
      providerId: 'codex',
      ago: 3 * DAY,
    },
    {
      id: 'conv-dmg',
      taskId: 't-dmg',
      projectId: 'p-arsiv',
      title: 'Mac .dmg imzalama',
      providerId: 'claude',
      ago: 4 * DAY,
    },
    {
      id: 'conv-wa',
      taskId: 't-wa',
      projectId: 'p-notlar',
      title: 'Bildirim botu yeniden eşleme',
      providerId: 'antigravity',
      ago: 9 * DAY,
    },
    {
      id: 'conv-pty',
      taskId: 't-mobil',
      projectId: 'p-orkestra',
      title: 'Terminal',
      providerId: 'claude',
      ago: 1 * HOUR,
      type: 'pty',
    },
  ];

  const conversationList = conversations.map((c) => ({
    id: c.id,
    taskId: c.taskId,
    projectId: c.projectId,
    title: c.title,
    taskName: c.title,
    providerId: c.providerId,
    type: c.type ?? 'acp',
    sessionId: `s-${c.id}`,
    lastInteractedAt: iso(c.ago),
    agentStatus: c.agentStatus ?? 'idle',
    agentStatusSeen: c.seen ?? true,
  }));

  const tasksByProject: Record<string, unknown[]> = {};
  for (const c of conversations) {
    const list = (tasksByProject[c.projectId] ??= []);
    if (list.some((t) => (t as { id: string }).id === c.taskId)) continue;
    list.push({
      id: c.taskId,
      projectId: c.projectId,
      name: c.title,
      status: c.agentStatus === 'working' ? 'in_progress' : 'todo',
      isPinned: false,
      updatedAt: iso(c.ago),
      lastInteractedAt: iso(c.ago),
      workspaceId: `ws-${c.taskId}`,
    });
  }

  const sessions: Record<string, unknown> = {
    [RICH_CONVERSATION_ID]: {
      conversationId: RICH_CONVERSATION_ID,
      providerId: 'claude',
      lifecycle: 'working',
      isGenerating: true,
      pendingPermissionCount: 0,
      backgroundAgentCount: 1,
      queuedPromptCount: 0,
      updatedAt: now - 20_000,
    },
    [PERMISSION_CONVERSATION_ID]: {
      conversationId: PERMISSION_CONVERSATION_ID,
      providerId: 'codex',
      lifecycle: 'ready',
      isGenerating: false,
      pendingPermissionCount: 1,
      backgroundAgentCount: 0,
      queuedPromptCount: 0,
      updatedAt: now - 6 * MIN,
    },
    'conv-film': {
      conversationId: 'conv-film',
      providerId: 'claude',
      lifecycle: 'working',
      isGenerating: true,
      pendingPermissionCount: 0,
      backgroundAgentCount: 0,
      queuedPromptCount: 1,
      updatedAt: now - 60_000,
    },
  };

  const taskStats = {
    byWorkspaceId: {
      'ws-orkestra': {
        diff: { additions: 1840, deletions: 612, files: 23 },
        branch: 'feat/mobil-yenileme',
      },
      'ws-seller': { diff: { additions: 74, deletions: 12, files: 3 }, branch: 'fix/prime-kargo' },
      'ws-arsiv': { diff: { additions: 210, deletions: 48, files: 5 }, branch: 'main' },
    },
  };

  const agentMeta = [
    { id: 'claude', name: 'Claude Code' },
    { id: 'codex', name: 'Codex' },
    { id: 'antigravity', name: 'Antigravity' },
    { id: 'gemini', name: 'Gemini' },
    { id: 'kimi', name: 'Kimi' },
    { id: 'grok', name: 'Grok' },
    { id: 'glm', name: 'GLM' },
  ];

  const authed = (providerId: string, name: string, account: string) => ({
    providerId,
    name,
    auth: { status: { kind: 'authenticated', account }, login: null },
  });
  const auth = {
    claude: authed('claude', 'Claude Code', 'demo@ornek.dev'),
    codex: authed('codex', 'Codex', 'demo@ornek.dev'),
    antigravity: authed('antigravity', 'Antigravity', 'demo@ornek.dev'),
    gemini: authed('gemini', 'Gemini', 'demo@ornek.dev'),
    kimi: authed('kimi', 'Kimi', 'demo'),
    grok: {
      providerId: 'grok',
      name: 'Grok',
      auth: { status: { kind: 'unauthenticated' }, login: null },
    },
  };

  const reset = (ms: number) => new Date(now + ms).toISOString();
  const usage = {
    providers: [
      {
        providerId: 'claude',
        status: 'available',
        plan: 'Max 20x',
        windows: [
          { label: '5 saat', usedPercent: 62, resetsAt: reset(2 * HOUR + 14 * MIN) },
          { label: 'Haftalık', usedPercent: 34, resetsAt: reset(3 * DAY) },
        ],
        balances: [],
        source: 'api',
        measuredAt: iso(MIN),
      },
      {
        providerId: 'codex',
        status: 'available',
        plan: 'Pro',
        windows: [
          { label: '5 saat', usedPercent: 88, resetsAt: reset(48 * MIN) },
          { label: 'Haftalık', usedPercent: 51, resetsAt: reset(4 * DAY) },
        ],
        balances: [],
        source: 'api',
        measuredAt: iso(MIN),
      },
      {
        providerId: 'antigravity',
        status: 'available',
        plan: 'Ultra',
        windows: [{ label: '5 saat', usedPercent: 18, resetsAt: reset(4 * HOUR) }],
        balances: [],
        source: 'api',
        measuredAt: iso(MIN),
      },
      {
        providerId: 'gemini',
        status: 'available',
        plan: 'AI Ultra',
        windows: [{ label: 'Günlük', usedPercent: 7, resetsAt: reset(9 * HOUR) }],
        balances: [],
        source: 'api',
        measuredAt: iso(MIN),
      },
      {
        providerId: 'kimi',
        status: 'available',
        plan: null,
        windows: [{ label: 'Haftalık', usedPercent: 41, resetsAt: reset(2 * DAY) }],
        balances: [],
        source: 'api',
        measuredAt: iso(MIN),
      },
      {
        providerId: 'grok',
        status: 'auth-required',
        plan: null,
        windows: [],
        balances: [],
        message: 'Giriş gerekli',
      },
    ],
  };

  const notifications: Record<string, unknown> = {
    n1: {
      id: 'n1',
      kind: 'agent-permission',
      title: 'Kargo entegrasyonu yaması onay bekliyor',
      body: 'Codex `pnpm test` komutunu çalıştırmak istiyor.',
      target: {
        kind: 'task',
        projectId: 'p-seller',
        taskId: 't-prime',
        conversationId: PERMISSION_CONVERSATION_ID,
      },
      createdAt: now - 6 * MIN,
      readAt: null,
    },
    n2: {
      id: 'n2',
      kind: 'agent-question',
      title: 'Stok kontrol havuzu soru soruyor',
      body: 'Antigravity hangi pazar yerinin öncelikli olduğunu soruyor.',
      target: {
        kind: 'task',
        projectId: 'p-seller',
        taskId: 't-stok',
        conversationId: QUESTION_CONVERSATION_ID,
      },
      createdAt: now - 12 * MIN,
      readAt: null,
    },
    n3: {
      id: 'n3',
      kind: 'agent-done',
      title: 'Limit sıfırlama hakkı tamamlandı',
      body: '65/65 test geçti, değişiklikler hazır.',
      target: {
        kind: 'task',
        projectId: 'p-orkestra',
        taskId: 't-limit',
        conversationId: 'conv-limit',
      },
      createdAt: now - 2 * HOUR,
      readAt: null,
    },
    n4: {
      id: 'n4',
      kind: 'agent-error',
      title: 'Açılış sayfası hata verdi',
      body: 'Gemini: derleme 2 tür hatasıyla durdu.',
      target: {
        kind: 'task',
        projectId: 'p-site',
        taskId: 't-landing',
        conversationId: 'conv-landing',
      },
      createdAt: now - 3 * HOUR,
      readAt: now - HOUR,
    },
  };

  const sessionConfig = {
    modelOptions: {
      selected: 'opus',
      available: [
        { id: 'opus', name: 'Opus 5.5', description: 'En yetenekli' },
        { id: 'sonnet', name: 'Sonnet 5.5', description: 'Dengeli' },
        { id: 'haiku', name: 'Haiku 5.5', description: 'Hızlı' },
      ],
    },
    efforts: {
      selected: 'high',
      available: [
        { id: 'low', name: 'Düşük' },
        { id: 'medium', name: 'Orta' },
        { id: 'high', name: 'Yüksek' },
        { id: 'xhigh', name: 'Çok yüksek' },
      ],
    },
    modeOptions: {
      selected: 'default',
      available: [
        { id: 'default', name: 'Her seferinde sor' },
        { id: 'acceptEdits', name: 'Düzenlemeleri kabul et' },
        { id: 'plan', name: 'Plan modu' },
        { id: 'bypassPermissions', name: 'Tam yetki' },
      ],
    },
    availableCommands: [
      { name: 'compact', description: 'Bağlamı sıkıştır' },
      { name: 'review', description: 'Değişiklikleri incele' },
    ],
  };

  const msg = (id: string, role: 'user' | 'assistant', text: string, createdAt?: number) => ({
    kind: 'message',
    id,
    role,
    text,
    ...(createdAt ? { createdAt } : {}),
  });

  const richHistory = [
    {
      id: 'turn-1',
      seq: 1,
      initiator: 'user',
      startedAt: now - 50 * MIN,
      completedAt: now - 44 * MIN,
      items: [
        msg(
          'm1',
          'user',
          'Telefondaki APK’nın ana ekranı çok kalabalık. Neyin fazla olduğunu çıkar, bana kısa bir plan yaz.',
          now - 50 * MIN
        ),
        {
          kind: 'thinking',
          id: 'th1',
          text: 'Ana ekranda arama, filtre, ajan şeridi ve proje ağacı aynı anda görünüyor…',
          status: 'done',
          durationMs: 8_000,
        },
        {
          kind: 'read-file-tool-call',
          id: 'tc1',
          title: 'HomeScreen.tsx okundu',
          path: 'apps/orkestra-mobile/src/ui/screens/HomeScreen.tsx',
          status: 'completed',
        },
        {
          kind: 'search-tool-call',
          id: 'tc2',
          title: '“mac-project” arandı',
          query: 'mac-project',
          matchCount: 41,
          status: 'completed',
        },
        msg(
          'm2',
          'assistant',
          [
            '## Ana ekranda fazla olanlar',
            '',
            'Üç ayrı yerde aynı **proje listesi** var: ana ekran, Projeler sekmesi ve yan çekmece. Ayrıca başlıkta beş küçük ikon duruyor.',
            '',
            '1. Proje ağacını ana ekrandan kaldır, yerine tarih gruplu gelen kutusu koy.',
            '2. Yan çekmeceyi kaldır — Android geri hareketiyle çakışıyor.',
            '3. Yeni sohbeti tek kutuya indir: yaz → ajan seç → gönder.',
            '',
            '| Alan | Şimdi | Sonra |',
            '| --- | --- | --- |',
            '| Başlık ikonları | 5 | 2 |',
            '| Composer çipleri | 9 | 2 |',
            '',
            'İstersen hemen başlayayım; ilk adım `HomeScreen.tsx` olur.',
          ].join('\n'),
          now - 44 * MIN
        ),
      ],
    },
    {
      id: 'turn-2',
      seq: 2,
      initiator: 'user',
      startedAt: now - 30 * MIN,
      completedAt: now - 22 * MIN,
      items: [
        msg('m3', 'user', 'Tamam başla. Testleri de çalıştır.', now - 30 * MIN),
        {
          kind: 'create-plan-tool-call',
          id: 'plan1',
          status: 'completed',
          entries: [
            { id: 'e1', content: 'Gelen kutusu modelini yaz', status: 'completed' },
            { id: 'e2', content: 'Ana ekranı yeniden kur', status: 'completed' },
            { id: 'e3', content: 'Testleri çalıştır', status: 'completed' },
          ],
        },
        {
          kind: 'modify-file-tool-call',
          id: 'tc3',
          title: 'inbox.ts düzenlendi',
          path: 'apps/orkestra-mobile/src/core/inbox.ts',
          status: 'completed',
          oldText: "export type InboxFilter = 'all';\n",
          newText: "export type InboxStatus =\n  | 'permission'\n  | 'working'\n  | 'idle';\n",
        },
        {
          kind: 'execute-tool-call',
          id: 'tc4',
          title: 'Testler çalıştırıldı',
          command: 'pnpm exec vitest run',
          status: 'completed',
          outputText:
            ' Test Files  37 passed (37)\n      Tests  202 passed (202)\n   Duration  4.18s',
        },
        msg(
          'm4',
          'assistant',
          'Gelen kutusu hazır ve **202/202 test** geçti. Şimdi ekran görüntülerini alıp karşılaştırıyorum.\n\n```ts\nconst model = buildInbox({ conversations, sessions, projects });\n```',
          now - 22 * MIN
        ),
      ],
    },
  ];

  const activeTurn = {
    id: 'turn-3',
    seq: 3,
    initiator: 'user',
    startedAt: now - 3 * MIN,
    items: [
      msg('m5', 'user', 'Sohbet ekranındaki üst ikonları da sadeleştir.', now - 3 * MIN),
      {
        kind: 'read-file-tool-call',
        id: 'tc5',
        title: 'ChatScreen.tsx okunuyor',
        path: 'apps/orkestra-mobile/src/ui/screens/ChatScreen.tsx',
        status: 'in_progress',
      },
    ],
  };

  const permissionHistory = [
    {
      id: 'pturn-1',
      seq: 1,
      initiator: 'user',
      startedAt: now - 9 * MIN,
      items: [
        msg(
          'pm1',
          'user',
          'Kargo entegrasyonu yamasını uygula ve testleri çalıştır.',
          now - 9 * MIN
        ),
        msg(
          'pm2',
          'assistant',
          'Yamayı uyguladım; şimdi test paketini çalıştırmam gerekiyor.',
          now - 7 * MIN
        ),
      ],
    },
  ];

  const pendingPermission = {
    requestId: 'perm-1',
    toolCall: { title: 'Komut çalıştır', command: 'pnpm test --filter magaza-paneli' },
    options: [
      { optionId: 'allow-once', name: 'Bir kez izin ver', kind: 'allow_once' },
      { optionId: 'allow-always', name: 'Her zaman izin ver', kind: 'allow_always' },
      { optionId: 'reject', name: 'Reddet', kind: 'reject_once' },
    ],
  };

  const questionHistory = [
    {
      id: 'qturn-1',
      seq: 1,
      initiator: 'user',
      startedAt: now - 14 * MIN,
      items: [
        msg('qm1', 'user', 'Stok kontrol havuzunu kur.', now - 14 * MIN),
        msg('qm2', 'assistant', 'Başlamadan önce bir şeyi netleştirmem gerekiyor.', now - 12 * MIN),
      ],
    },
  ];

  const pendingElicitation = {
    requestId: 'eli-1',
    mode: 'form',
    message: 'Stok kontrolünde hangi pazar yeri öncelikli olsun?',
    requestedSchema: {
      type: 'object',
      properties: {
        market: {
          type: 'string',
          title: 'Pazar yeri',
          oneOf: [
            { const: 'amazon-us', title: 'Amazon ABD' },
            { const: 'amazon-uk', title: 'Amazon İngiltere' },
            { const: 'walmart', title: 'Walmart' },
          ],
        },
      },
      required: ['market'],
    },
  };

  return {
    projects,
    conversationList,
    tasksByProject,
    sessions,
    taskStats,
    agentMeta,
    auth,
    usage,
    notifications,
    sessionConfig,
    richHistory,
    activeTurn,
    permissionHistory,
    pendingPermission,
    questionHistory,
    pendingElicitation,
  };
}
