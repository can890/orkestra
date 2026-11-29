import { Button } from '@orkestra/ui/react/primitives';
import { Gauge, Minimize2, X } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useState, useSyncExternalStore } from 'react';
import { contextHandoffOwnsContextWarning } from '@core/features/conversations/api/context-handoff-policy';
import { useAppSettingsKey } from '@core/features/settings/api/browser/use-app-settings-key';
import { getHandoffStore } from '../handoff/handoff-store';
import type { AcpChatStore } from './acp-chat-store';

interface ContextCompactionBannerProps {
  store: AcpChatStore;
  onCompact: () => void;
}

export const ContextCompactionBanner = observer(function ContextCompactionBanner({
  store,
  onCompact,
}: ContextCompactionBannerProps) {
  const { value: chatSettings } = useAppSettingsKey('chat');
  const enabled = chatSettings?.showContextCompactionBanner ?? true;

  const isWorking = store.affordances.isWorking;
  const turnCount = store.visibleTurns().length;
  const usage = store.usage;
  const contextRatio = usage && usage.contextSize > 0 ? usage.contextUsed / usage.contextSize : 0;

  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  const handoffStore = getHandoffStore();
  const hasSuccessor = useSyncExternalStore(
    (listener) => handoffStore.subscribe(listener),
    () => handoffStore.findContextSuccessor(store.conversationId) !== undefined
  );
  // Bağlam doluyken "bağlam dolu" konusu bağlam devri şeridine aittir; iki şerit aynı şeyi söylemez.
  const handoffOwnsWarning = contextHandoffOwnsContextWarning({
    enabled: chatSettings?.contextHandoffSuggestion ?? true,
    thresholdPercent: chatSettings?.contextHandoffThreshold ?? Number.NaN,
    usage: usage ? { used: usage.contextUsed, size: usage.contextSize } : null,
    hasSuccessor,
  });

  if (!enabled || isWorking || handoffOwnsWarning) return null;

  const isHighContext = contextRatio >= 0.75;
  if (!isHighContext) return null;

  const bannerKey = `${store.conversationId}:ctx:${turnCount}`;
  if (dismissedKey === bannerKey) return null;

  const percentText = Math.round(contextRatio * 100);

  return (
    <div className="mx-3 mb-1.5 flex items-center justify-between gap-2 rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-xs">
      <div className="flex min-w-0 items-center gap-2 text-foreground">
        <Gauge className="h-3.5 w-3.5 shrink-0 text-amber-400" />
        <span className="truncate">
          {`Bağlam penceresi %${percentText} dolu — yanıt hızını ve maliyeti korumak için sıkıştırabilirsiniz.`}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button type="button" variant="secondary" size="xs" onClick={onCompact}>
          <Minimize2 className="h-3 w-3" />
          Bağlamı Sıkıştır (/compact)
        </Button>
        <button
          type="button"
          onClick={() => setDismissedKey(bannerKey)}
          className="text-muted-foreground hover:bg-muted rounded p-0.5 hover:text-foreground"
          aria-label="Bağlam uyarısını kapat"
        >
          <X className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
});
