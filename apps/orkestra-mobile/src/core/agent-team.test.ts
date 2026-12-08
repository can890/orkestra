import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_TEAM_PREFS_STORAGE_KEY,
  DEFAULT_REMOTE_CATALOG,
  TEAM_PRESETS,
  buildOrchestraSettings,
  buildTeamBlueprintFromPreset,
  estimateBlueprintSavingsPct,
  loadAgentTeamPreferences,
  mapOrchestraBoard,
  mapOrchestraSession,
  mapRemoteAgentCatalog,
  roleLabel,
  saveAgentTeamPreferences,
  stageLabel,
  verifierStatusLabel,
  workerStatusLabel,
  type RemoteCatalogAgent,
} from './agent-team';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe('agent-team', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('3 masaüstü ön ayarını (Gemini 4 Üçlü Takım, Karma Süper Takım, Ekonomik Turbo) eksiksiz tanımlar', () => {
    expect(TEAM_PRESETS.map((p) => p.id)).toEqual([
      'gemini-4-trinity',
      'cross-provider-elite',
      'eco-turbo',
    ]);
  });

  it('boş katalog verildiğinde varsayılan katalogla Gemini 4 Üçlü Takım blueprint kurar', () => {
    const bp = buildTeamBlueprintFromPreset('gemini-4-trinity', []);
    expect(bp.enabled).toBe(true);
    expect(bp.presetId).toBe('gemini-4-trinity');
    expect(bp.lead).toEqual({
      providerId: 'antigravity',
      modelId: 'gemini-4-neon-high',
      effort: 'high',
    });
    expect(bp.worker).toEqual({
      providerId: 'antigravity',
      modelId: 'gemini-4-hydrogen-high',
      effort: 'high',
    });
    expect(bp.verifier).toEqual({
      providerId: 'antigravity',
      modelId: 'gemini-4-carbon-high',
      effort: 'high',
    });
    expect(bp.scribe).toEqual({
      providerId: 'antigravity',
      modelId: 'gemini-4-hydrogen-low',
      effort: 'low',
    });
    expect(estimateBlueprintSavingsPct(bp)).toBeGreaterThanOrEqual(45);
  });

  it('Karma Süper Takım ön ayarında çapraz sağlayıcı seçer ve doğrulayıcıyı işçiden ayırır', () => {
    const bp = buildTeamBlueprintFromPreset('cross-provider-elite', DEFAULT_REMOTE_CATALOG);
    expect(bp.lead.providerId).toBe('claude');
    expect(bp.worker.providerId).toBe('antigravity');
    expect(bp.verifier.providerId).toBe('codex');
    expect(bp.verifier.providerId).not.toBe(bp.worker.providerId);
  });

  it('yalnızca sınırlı ajan kuruluysa mevcut ajanlara akıllıca düşer', () => {
    const partialCatalog: RemoteCatalogAgent[] = [
      {
        id: 'claude',
        name: 'Claude',
        installed: true,
        supportsAcp: true,
        models: [
          { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
          { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
        ],
      },
    ];
    const bp = buildTeamBlueprintFromPreset('gemini-4-trinity', partialCatalog);
    expect(bp.lead.providerId).toBe('claude');
    expect(bp.lead.modelId).toBe('claude-opus-5-5');
    expect(bp.worker.modelId).toBe('claude-sonnet-5-5');
    expect(bp.verifier.modelId).toBe('claude-opus-5-5');
    expect(bp.scribe.modelId).toBe('claude-haiku-5-5');
  });

  it('buildOrchestraSettings masaüstü orchestraSettingsSchema formatıyla uyumlu yük üretir', () => {
    const bp = buildTeamBlueprintFromPreset('eco-turbo', DEFAULT_REMOTE_CATALOG);
    const settings = buildOrchestraSettings(bp, DEFAULT_REMOTE_CATALOG, {
      maxParallel: 4,
      isolateWorktrees: true,
      autoApproveWorkers: false,
    });
    expect(settings.conductorProviderId).toBe(bp.lead.providerId);
    expect(settings.conductorModel).toBe(bp.lead.modelId);
    expect(settings.maxParallel).toBe(4);
    expect(settings.isolateWorktrees).toBe(true);
    expect(settings.autoApproveWorkers).toBe(false);
    expect(settings.workers.length).toBeGreaterThan(0);
    expect(settings.teamBlueprint.presetId).toBe('eco-turbo');
    expect(settings.teamBlueprint.offLimitsPatterns.length).toBeGreaterThan(0);
  });

  it('localStorage içinde son kullanılan Ajan Takımı tercihlerini saklar ve geri yükler', () => {
    const bp = buildTeamBlueprintFromPreset('cross-provider-elite', DEFAULT_REMOTE_CATALOG);
    bp.worker.effort = 'medium';
    saveAgentTeamPreferences({
      presetId: 'cross-provider-elite',
      blueprint: bp,
      maxParallel: 2,
      isolateWorktrees: false,
      autoApproveWorkers: true,
    });

    expect(localStorage.getItem(AGENT_TEAM_PREFS_STORAGE_KEY)).toBeTruthy();
    const loaded = loadAgentTeamPreferences(DEFAULT_REMOTE_CATALOG);
    expect(loaded.presetId).toBe('cross-provider-elite');
    expect(loaded.blueprint.worker.effort).toBe('medium');
    expect(loaded.maxParallel).toBe(2);
    expect(loaded.isolateWorktrees).toBe(false);
    expect(loaded.autoApproveWorkers).toBe(true);
  });

  it('uzak orkestra oturumunu, işçileri, panoyu ve katalog yanıtlarını güvenli eşler', () => {
    const catalog = mapRemoteAgentCatalog([
      {
        id: 'antigravity',
        name: 'Antigravity',
        installed: true,
        supportsAcp: true,
        models: [{ id: 'gemini-4-neon-high', name: 'Gemini 4 Neon' }],
      },
      { bad: true },
    ]);
    expect(catalog).toHaveLength(1);
    expect(catalog[0]?.models[0]?.id).toBe('gemini-4-neon-high');

    const session = mapOrchestraSession({
      conversationId: 'conv-1',
      settings: {
        conductorProviderId: 'antigravity',
        conductorModel: 'gemini-4-neon-high',
        maxParallel: 3,
        autoApproveWorkers: true,
        isolateWorktrees: true,
        teamBlueprint: {
          enabled: true,
          presetId: 'gemini-4-trinity',
          presetName: 'Gemini 4 Üçlü Takım',
          lead: { providerId: 'antigravity', modelId: 'gemini-4-neon-high', effort: 'high' },
          worker: { providerId: 'antigravity', modelId: 'gemini-4-hydrogen-high', effort: 'high' },
          verifier: { providerId: 'antigravity', modelId: 'gemini-4-carbon-high', effort: 'high' },
          scribe: { providerId: 'antigravity', modelId: 'gemini-4-hydrogen-low', effort: 'low' },
        },
      },
      teamState: {
        stage: 'swarm',
        verifierStatus: 'running',
        verifierFixRound: 1,
        proofSummary: '18/18 test geçti',
        scribeStatus: 'standby',
        offLimitsViolations: 0,
        estimatedSavingsPct: 52,
      },
      workers: [
        {
          workerId: 'w-1',
          providerId: 'antigravity',
          agentName: 'Antigravity',
          model: 'gemini-4-hydrogen-high',
          title: 'API Katmanı',
          role: 'implementer',
          teamRole: 'worker',
          status: 'running',
          createdAt: 1000,
          branchName: 'orkestra/worker-1',
          mergeStatus: 'pending',
          ownedPaths: ['src/api/**'],
          report: 'Tamamlanıyor',
        },
      ],
      board: [
        {
          id: 'm-2',
          author: 'Şef',
          to: 'all',
          kind: 'brief',
          text: 'Başlıyoruz',
          createdAt: 200,
        },
        {
          id: 'm-1',
          author: 'Kullanıcı',
          kind: 'update',
          text: 'İlk not',
          createdAt: 100,
        },
      ],
    });

    expect(session).not.toBeNull();
    expect(session?.teamState?.stage).toBe('swarm');
    expect(session?.teamState?.estimatedSavingsPct).toBe(52);
    expect(session?.workers).toHaveLength(1);
    expect(session?.workers[0]?.ownedPaths).toEqual(['src/api/**']);
    expect(session?.board.map((m) => m.id)).toEqual(['m-1', 'm-2']);

    expect(mapOrchestraBoard([{ id: 'x', author: 'A', kind: 'result', text: 'Bitti', createdAt: 5 }])).toHaveLength(1);
    expect(stageLabel('verifying')).toBe('Doğrulama');
    expect(roleLabel('scribe')).toBe('Kâtip');
    expect(workerStatusLabel('awaiting-permission')).toBe('Onay bekliyor');
    expect(verifierStatusLabel('accepted')).toBe('Onaylandı');
  });
});
