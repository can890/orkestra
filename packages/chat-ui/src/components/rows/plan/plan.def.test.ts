// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { ChatPlanEntry } from '@/model';
import { pickFeaturedPlanEntry, planUnitDef } from './plan.def';

describe('pickFeaturedPlanEntry', () => {
  it('aktif (in_progress) adım varsa onu seçer', () => {
    const entries: ChatPlanEntry[] = [
      { content: 'Ekran görüntüsü incele', status: 'completed', priority: 'high' },
      { content: 'Derleme ve doğrulama testlerini yap', status: 'in_progress', priority: 'high' },
      { content: 'Güncel sürümü kur', status: 'pending', priority: 'medium' },
    ];
    expect(pickFeaturedPlanEntry(entries)?.content).toBe('Derleme ve doğrulama testlerini yap');
  });

  it('aktif adım yoksa ilk bekleyen (pending) adımı seçer', () => {
    const entries: ChatPlanEntry[] = [
      { content: 'İlk adım', status: 'completed', priority: 'high' },
      { content: 'Sıradaki adım', status: 'pending', priority: 'medium' },
      { content: 'Son adım', status: 'pending', priority: 'low' },
    ];
    expect(pickFeaturedPlanEntry(entries)?.content).toBe('Sıradaki adım');
  });

  it('tüm adımlar bittiyse son tamamlanan adımı döner', () => {
    const entries: ChatPlanEntry[] = [
      { content: 'İlk adım', status: 'completed', priority: 'high' },
      { content: 'Son adım', status: 'completed', priority: 'high' },
    ];
    expect(pickFeaturedPlanEntry(entries)?.content).toBe('Son adım');
  });

  it('boş listede null döner', () => {
    expect(pickFeaturedPlanEntry([])).toBeNull();
  });
});

describe('planUnitDef compact mode', () => {
  it('yalnızca compact=true planlarda collapseIds döndürür', () => {
    expect(
      planUnitDef.collapseIds?.({
        kind: 'plan',
        id: 'p1',
        entries: [{ content: 'A', status: 'in_progress', priority: 'high' }],
        compact: false,
      })
    ).toEqual([]);

    expect(
      planUnitDef.collapseIds?.({
        kind: 'plan',
        id: 'p1',
        entries: [{ content: 'A', status: 'in_progress', priority: 'high' }],
        compact: true,
      })
    ).toEqual(['p1']);
  });
});
