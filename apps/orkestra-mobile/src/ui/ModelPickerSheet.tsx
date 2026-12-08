import { useMemo, useState } from 'react';
import {
  loadAgentTeamPreferences,
  type OrchestraSessionView,
  type RemoteCatalogAgent,
} from '@/core/agent-team';
import type { AccountView, ProviderUsageView, SessionConfigView } from '@/core/mappers';
import { groupMobileModelOptions } from '@/core/model-groups';
import { triggerHaptic } from '@/core/native-bridge';
import { AgentTeamConfigView, type AgentTeamDraftState } from './AgentTeamSheet';
import { providerDisplayName } from './components';
import { AgentTeamIcon, GitBranchIcon, PlusIcon } from './icons';
import { Button, Chip, Option, Sheet } from './kit';
import {
  CORE_USAGE_PROVIDERS,
  ProviderAvatar,
  primaryRemainingPercent,
  quotaTone,
} from './ProviderBrand';

export type ConfigOptionKey = 'model' | 'mode' | 'effort' | 'collaborationMode';

/**
 * Birleşik Model ve Ajan Takımı seçicisi (Mac ile birebir):
 * 1) Model ve Efor sekmesi: ajan, model, efor, izin modu, çalışma modu.
 * 2) Ajan Takımı sekmesi: yerinde Ajan Takımı etkinleştirme / güncelleme veya yeni takım sekmesine geçiş.
 */
export function ModelPickerSheet(props: {
  activeProviderId: string;
  providerLabel: string;
  config: SessionConfigView | null;
  optimistic: Partial<Record<ConfigOptionKey, string>>;
  accounts: AccountView[];
  agentNames: Record<string, string>;
  providerUsage: Record<string, ProviderUsageView>;
  catalogAgents: readonly RemoteCatalogAgent[];
  orchestraSession?: OrchestraSessionView | null;
  initialTab?: 'model' | 'team';
  canSwitchProvider: boolean;
  isWorking?: boolean;
  onSelectOption: (key: ConfigOptionKey, value: string) => Promise<boolean>;
  onHandoffToProvider: (providerId: string) => void;
  onOpenNewTabWithProvider: (providerId: string) => void;
  onActivateTeam?: (draft: AgentTeamDraftState) => Promise<boolean>;
  onOpenNewTabWithTeam?: (draft: AgentTeamDraftState) => Promise<boolean>;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<'model' | 'team'>(props.initialTab ?? 'model');
  const [selectedProvider, setSelectedProvider] = useState(props.activeProviderId);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [teamBusy, setTeamBusy] = useState(false);

  const [teamDraft, setTeamDraft] = useState<AgentTeamDraftState>(() => {
    if (props.orchestraSession?.blueprint) {
      return {
        blueprint: props.orchestraSession.blueprint,
        maxParallel: props.orchestraSession.maxParallel,
        isolateWorktrees: props.orchestraSession.isolateWorktrees,
        autoApproveWorkers: props.orchestraSession.autoApproveWorkers,
      };
    }
    const prefs = loadAgentTeamPreferences(props.catalogAgents);
    return {
      blueprint: prefs.blueprint,
      maxParallel: prefs.maxParallel,
      isolateWorktrees: prefs.isolateWorktrees,
      autoApproveWorkers: prefs.autoApproveWorkers,
    };
  });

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

  const sameConductor = teamDraft.blueprint.lead.providerId === props.activeProviderId;
  const conductorName = providerDisplayName(teamDraft.blueprint.lead.providerId, props.agentNames);

  async function submitTeam(inNewTab: boolean): Promise<void> {
    if (teamBusy) return;
    setTeamBusy(true);
    try {
      const ok = inNewTab
        ? await props.onOpenNewTabWithTeam?.(teamDraft)
        : await props.onActivateTeam?.(teamDraft);
      if (ok) props.onClose();
    } finally {
      setTeamBusy(false);
    }
  }

  return (
    <Sheet
      open
      size={tab === 'team' ? 'full' : 'auto'}
      title={tab === 'team' ? 'Ajan Takımı' : 'Model ve efor'}
      subtitle={props.providerLabel}
      onClose={props.onClose}
      className="cv-pick-sheet"
      footer={
        tab === 'team' && props.canSwitchProvider ? (
          sameConductor ? (
            <Button
              variant="primary"
              size="lg"
              block
              busy={teamBusy}
              leading={<AgentTeamIcon size={18} />}
              onClick={() => void submitTeam(false)}
            >
              {props.orchestraSession ? 'Ajan Takımını Güncelle' : 'Bu Sohbette Ajan Takımını Aç'}
            </Button>
          ) : (
            <Button
              variant="primary"
              size="lg"
              block
              busy={teamBusy}
              leading={<AgentTeamIcon size={18} />}
              onClick={() => void submitTeam(true)}
            >
              {conductorName} Şefliğinde Yeni Takım Sekmesi Aç
            </Button>
          )
        ) : undefined
      }
    >
      <div className="pano-seg cv-pick-seg" role="tablist" aria-label="Yapılandırma sekmesi">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'model'}
          className={tab === 'model' ? 'is-active' : ''}
          onClick={() => setTab('model')}
        >
          Model ve Efor
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'team'}
          className={tab === 'team' ? 'is-active' : ''}
          onClick={() => setTab('team')}
        >
          <AgentTeamIcon size={15} />
          <span>Ajan Takımı</span>
        </button>
      </div>

      {tab === 'team' ? (
        <>
          {!props.canSwitchProvider ? (
            <p className="cv-pick-note">
              Ajan Takımı modunu etkinleştirmek için sohbetin bir göreve bağlı olması gerekir.
            </p>
          ) : !sameConductor ? (
            <p className="cv-pick-note">
              Seçili Şef ({conductorName}) bu sohbetin sağlayıcısından ({props.providerLabel}) farklı.
              Tek dokunuşla aynı görevde yeni bir Ajan Takımı sekmesi açabilirsin.
            </p>
          ) : null}
          <AgentTeamConfigView
            value={teamDraft}
            catalogAgents={props.catalogAgents}
            agentNames={props.agentNames}
            onChange={setTeamDraft}
          />
        </>
      ) : (
        <>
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
        </>
      )}
    </Sheet>
  );
}
