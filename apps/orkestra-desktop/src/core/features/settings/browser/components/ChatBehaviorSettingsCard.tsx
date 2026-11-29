import { SettingsSection } from '@orkestra/ui/react/patterns';
import { Button, Input, Select, Switch } from '@orkestra/ui/react/primitives';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useAgentMetadata } from '@core/features/agents/api/browser/use-agent-metadata';
import {
  clampContextHandoffThreshold,
  DEFAULT_CONTEXT_HANDOFF_THRESHOLD,
} from '@core/features/conversations/api/context-handoff-policy';
import {
  DEFAULT_PERMISSION_MODE_OPTIONS,
  permissionModeLabel,
} from '@core/features/conversations/api/default-permission-mode';
import { useAppSettingsKey } from '@core/features/settings/api/browser/use-app-settings-key';
import { SettingRow } from '@core/features/settings/browser/components/SettingRow';
import { useTaskSettings } from '@core/features/tasks/api/browser/hooks/useTaskSettings';
import type {
  ChatModelFallbackEntry,
  ChatSettings,
  ChatToolCallVisibility,
  ChatWorkingTurnSubmitMode,
  DefaultPermissionMode,
} from '@core/primitives/app-settings/api';
import { ResetToDefaultButton } from './ResetToDefaultButton';

const DEFAULT_CHAT: ChatSettings = {
  workingTurnSubmitMode: 'steer-cancel',
  showContextCompactionBanner: true,
  contextHandoffSuggestion: true,
  contextHandoffThreshold: DEFAULT_CONTEXT_HANDOFF_THRESHOLD,
  autoCollapseCompletedTurns: true,
  toolCallVisibility: 'showAll',
  autoOpenDocuments: true,
  autoFallbackOnRateLimit: false,
  fallbackModels: [],
};

const TOOL_CALL_VISIBILITY_OPTIONS: ReadonlyArray<{
  id: ChatToolCallVisibility;
  label: string;
  description: string;
}> = [
  {
    id: 'showAll',
    label: 'Hepsini göster (Varsayılan)',
    description: 'Çalışırken tüm adımlar görünür; tur bitince tek satırda özetlenir.',
  },
  {
    id: 'hideSuccessful',
    label: 'Başarılı araçları gizle',
    description: 'Araçlar çalışırken görünür; bitince yalnızca hatalı olanlar kalır.',
  },
  {
    id: 'hideAll',
    label: 'Tüm araçları gizle',
    description: 'Araç satırlarını gizler; yalnızca metin, onaylar ve hatalar görünür.',
  },
  {
    id: 'zen',
    label: 'Zen (Yalnızca son özet)',
    description: 'Çalışırken bile ara yazıları ve araçları gizler; yalnızca son özet yanıt kalır.',
  },
];

const TOOL_CALL_VISIBILITY_LABELS: Record<ChatToolCallVisibility, string> = {
  showAll: 'Hepsini göster (Varsayılan)',
  hideSuccessful: 'Başarılı araçları gizle',
  hideAll: 'Tüm araçları gizle',
  zen: 'Zen (Yalnızca son özet)',
};

const CONTEXT_HANDOFF_THRESHOLD_OPTIONS = [60, 65, 70, 75, 80, 85, 90, 95] as const;

export function ChatBehaviorSettingsCard() {
  const { value, update, isLoading, isSaving } = useAppSettingsKey('chat');
  const taskSettings = useTaskSettings();
  const { data: agents } = useAgentMetadata();
  const current = value ?? DEFAULT_CHAT;
  const fallbackModels = current.fallbackModels ?? [];
  const [newFallbackProvider, setNewFallbackProvider] = useState('claude');
  const [newFallbackModel, setNewFallbackModel] = useState('');

  const addFallbackEntry = () => {
    const providerId = newFallbackProvider.trim();
    if (!providerId || fallbackModels.length >= 10) return;
    const modelId = newFallbackModel.trim() || null;
    const agentName = agents?.find((a) => a.id === providerId)?.name ?? providerId;
    const entry: ChatModelFallbackEntry = {
      providerId,
      modelId,
      label: modelId ? `${agentName} · ${modelId}` : agentName,
    };
    update({ fallbackModels: [...fallbackModels, entry] });
    setNewFallbackModel('');
  };

  const moveFallback = (index: number, delta: -1 | 1) => {
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= fallbackModels.length) return;
    const copy = [...fallbackModels];
    const [item] = copy.splice(index, 1);
    if (!item) return;
    copy.splice(nextIndex, 0, item);
    update({ fallbackModels: copy });
  };

  const removeFallback = (index: number) => {
    update({ fallbackModels: fallbackModels.filter((_, idx) => idx !== index) });
  };

  return (
    <SettingsSection title="Sohbet Davranışı">
      <SettingRow
        managedPath="tasks.defaultPermissionMode"
        title="Varsayılan izin modu"
        description="Yeni sohbet ve görevlerde kullanılacak varsayılan izin davranışını belirleyin; her sohbette yeniden seçmeniz gerekmez."
        control={
          <>
            <ResetToDefaultButton
              visible={
                taskSettings.isFieldOverridden('defaultPermissionMode') ||
                taskSettings.isFieldOverridden('autoApproveByDefault')
              }
              defaultLabel="Manuel"
              onReset={taskSettings.resetDefaultPermissionMode}
              disabled={taskSettings.loading || taskSettings.saving}
            />
            <Select.Root
              value={taskSettings.defaultPermissionMode}
              onValueChange={(next) => {
                if (next) taskSettings.updateDefaultPermissionMode(next as DefaultPermissionMode);
              }}
              disabled={taskSettings.loading || taskSettings.saving}
            >
              <Select.Trigger className="w-[230px] shrink-0">
                <Select.Value>
                  {permissionModeLabel(taskSettings.defaultPermissionMode)}
                </Select.Value>
              </Select.Trigger>
              <Select.Content align="end" className="min-w-[290px]">
                {DEFAULT_PERMISSION_MODE_OPTIONS.map((option) => (
                  <Select.Item key={option.id} value={option.id}>
                    <div className="flex flex-col py-0.5 text-left">
                      <span className="font-medium text-foreground">{option.label}</span>
                      <span className="text-[11px] leading-tight text-foreground-muted">
                        {option.description}
                      </span>
                    </div>
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          </>
        }
      />

      <SettingRow
        managedPath="chat.workingTurnSubmitMode"
        title="Ajan çalışırken yeni mesaj gönderme"
        description="Ajan çalışırken Enter'a bastığınızda ne olacağını belirler; tüm yapay zekalar için geçerlidir. Canlı yönlendirme, bunu destekleyen ajanlarda (Claude, GLM, Codex, Antigravity) işi kesmeden tura ekler; desteklemeyen ajanlarda ise mesajı sıraya almadan mevcut turu kesip anında gönderir. Sıraya al seçeneği mesajı tur bitince gönderir."
        control={
          <Select.Root
            value={current.workingTurnSubmitMode}
            onValueChange={(next) =>
              update({ workingTurnSubmitMode: next as ChatWorkingTurnSubmitMode })
            }
            disabled={isLoading || isSaving}
          >
            <Select.Trigger className="w-[240px] shrink-0">
              <Select.Value>
                {current.workingTurnSubmitMode === 'steer-cancel'
                  ? 'Canlı Yönlendir (Varsayılan)'
                  : 'Sıraya Al'}
              </Select.Value>
            </Select.Trigger>
            <Select.Content align="end">
              <Select.Item value="steer-cancel">Canlı Yönlendir (Varsayılan)</Select.Item>
              <Select.Item value="queue">Sıraya Al</Select.Item>
            </Select.Content>
          </Select.Root>
        }
      />

      <SettingRow
        title="Tamamlanan turlarda ara adımları katla"
        description="Ajan turu bitirip son özetini yazdığında önceki ara açıklamaları, düşünme bloklarını ve araç çağrılarını tek bir açılır satırda toplar. Tıklayarak her zaman geri açabilirsiniz."
        control={
          <Switch
            aria-label="Tamamlanan turlarda ara adımları katla"
            checked={current.autoCollapseCompletedTurns ?? true}
            disabled={isLoading || isSaving}
            onCheckedChange={(checked) => update({ autoCollapseCompletedTurns: checked })}
          />
        }
      />

      <SettingRow
        title="Teslim edilen belgeleri yanda aç"
        description="Ajan bir turu, oluşturduğu bir belgenin (Markdown, metin, HTML, CSV, Word…) bağlantısıyla bitirdiğinde belge sohbetin sağındaki bölmede okunur önizlemeyle açılır. Kapalıyken sohbetteki belge kartına tıklayarak açabilirsiniz."
        control={
          <Switch
            aria-label="Teslim edilen belgeleri yanda aç"
            checked={current.autoOpenDocuments ?? true}
            disabled={isLoading || isSaving}
            onCheckedChange={(checked) => update({ autoOpenDocuments: checked })}
          />
        }
      />

      <SettingRow
        title="Araç ve ara adım görünürlüğü"
        description="Çalışma sırasında araç çağrılarının ve ara mesajların nasıl gösterileceğini belirler. Zen modu yalnızca mesajınızı, onay/hataları ve tur bitince son özeti gösterir."
        control={
          <Select.Root
            value={current.toolCallVisibility ?? 'showAll'}
            onValueChange={(next) =>
              update({ toolCallVisibility: next as ChatToolCallVisibility })
            }
            disabled={isLoading || isSaving}
          >
            <Select.Trigger className="w-[240px] shrink-0">
              <Select.Value>
                {TOOL_CALL_VISIBILITY_LABELS[current.toolCallVisibility ?? 'showAll']}
              </Select.Value>
            </Select.Trigger>
            <Select.Content align="end" className="min-w-[290px]">
              {TOOL_CALL_VISIBILITY_OPTIONS.map((option) => (
                <Select.Item key={option.id} value={option.id}>
                  <div className="flex flex-col py-0.5 text-left">
                    <span className="font-medium text-foreground">{option.label}</span>
                    <span className="text-[11px] leading-tight text-foreground-muted">
                      {option.description}
                    </span>
                  </div>
                </Select.Item>
              ))}
            </Select.Content>
          </Select.Root>
        }
      />

      <SettingRow
        title="Bağlam sıkıştırma uyarısı"
        description="Bağlam %75 dolduğunda /compact öneri şeridi göster. Taşıma önerisi açıksa, eşiği geçen bağlamda yalnızca taşıma önerisi görünür."
        control={
          <Switch
            aria-label="Bağlam sıkıştırma uyarısı"
            checked={current.showContextCompactionBanner}
            disabled={isLoading || isSaving}
            onCheckedChange={(checked) => update({ showContextCompactionBanner: checked })}
          />
        }
      />

      <SettingRow
        title="Bağlam dolunca yeni sohbete taşımayı öner"
        description="Bağlam eşiği geçince mesaj kutusunun üstünde işi aynı projede yeni bir sohbete taşımayı öneren sakin bir şerit gösterir; %95'te bir kez daha hatırlatır. Kapalıyken de sohbet sekmesinin menüsünden ve komut paletinden taşıyabilirsiniz."
        control={
          <Switch
            aria-label="Bağlam dolunca yeni sohbete taşımayı öner"
            checked={current.contextHandoffSuggestion}
            disabled={isLoading || isSaving}
            onCheckedChange={(checked) => update({ contextHandoffSuggestion: checked })}
          />
        }
      />

      <SettingRow
        title="Taşıma önerisinin eşiği"
        description="Öneri, bağlam penceresi bu orana dolunca görünür."
        control={
          <Select.Root
            value={String(clampContextHandoffThreshold(current.contextHandoffThreshold))}
            onValueChange={(next) => {
              const parsed = Number.parseInt(String(next), 10);
              if (Number.isFinite(parsed)) update({ contextHandoffThreshold: parsed });
            }}
            disabled={isLoading || isSaving || !current.contextHandoffSuggestion}
          >
            <Select.Trigger className="w-[110px] shrink-0">
              <Select.Value>
                %{clampContextHandoffThreshold(current.contextHandoffThreshold)}
              </Select.Value>
            </Select.Trigger>
            <Select.Content align="end">
              {CONTEXT_HANDOFF_THRESHOLD_OPTIONS.map((option) => (
                <Select.Item key={option} value={String(option)}>
                  %{option}
                  {option === DEFAULT_CONTEXT_HANDOFF_THRESHOLD ? ' (varsayılan)' : ''}
                </Select.Item>
              ))}
            </Select.Content>
          </Select.Root>
        }
      />

      <SettingRow
        title="Kota veya yoğunlukta yedek modele otomatik geç"
        description="Hız sınırı, kota dolumu veya sunucu yoğunluğu hatasında aşağıdaki sıradaki yedek modele geçip son isteği kendiliğinden yineler."
        control={
          <Switch
            aria-label="Kota veya yoğunlukta yedek modele otomatik geç"
            checked={current.autoFallbackOnRateLimit ?? false}
            disabled={isLoading || isSaving}
            onCheckedChange={(checked) => update({ autoFallbackOnRateLimit: checked })}
          />
        }
      />

      <div className="space-y-2 border-t border-border/60 pt-3">
        <div>
          <div className="text-sm font-medium text-foreground">Yedek model zinciri</div>
          <div className="text-xs text-foreground-muted">
            Üstten alta sırayla denenir. Aynı sağlayıcıda model değişikliği anında yapılır; farklı sağlayıcıda sohbet devriyle devam edilir.
          </div>
        </div>
        {fallbackModels.length > 0 && (
          <div className="space-y-1.5">
            {fallbackModels.map((entry, idx) => (
              <div
                key={`${entry.providerId}-${entry.modelId ?? 'default'}-${idx}`}
                className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-foreground/[0.03] px-2.5 py-1.5 text-xs"
              >
                <span className="truncate font-medium text-foreground">
                  {idx + 1}. {entry.label || `${entry.providerId}${entry.modelId ? ` · ${entry.modelId}` : ''}`}
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    icon
                    disabled={idx === 0 || isSaving}
                    onClick={() => moveFallback(idx, -1)}
                    aria-label="Yukarı taşı"
                  >
                    <ArrowUp className="size-3" />
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    icon
                    disabled={idx === fallbackModels.length - 1 || isSaving}
                    onClick={() => moveFallback(idx, 1)}
                    aria-label="Aşağı taşı"
                  >
                    <ArrowDown className="size-3" />
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    icon
                    disabled={isSaving}
                    onClick={() => removeFallback(idx)}
                    aria-label="Yedek modeli kaldır"
                  >
                    <Trash2 className="size-3" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Select.Root
            value={newFallbackProvider}
            onValueChange={(next) => {
              if (next) setNewFallbackProvider(String(next));
            }}
            disabled={isLoading || isSaving}
          >
            <Select.Trigger className="w-[160px] shrink-0">
              <Select.Value>
                {agents?.find((a) => a.id === newFallbackProvider)?.name ?? newFallbackProvider}
              </Select.Value>
            </Select.Trigger>
            <Select.Content align="start">
              {(agents ?? []).map((agent) => (
                <Select.Item key={agent.id} value={agent.id}>
                  {agent.name}
                </Select.Item>
              ))}
            </Select.Content>
          </Select.Root>
          <Input
            value={newFallbackModel}
            onChange={(event) => setNewFallbackModel(event.target.value)}
            placeholder="Model kimliği (isteğe bağlı, ör. claude-sonnet-5-5)"
            className="h-8 min-w-[200px] flex-1 text-xs"
            disabled={isLoading || isSaving}
          />
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={isLoading || isSaving || fallbackModels.length >= 10}
            onClick={addFallbackEntry}
          >
            <Plus className="size-3.5" />
            Ekle
          </Button>
        </div>
      </div>
    </SettingsSection>
  );
}
