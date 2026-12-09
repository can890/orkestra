import { describe, expect, it } from 'vitest';
import {
  buildInbox,
  compactTime,
  conversationStatus,
  FREE_CHAT_FILTER,
  inboxGroupFor,
} from './inbox';
import type { ConversationView, ProjectView, SessionSummaryView } from './mappers';
import { FREE_CHAT_PROJECT_ID } from './wire-client';

const NOW = new Date('2026-11-27T15:00:00').getTime();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const projects: ProjectView[] = [
  {
    id: 'p1',
    name: 'Orkestra',
    path: '/w/orkestra',
    remote: false,
    hostRef: 'local',
    repositoryWorkspaceId: 'ws1',
  },
  {
    id: 'p2',
    name: 'Pusula',
    path: '/w/pusula',
    remote: false,
    hostRef: 'local',
    repositoryWorkspaceId: null,
  },
];

function conv(id: string, overrides: Partial<ConversationView> = {}): ConversationView {
  return {
    id,
    taskId: `t-${id}`,
    projectId: 'p1',
    title: `Sohbet ${id}`,
    providerId: 'claude',
    chatCapable: true,
    hasSession: true,
    lastInteractedAt: new Date(NOW - HOUR).toISOString(),
    agentStatus: 'idle',
    ...overrides,
  };
}

function session(conversationId: string, overrides: Partial<SessionSummaryView> = {}) {
  return {
    conversationId,
    providerId: 'claude',
    lifecycle: 'ready',
    isGenerating: false,
    pendingPermissionCount: 0,
    backgroundAgentCount: 0,
    queuedPromptCount: 0,
    title: null,
    updatedAt: 0,
    ...overrides,
  } as SessionSummaryView;
}

describe('conversationStatus', () => {
  it('izin bekleyen oturumu her şeyin önüne koyar', () => {
    expect(
      conversationStatus(conv('a'), session('a', { pendingPermissionCount: 1, isGenerating: true }))
    ).toBe('permission');
  });

  it('görülmemiş hata ve tamamlanmayı ayırır, görülmüşleri sakin sayar', () => {
    expect(
      conversationStatus(conv('a', { agentStatus: 'error', agentStatusSeen: false }), undefined)
    ).toBe('error');
    expect(
      conversationStatus(conv('a', { agentStatus: 'error', agentStatusSeen: true }), undefined)
    ).toBe('idle');
    expect(
      conversationStatus(conv('a', { agentStatus: 'completed', agentStatusSeen: false }), undefined)
    ).toBe('unread');
  });
});

describe('buildInbox', () => {
  it('her satırı tek bölüme yerleştirir ve tarih gruplarını sıralar', () => {
    const conversations = [
      conv('perm'),
      conv('work', { lastInteractedAt: new Date(NOW - 3 * DAY).toISOString() }),
      conv('pin', { lastInteractedAt: new Date(NOW - 10 * DAY).toISOString() }),
      conv('today'),
      conv('yday', { lastInteractedAt: new Date(NOW - DAY).toISOString() }),
      conv('old', { lastInteractedAt: new Date(NOW - 40 * DAY).toISOString() }),
    ];
    const model = buildInbox({
      conversations,
      sessions: {
        perm: session('perm', { pendingPermissionCount: 2 }),
        work: session('work', { isGenerating: true }),
      },
      projects,
      pinnedKeys: ['p1::t-pin'],
      now: NOW,
    });
    // Ayrı "Seni bekliyor" bölümü yok: onay bekleyen sohbet kendi tarih grubunda, rozetiyle durur.
    expect(model).not.toHaveProperty('attention');
    expect(model.working.map((r) => r.primary.id)).toEqual(['work']);
    expect(model.pinned.map((r) => r.primary.id)).toEqual(['pin']);
    const todayIds = model.groups.find((g) => g.id === 'today')!.rows.map((r) => r.primary.id);
    expect(todayIds.sort()).toEqual(['perm', 'today']);
    expect(model.groups.find((g) => g.id === 'today')!.rows.find((r) => r.primary.id === 'perm')!.status).toBe(
      'permission'
    );
    expect(model.groups.map((g) => [g.id, g.rows.length])).toEqual([
      ['today', 2],
      ['yesterday', 1],
      ['older', 1],
    ]);
    expect(model.visibleCount).toBe(6);
  });

  it('aynı görevin sohbetlerini birleştirir ve en acil sohbeti açar', () => {
    const model = buildInbox({
      conversations: [
        conv('a', { taskId: 't1', providerId: 'claude' }),
        conv('b', { taskId: 't1', providerId: 'codex', agentStatus: 'awaiting-input' }),
      ],
      sessions: {},
      projects,
      now: NOW,
    });
    const row = model.groups[0]!.rows[0]!;
    expect(model.groups[0]!.rows).toHaveLength(1);
    expect(row.primary.id).toBe('b');
    expect(row.status).toBe('question');
    expect(row.conversationCount).toBe(2);
    // Açılacak (en acil) sohbetin ajanı başta durur.
    expect(row.providers).toEqual(['codex', 'claude']);
  });

  it('terminal oturumlarını atlar, serbest sohbetleri ayrı çipte toplar', () => {
    const model = buildInbox({
      conversations: [
        conv('term', { chatCapable: false }),
        conv('free', { projectId: FREE_CHAT_PROJECT_ID }),
        conv('s', { projectId: 'p2' }),
      ],
      sessions: {},
      projects,
      now: NOW,
    });
    expect(model.visibleCount).toBe(2);
    expect(model.projectChips.map((c) => c.id).sort()).toEqual([FREE_CHAT_FILTER, 'p2']);
    const free = model.groups[0]!.rows.find((r) => r.primary.id === 'free')!;
    expect(free.isFreeChat).toBe(true);
    expect(free.projectName).toBeNull();
  });

  it('proje süzgeci ve arama birlikte çalışır; çipler süzgeçten etkilenmez', () => {
    const input = {
      conversations: [
        conv('a', { title: 'Mobil arayüz', projectId: 'p1' }),
        conv('b', { title: 'Film yükleyici', projectId: 'p2' }),
        conv('c', { title: 'Mobil bildirim', projectId: 'p2', providerId: 'kimi' }),
      ],
      sessions: {},
      projects,
      now: NOW,
      providerLabel: (id: string) => (id === 'kimi' ? 'Kimi' : id),
    };
    const filtered = buildInbox({ ...input, projectFilter: 'p2', query: 'mobil' });
    expect(filtered.visibleCount).toBe(1);
    expect(filtered.groups[0]!.rows[0]!.primary.id).toBe('c');
    expect(filtered.projectChips).toHaveLength(2);
    expect(buildInbox({ ...input, query: 'KİMİ' }).visibleCount).toBe(1);
    expect(buildInbox({ ...input, query: 'pusula' }).visibleCount).toBe(2);
  });

  it('ertelenen görevleri yalnızca ertelenenler bölümünde gösterir', () => {
    const model = buildInbox({
      conversations: [conv('a', { taskId: 't1' }), conv('b', { taskId: 't2' })],
      sessions: { a: session('a', { pendingPermissionCount: 1 }) },
      projects,
      snoozes: { t1: { projectId: 'p1', until: Date.now() + HOUR } },
      now: NOW,
    });
    expect(model.groups.flatMap((g) => g.rows).map((r) => r.primary.id)).toEqual(['b']);
    expect(model.snoozed.map((s) => s.row.primary.id)).toEqual(['a']);
    expect(model.visibleCount).toBe(1);
  });

  it('hızlı durum süzgeçleri (çalışan, sabitli) ve canlı sayaçları doğru hesaplar', () => {
    const base = {
      conversations: [
        conv('perm'),
        conv('work'),
        conv('pin'),
        conv('idle'),
      ],
      sessions: {
        perm: session('perm', { pendingPermissionCount: 1 }),
        work: session('work', { isGenerating: true }),
      },
      projects,
      pinnedKeys: ['p1::t-pin', 'p1::t-perm'],
      now: NOW,
    };

    const all = buildInbox(base);
    expect(all.counts).toEqual({ all: 4, working: 1, pinned: 2 });

    const onlyWorking = buildInbox({ ...base, statusFilter: 'working' });
    expect(onlyWorking.visibleCount).toBe(1);
    expect(onlyWorking.working.map((r) => r.primary.id)).toEqual(['work']);
    expect(onlyWorking.counts.all).toBe(4);

    const onlyPinned = buildInbox({ ...base, statusFilter: 'pinned' });
    expect(onlyPinned.visibleCount).toBe(2);
    expect(onlyPinned.pinned.map((r) => r.primary.id).sort()).toEqual(['perm', 'pin']);
  });
});

describe('zaman yardımcıları', () => {
  it('tarih gruplarını gün sınırına göre seçer', () => {
    const midnight = new Date('2026-11-27T00:00:00').getTime();
    expect(inboxGroupFor(midnight + 1, NOW)).toBe('today');
    expect(inboxGroupFor(midnight - 1, NOW)).toBe('yesterday');
    expect(inboxGroupFor(midnight - 3 * DAY, NOW)).toBe('week');
    expect(inboxGroupFor(midnight - 8 * DAY, NOW)).toBe('older');
  });

  it('kısa zaman etiketleri üretir', () => {
    expect(compactTime(NOW - 20_000, NOW)).toBe('şimdi');
    expect(compactTime(NOW - 5 * 60_000, NOW)).toBe('5 dk');
    expect(compactTime(NOW - 3 * HOUR, NOW)).toBe('3 sa');
    expect(compactTime(NOW - DAY, NOW)).toBe('dün');
    expect(compactTime(NOW - 3 * DAY, NOW)).toBe('3 gün');
    expect(compactTime(0, NOW)).toBe('');
  });
});
