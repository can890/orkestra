import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HeySovraSyncSnapshot } from '@core/features/hey-sovra/api/contract';
import {
  createTekBeyinSyncStore,
  mergeSyncSnapshot,
  resolveTekBeyinAtlasMirrorPath,
  TEK_BEYIN_SNAPSHOT_FILENAME,
} from './tek-beyin-sync';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tek-beyin-sync-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makeSnapshot(overrides: Partial<HeySovraSyncSnapshot> = {}): HeySovraSyncSnapshot {
  return {
    version: 1,
    hostName: 'Mac',
    updatedAt: 1_700_000_010_000,
    activeConversationIds: {
      desktop: 'conv-d1',
      mobile: 'conv-m1',
    },
    conversations: {
      desktop: [
        {
          id: 'conv-d1',
          title: 'Mac sohbeti',
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_010_000,
          messages: [
            {
              id: 'm1',
              role: 'user',
              text: 'Merhaba Sovra',
              createdAt: 1_700_000_000_000,
              source: 'desktop',
            },
          ],
        },
      ],
      mobile: [
        {
          id: 'conv-m1',
          title: 'Mobil sohbet',
          createdAt: 1_700_000_001_000,
          updatedAt: 1_700_000_005_000,
          messages: [
            {
              id: 'mm1',
              role: 'user',
              text: 'Durum ne?',
              createdAt: 1_700_000_001_000,
              source: 'mobile',
            },
          ],
        },
      ],
    },
    trackedTasks: [
      {
        conversationId: 'task-conv-1',
        taskId: 't1',
        projectId: 'p1',
        projectName: 'cansellerai',
        taskTitle: 'Testleri koş',
        agentPrompt: 'Testleri çalıştır',
        provider: 'antigravity',
        channel: 'mobile',
        heySovraConversationId: 'conv-m1',
        status: 'running',
        dispatchedAt: 1_700_000_002_000,
        completedAt: null,
        lastAssistantText: null,
        announcedTurnKey: null,
      },
    ],
    lastWakeAt: {
      desktop: 1_700_000_010_000,
      mobile: 1_700_000_005_000,
    },
    ...overrides,
  };
}

describe('mergeSyncSnapshot', () => {
  it('merges Mac and Huawei snapshots monotonically (LWW) without losing messages or completed tasks', () => {
    const now = 1_700_000_050_000;
    const mac = makeSnapshot();
    const huawei = makeSnapshot({
      hostName: 'Huawei',
      updatedAt: 1_700_000_040_000,
      activeConversationIds: {
        desktop: 'conv-d1',
        mobile: 'conv-m2',
      },
      conversations: {
        desktop: [
          {
            id: 'conv-d1',
            title: 'Mac sohbeti',
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_020_000,
            messages: [
              {
                id: 'm2',
                role: 'assistant',
                text: 'Selam, nasıl yardımcı olayım?',
                createdAt: 1_700_000_020_000,
                source: 'desktop',
                audioBase64: 'SHOULD_BE_STRIPPED',
                audioMimeType: 'audio/mpeg',
              },
            ],
          },
        ],
        mobile: [
          {
            id: 'conv-m2',
            title: 'Huawei mobil devamı',
            createdAt: 1_700_000_030_000,
            updatedAt: 1_700_000_040_000,
            messages: [
              {
                id: 'mm2',
                role: 'user',
                text: 'Huawei üzerinden devam',
                createdAt: 1_700_000_030_000,
                source: 'wake-mobile',
              },
            ],
          },
        ],
      },
      trackedTasks: [
        {
          conversationId: 'task-conv-1',
          taskId: 't1',
          projectId: 'p1',
          projectName: 'cansellerai',
          taskTitle: 'Testleri koş',
          agentPrompt: 'Testleri çalıştır',
          provider: 'antigravity',
          channel: 'mobile',
          heySovraConversationId: 'conv-m1',
          status: 'completed',
          dispatchedAt: 1_700_000_002_000,
          completedAt: 1_700_000_035_000,
          lastAssistantText: 'Tüm 42 test geçti.',
          announcedTurnKey: 'turn-1',
        },
      ],
      lastWakeAt: {
        desktop: 1_700_000_008_000,
        mobile: 1_700_000_040_000,
      },
    });

    const merged = mergeSyncSnapshot(mac, huawei, { now });

    expect(merged.updatedAt).toBe(1_700_000_040_000);
    expect(merged.activeConversationIds.mobile).toBe('conv-m2');
    expect(merged.conversations.desktop).toHaveLength(1);
    expect(merged.conversations.desktop[0]!.messages.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(merged.conversations.desktop[0]!.messages[1]).not.toHaveProperty('audioBase64');
    expect(merged.conversations.mobile.map((c) => c.id)).toEqual(['conv-m2', 'conv-m1']);
    expect(merged.trackedTasks).toHaveLength(1);
    expect(merged.trackedTasks[0]!.status).toBe('completed');
    expect(merged.trackedTasks[0]!.lastAssistantText).toBe('Tüm 42 test geçti.');
    expect(merged.lastWakeAt).toEqual({
      desktop: 1_700_000_010_000,
      mobile: 1_700_000_040_000,
    });
  });

  it('prunes expired conversations older than 24 hours during merge', () => {
    const now = 1_700_200_000_000;
    const stale = makeSnapshot({ updatedAt: 1_700_000_010_000 });
    const fresh = makeSnapshot({
      updatedAt: now - 1_000,
      activeConversationIds: { desktop: 'conv-fresh', mobile: '' },
      conversations: {
        desktop: [
          {
            id: 'conv-fresh',
            title: 'Güncel',
            createdAt: now - 2_000,
            updatedAt: now - 1_000,
            messages: [
              {
                id: 'mf1',
                role: 'user',
                text: 'Güncel mesaj',
                createdAt: now - 1_000,
                source: 'desktop',
              },
            ],
          },
        ],
        mobile: [],
      },
      trackedTasks: [],
    });

    const merged = mergeSyncSnapshot(stale, fresh, { now });
    expect(merged.conversations.desktop.map((c) => c.id)).toEqual(['conv-fresh']);
    expect(merged.conversations.mobile).toEqual([]);
    expect(merged.trackedTasks).toEqual([]);
  });
});

describe('createTekBeyinSyncStore', () => {
  it('writes atomically to userData and optional Atlas mirror without leaving temp files or audio bytes', async () => {
    const root = await makeTempDir();
    const userDataDir = join(root, 'userData');
    const atlasDir = join(root, 'Atlas', '850-Atlas');
    await mkdir(atlasDir, { recursive: true });

    const resolvedMirror = resolveTekBeyinAtlasMirrorPath({ homeDir: root, env: {} });
    expect(resolvedMirror).toBe(join(atlasDir, TEK_BEYIN_SNAPSHOT_FILENAME));

    const store = createTekBeyinSyncStore({
      userDataDir,
      homeDir: root,
      env: {},
      now: () => 1_700_000_020_000,
    });

    const snap = makeSnapshot();
    snap.conversations.desktop[0]!.messages[0]!.audioBase64 = 'TOP_SECRET_AUDIO';
    await store.writeSnapshot(snap);

    const userDataFiles = await readdir(userDataDir);
    expect(userDataFiles).toEqual([TEK_BEYIN_SNAPSHOT_FILENAME]);

    const mirrorRaw = await readFile(join(atlasDir, TEK_BEYIN_SNAPSHOT_FILENAME), 'utf8');
    expect(mirrorRaw).not.toContain('TOP_SECRET_AUDIO');

    const loaded = await store.readSnapshot();
    expect(loaded).not.toBeNull();
    expect(loaded?.conversations.desktop[0]?.messages[0]?.text).toBe('Merhaba Sovra');
    expect(loaded?.conversations.desktop[0]?.messages[0]).not.toHaveProperty('audioBase64');
  });

  it('merges primary and Atlas mirror snapshots on read when mirror has newer updates', async () => {
    const root = await makeTempDir();
    const userDataDir = join(root, 'userData');
    const mirrorPath = join(root, 'mirror', TEK_BEYIN_SNAPSHOT_FILENAME);
    await mkdir(join(root, 'mirror'), { recursive: true });

    const store = createTekBeyinSyncStore({
      userDataDir,
      atlasMirrorPath: mirrorPath,
      now: () => 1_700_000_050_000,
    });

    await store.writeSnapshot(makeSnapshot());

    // Huawei tarafından Atlas aynasına daha güncel bir mobil mesaj geldiğini simüle et.
    const newerMirror = makeSnapshot({
      hostName: 'Huawei',
      updatedAt: 1_700_000_040_000,
      conversations: {
        desktop: [],
        mobile: [
          {
            id: 'conv-m1',
            title: 'Mobil sohbet',
            createdAt: 1_700_000_001_000,
            updatedAt: 1_700_000_040_000,
            messages: [
              {
                id: 'mm-huawei',
                role: 'assistant',
                text: 'Huawei yanıtı',
                createdAt: 1_700_000_040_000,
                source: 'mobile',
              },
            ],
          },
        ],
      },
    });
    await writeFile(mirrorPath, JSON.stringify(newerMirror), 'utf8');

    const merged = await store.readSnapshot();
    expect(merged?.conversations.mobile[0]?.messages.map((m) => m.id)).toEqual([
      'mm1',
      'mm-huawei',
    ]);
  });
});
