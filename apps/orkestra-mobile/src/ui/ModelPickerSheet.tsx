import { useMemo, useState } from 'react';
import type { AccountView, ProviderUsageView, SessionConfigView } from '@/core/mappers';
import { groupMobileModelOptions } from '@/core/model-groups';
import { triggerHaptic } from '@/core/native-bridge';
import { providerDisplayName } from './components';
import { GitBranchIcon, PlusIcon } from './icons';
import { Button, Chip, Option, Sheet } from './kit';
import {
  CORE_USAGE_PROVIDERS,
  ProviderAvatar,
  primaryRemainingPercent,
  quotaTone,
} from './ProviderBrand';

export type ConfigOptionKey = 'model' | 'mode' | 'effort' | 'collaborationMode';

/**
 * Oturum yapılandırması: ajan, model, efor, izin modu ve çalışma modu tek kaydırılabilir
 * alt sayfada. Başka bir ajan seçilirse devretme / yeni sekme seçenekleri gösterilir.
 */
export function ModelPickerSheet(props: {
  activeProviderId: string;
  providerLabel: string;
  config: SessionConfigView | null;
  optimistic: Partial<Record<ConfigOptionKey, string>>;
  accounts: AccountView[];
  agentNames: Record<string, string>;
  providerUsage: Record<string, ProviderUsageView>;
  canSwitchProvider: boolean;
  isWorking?: boolean;
  onSelectOption: (key: ConfigOptionKey, value: string) => Promise<boolean>;
  onHandoffToProvider: (providerId: string) => void;
  onOpenNewTabWithProvider: (providerId: string) => void;
  onClose: () => void;
}) {
  const [selectedProvider, setSelectedProvider] = useState(props.activeProviderId);
  const [savingKey, setSavingKey] = useState<string | null>(null);

  const providers = useMemo(() => {
    const ids = new Set<string>(CORE_USAGE_PROVIDERS);
    if (props.activeProviderId) ids.add(props.activeProviderId);
    for (const acc of props.accounts) {
      if (acc.auth === 'authenticated') ids.add(acc.providerId);
    }
    return [...ids];
  }, [props.activeProviderId, props.accounts]);

  const currentModelId = props.optimistic.model ?? props.config?.currentModel ?? null;
  const currentEffortId = props.optimistic.effort ?? props.config?.currentEffort ?? null;
  const currentModeId = props.optimistic.mode ?? props.config?.currentModeId ?? null;
  const currentCollabId =
    props.optimistic.collaborationMode ?? props.config?.currentCollaborationMode ?? null;

  const groupedModels = useMemo(() => {
    if (!props.config) return [];
    return groupMobileModelOptions(
      props.config.modelOptions,
      currentModelId,
      props.config.efforts,
      currentEffortId
    );
  }, [props.config, currentModelId, currentEffortId]);

  const selectedEntry = groupedModels.find((entry) => entry.isSelected) ?? null;
  const isViewingActiveProvider = selectedProvider === props.activeProviderId;
  const viewingProviderName = providerDisplayName(selectedProvider, props.agentNames);
  const viewingAccount = props.accounts.find((a) => a.providerId === selectedProvider);
  const viewingRemaining = primaryRemainingPercent(props.providerUsage[selectedProvider]);

  async function pick(key: ConfigOptionKey, value: string): Promise<void> {
    if (!value || savingKey) return;
    triggerHaptic('light');
    setSavingKey(`${key}:${value}`);
    try {
      await props.onSelectOption(key, value);
    } finally {
      setSavingKey(null);
    }
  }

  const spinner = (key: string) =>
    savingKey === key ? <span className="spinner xs" aria-hidden="true" /> : null;

  return (
    <Sheet
      open
      title="Model ve efor"
      subtitle={props.providerLabel}
      onClose={props.onClose}
      className="cv-pick-sheet"
    >
      <span className="sv-label cv-pick-label">Ajan</span>
      <div className="sv-chip-bar cv-pick-chips" role="radiogroup" aria-label="Yapay zeka ajanı">
        {providers.map((id) => {
          const rem = primaryRemainingPercent(props.providerUsage[id]);
          return (
            <Chip
              key={id}
              selected={selectedProvider === id}
              onClick={() => setSelectedProvider(id)}
              leading={<ProviderAvatar providerId={id} size="sm" names={props.agentNames} />}
              trailing={
                rem !== null ? (
                  <span className={`cv-pick-quota is-${quotaTone(rem)}`}>%{rem}</span>
                ) : null
              }
            >
              {providerDisplayName(id, props.agentNames)}
            </Chip>
          );
        })}
      </div>

      {isViewingActiveProvider ? (
        <>
          {props.isWorking && props.activeProviderId === 'antigravity' ? (
            <p className="cv-pick-note">
              Yanıt sürerken model veya izin kipi değiştirilemez; tur bitince ya da durdurup seçebilirsin.
            </p>
          ) : null}
          <span className="sv-label cv-pick-label">Model</span>
          {groupedModels.length === 0 ? (
            <p className="cv-pick-note">
              {props.providerLabel} oturumu henüz değiştirilebilir model listesi bildirmedi.
            </p>
          ) : (
            <div className="cv-pick-options" role="listbox" aria-label="Model">
              {groupedModels.map((entry) =>
                entry.kind === 'embedded-group' ? (
                  <Option
                    key={entry.key}
                    selected={entry.isSelected}
                    onSelect={() =>
                      void pick('model', (entry.activeVariant ?? entry.defaultVariant).value)
                    }
                    title={entry.baseName}
                    subtitle={entry.variants.map((v) => v.label).join(' · ')}
                    trailing={spinner(
                      `model:${(entry.activeVariant ?? entry.defaultVariant).value}`
                    )}
                  />
                ) : (
                  <Option
                    key={entry.key}
                    selected={entry.isSelected}
                    onSelect={() => void pick('model', entry.id)}
                    title={entry.name}
                    subtitle={entry.description || undefined}
                    trailing={spinner(`model:${entry.id}`)}
                  />
                )
              )}
            </div>
          )}

          {selectedEntry?.kind === 'embedded-group' && selectedEntry.variants.length > 0 ? (
            <>
              <span className="sv-label cv-pick-label">Efor</span>
              <div className="cv-pick-wrap" role="radiogroup" aria-label="Efor düzeyi">
                {selectedEntry.variants.map((variant) => (
                  <Chip
                    key={variant.value}
                    selected={currentModelId === variant.value}
                    disabled={Boolean(savingKey)}
                    onClick={() => void pick('model', variant.value)}
                    leading={spinner(`model:${variant.value}`)}
                  >
                    {variant.label}
                  </Chip>
                ))}
              </div>
            </>
          ) : null}

          {selectedEntry?.kind === 'model' && selectedEntry.efforts.length > 0 ? (
            <>
              <span className="sv-label cv-pick-label">Efor</span>
              <div className="cv-pick-wrap" role="radiogroup" aria-label="Düşünme eforu">
                {selectedEntry.efforts.map((eff) => (
                  <Chip
                    key={eff.value}
                    selected={currentEffortId === eff.value}
                    disabled={Boolean(savingKey)}
                    onClick={() => void pick('effort', eff.value)}
                    leading={spinner(`effort:${eff.value}`)}
                  >
                    {eff.label}
                  </Chip>
                ))}
              </div>
            </>
          ) : null}

          {props.config && props.config.modeOptions.length > 0 ? (
            <>
              <span className="sv-label cv-pick-label">İzin modu</span>
              <div className="cv-pick-options" role="listbox" aria-label="İzin modu">
                {props.config.modeOptions.map((opt) => (
                  <Option
                    key={opt.id}
                    selected={currentModeId === opt.id}
                    onSelect={() => void pick('mode', opt.id)}
                    title={opt.name}
                    subtitle={opt.description || undefined}
                    trailing={spinner(`mode:${opt.id}`)}
                  />
                ))}
              </div>
            </>
          ) : null}

          {props.config && props.config.collaborationModeOptions.length > 0 ? (
            <>
              <span className="sv-label cv-pick-label">Çalışma modu</span>
              <div className="cv-pick-wrap" role="radiogroup" aria-label="Çalışma modu">
                {props.config.collaborationModeOptions.map((opt) => (
                  <Chip
                    key={opt.id}
                    selected={currentCollabId === opt.id}
                    disabled={Boolean(savingKey)}
                    onClick={() => void pick('collaborationMode', opt.id)}
                    leading={spinner(`collaborationMode:${opt.id}`)}
                  >
                    {opt.name}
                  </Chip>
                ))}
              </div>
            </>
          ) : null}
        </>
      ) : (
        <div className="cv-pick-switch">
          <div className="cv-pick-switch-head">
            <ProviderAvatar providerId={selectedProvider} size="md" names={props.agentNames} />
            <div className="cv-pick-switch-meta">
              <strong>{viewingProviderName}</strong>
              <span>
                {viewingRemaining !== null
                  ? `Kalan kota: %${viewingRemaining}`
                  : viewingAccount?.auth === 'unauthenticated'
                    ? 'Bu sağlayıcının oturumu kapalı'
                    : 'Bu sohbette farklı ajana geçebilirsin'}
              </span>
            </div>
          </div>
          {props.canSwitchProvider ? (
            <div className="cv-pick-switch-actions">
              <Button
                variant="primary"
                block
                leading={<GitBranchIcon size={17} />}
                onClick={() => props.onHandoffToProvider(selectedProvider)}
              >
                {viewingProviderName} ajanına devret
              </Button>
              <Button
                variant="secondary"
                block
                leading={<PlusIcon size={17} />}
                onClick={() => props.onOpenNewTabWithProvider(selectedProvider)}
              >
                {viewingProviderName} ile yeni sekme aç
              </Button>
            </div>
          ) : (
            <p className="cv-pick-note">
              Farklı bir ajana geçmek için görevin bağlı olması gerekir.
            </p>
          )}
        </div>
      )}
    </Sheet>
  );
}
