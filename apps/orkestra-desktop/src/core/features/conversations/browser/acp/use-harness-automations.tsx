import { Button, toast } from '@orkestra/ui/react/primitives';
import { AlertTriangle, CheckCircle2, RefreshCw, ShieldAlert, Stethoscope, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  evaluateGuardRules,
  formatPostEditFeedbackPrompt,
  type PostEditCheckFailure,
} from '@core/features/lifecycle-hooks/api/active-hooks';
import { getLifecycleHooksClient } from '@core/features/lifecycle-hooks/api/browser/client';
import type { LifecycleHooksConfig } from '@core/features/lifecycle-hooks/api/hook-config';
import { getLogHealthClient } from '@core/features/log-health/api/browser/client';
import {
  DOCTOR_CATEGORY_LABELS,
  type HarnessDoctorReport,
} from '@core/features/log-health/api/harness-doctor';
import {
  fallbackEntryKey,
  isRateLimitOrOverloadError,
  pickNextFallbackModel,
  type ModelFallbackEntry,
} from '@core/features/usage-limits/api/fallback-policy';
import type { AcpChatStore } from './acp-chat-store';
import { transcriptTurns } from './subagent-activity';

function extractPermissionCommandAndPaths(request: {
  title?: string | null;
  kind?: string | null;
  toolKind?: string | null;
  toolName?: string | null;
  command?: string | null;
  paths?: readonly string[] | null;
  inputSummary?: string | null;
  rawInput?: unknown;
}): { toolName?: string; title?: string; command?: string; paths: string[] } {
  const paths: string[] = [];
  if (Array.isArray(request.paths)) {
    for (const p of request.paths) {
      if (typeof p === 'string' && p.trim() && !paths.includes(p.trim())) {
        paths.push(p.trim());
      }
    }
  }
  let command: string | undefined =
    typeof request.command === 'string' && request.command.trim() ? request.command : undefined;
  let toolName: string | undefined =
    request.toolName ?? request.toolKind ?? request.kind ?? undefined;
  const raw = request.rawInput;
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (!command) {
      if (typeof obj.command === 'string') command = obj.command;
      else if (typeof obj.CommandLine === 'string') command = obj.CommandLine;
      else if (typeof obj.cmd === 'string') command = obj.cmd;
    }
    for (const key of ['path', 'Path', 'filePath', 'file_path', 'TargetFile', 'target']) {
      if (typeof obj[key] === 'string' && obj[key].trim() && !paths.includes(obj[key].trim())) {
        paths.push(obj[key].trim());
      }
    }
    if (!toolName && typeof obj.toolName === 'string') toolName = obj.toolName;
  }
  const combinedTitle = [request.title, request.inputSummary].filter(Boolean).join(' ') || undefined;
  return {
    toolName,
    title: combinedTitle,
    command,
    paths,
  };
}

function findRejectOptionId(
  options: readonly { optionId: string; kind?: string; name?: string }[]
): string | null {
  const byKind = options.find(
    (opt) => opt.kind === 'reject_once' || opt.kind === 'reject_always' || opt.kind === 'reject'
  );
  if (byKind) return byKind.optionId;
  const byName = options.find((opt) => /reject|deny|reddet|iptal|hayır/i.test(opt.name ?? ''));
  return byName?.optionId ?? null;
}

const FILE_EDIT_TOOL_KINDS = new Set([
  'create-file-tool-call',
  'modify-file-tool-call',
  'delete-file-tool-call',
  'execute-tool-call',
]);

function lastTurnHadFileEdits(store: AcpChatStore): boolean {
  const turns = store.visibleTurns();
  const last = turns[turns.length - 1];
  if (!last) return false;
  return last.items.some((item) => {
    if (item.kind === 'message' || item.kind === 'thought') return false;
    if (FILE_EDIT_TOOL_KINDS.has(item.kind)) return true;
    const rawKind = 'toolKind' in item ? String((item as { toolKind?: unknown }).toolKind ?? '') : '';
    const title = 'title' in item ? String((item as { title?: unknown }).title ?? '') : '';
    return /edit|write|create|patch|delete|move|bash|command|execute|terminal/i.test(
      `${item.kind} ${rawKind} ${title}`
    );
  });
}

function extractLastTurnErrorAndUserPrompt(store: AcpChatStore): {
  turnKey: string | null;
  errorText: string | null;
  lastUserText: string | null;
} {
  const turns = transcriptTurns(store.chatState.transcript.state);
  const last = turns[turns.length - 1];
  let errorText: string | null = store.loadError?.message ?? null;

  if (!errorText && last?.outcome && last.outcome.kind === 'error') {
    const outcome = last.outcome as { message?: unknown; reason?: unknown };
    errorText =
      (typeof outcome.message === 'string' && outcome.message) ||
      (typeof outcome.reason === 'string' && outcome.reason) ||
      'Ajan turu hata ile sonlandı.';
  }

  let lastUserText: string | null = null;
  if (last) {
    for (let i = last.items.length - 1; i >= 0; i -= 1) {
      const item = last.items[i];
      if (item && item.kind === 'message' && item.role === 'user' && typeof item.text === 'string') {
        lastUserText = item.text;
        break;
      }
    }
  }
  const turnKey = errorText
    ? `${store.conversationId}:${turns.length}:${errorText.slice(0, 48)}`
    : null;
  return { turnKey, errorText, lastUserText };
}

export interface UseHarnessAutomationsOptions {
  store: AcpChatStore;
  providerId: string | null;
  workspacePath: string | null;
  autoFallbackOnRateLimit: boolean;
  fallbackModels: readonly ModelFallbackEntry[];
  onSwitchSameProviderModel: (modelId: string) => Promise<boolean>;
  onSwitchProvider: (
    targetProviderId: string,
    modelId?: string | null,
    autoSendPromptText?: string | null
  ) => void;
  onSendPrompt: (text: string) => void;
}

const FALLBACK_CHAIN_STORAGE_PREFIX = 'sovra:fallback-attempted:';
const FALLBACK_CHAIN_TTL_MS = 10 * 60_000;

function readCarriedFallbackAttempts(taskId: string): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.sessionStorage.getItem(`${FALLBACK_CHAIN_STORAGE_PREFIX}${taskId}`);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as { keys?: unknown; ts?: unknown };
    if (typeof parsed.ts !== 'number' || Date.now() - parsed.ts > FALLBACK_CHAIN_TTL_MS) {
      window.sessionStorage.removeItem(`${FALLBACK_CHAIN_STORAGE_PREFIX}${taskId}`);
      return new Set();
    }
    return new Set(Array.isArray(parsed.keys) ? parsed.keys.filter((k): k is string => typeof k === 'string') : []);
  } catch {
    return new Set();
  }
}

function writeCarriedFallbackAttempts(taskId: string, keys: ReadonlySet<string>): void {
  if (typeof window === 'undefined') return;
  try {
    if (keys.size === 0) {
      window.sessionStorage.removeItem(`${FALLBACK_CHAIN_STORAGE_PREFIX}${taskId}`);
      return;
    }
    window.sessionStorage.setItem(
      `${FALLBACK_CHAIN_STORAGE_PREFIX}${taskId}`,
      JSON.stringify({ keys: Array.from(keys), ts: Date.now() })
    );
  } catch {
    // sessionStorage kullanılamıyorsa sessizce geç.
  }
}

/**
 * Tek yerde aktif kancaları (işlem öncesi güvenlik freni + düzenleme sonrası kontrol),
 * kota/yoğunlukta otomatik yedek model geçişini ve `/doctor` taramasını yönetir.
 */
export function useHarnessAutomations({
  store,
  providerId,
  workspacePath,
  autoFallbackOnRateLimit,
  fallbackModels,
  onSwitchSameProviderModel,
  onSwitchProvider,
  onSendPrompt,
}: UseHarnessAutomationsOptions) {
  const [hooksConfig, setHooksConfig] = useState<LifecycleHooksConfig | null>(null);
  const [postEditFailures, setPostEditFailures] = useState<PostEditCheckFailure[]>([]);
  const [doctorReport, setDoctorReport] = useState<HarnessDoctorReport | null>(null);
  const [doctorLoading, setDoctorLoading] = useState(false);
  const [manualFallbackOffer, setManualFallbackOffer] = useState<{
    entry: ModelFallbackEntry;
    promptText: string | null;
  } | null>(null);

  const evaluatedPermissionsRef = useRef(new Set<string>());
  const prevWorkingRef = useRef(store.affordances.isWorking);
  const autoCheckRetriesRef = useRef(0);
  const pendingAutoRetrySendRef = useRef(false);
  const handledFallbackTurnsRef = useRef(new Set<string>());
  const attemptedFallbacksRef = useRef<Set<string>>(readCarriedFallbackAttempts(store.taskId));

  // Kanca yapılandırmasını sohbet açılışında ve Ayarlar → Kancalar güncellendiğinde canlı yükle.
  useEffect(() => {
    let cancelled = false;
    const loadConfig = () => {
      void getLifecycleHooksClient()
        .then((client) => client.getState())
        .then((state) => {
          if (!cancelled && state.status === 'ok') {
            setHooksConfig(state.config);
          }
        })
        .catch(() => {
          // Kancalar kapalı veya erişilemiyor.
        });
    };
    loadConfig();
    const onHooksUpdated = (event: Event) => {
      const detail = (event as CustomEvent<LifecycleHooksConfig>).detail;
      if (detail && !cancelled) setHooksConfig(detail);
      else loadConfig();
    };
    const onFocus = () => loadConfig();
    window.addEventListener('sovra:lifecycle-hooks-updated', onHooksUpdated);
    window.addEventListener('focus', onFocus);
    return () => {
      cancelled = true;
      window.removeEventListener('sovra:lifecycle-hooks-updated', onHooksUpdated);
      window.removeEventListener('focus', onFocus);
    };
  }, [store.conversationId]);

  useEffect(() => {
    setPostEditFailures([]);
    setManualFallbackOffer(null);
    setDoctorReport(null);
    autoCheckRetriesRef.current = 0;
    pendingAutoRetrySendRef.current = false;
    attemptedFallbacksRef.current = readCarriedFallbackAttempts(store.taskId);
  }, [store.conversationId, store.taskId]);

  // 1) İşlem öncesi güvenlik freni (PreToolUse): izin kuyruğuna gelen çağrıları anında denetle.
  const pendingPermission = store.permissionQueue[0];
  useEffect(() => {
    if (!pendingPermission || !hooksConfig || hooksConfig.paused) return;
    const guardRules = hooksConfig.guardRules ?? [];
    if (guardRules.length === 0) return;
    if (evaluatedPermissionsRef.current.has(pendingPermission.requestId)) return;
    evaluatedPermissionsRef.current.add(pendingPermission.requestId);

    const extracted = extractPermissionCommandAndPaths(pendingPermission);
    const decision = evaluateGuardRules(
      guardRules,
      {
        projectId: store.projectId,
        ...extracted,
      },
      { paused: hooksConfig.paused }
    );
    if (!decision.matched) return;

    if (decision.action === 'deny') {
      const rejectId = findRejectOptionId(pendingPermission.options);
      if (rejectId) {
        store.resolvePermission(rejectId);
        toast.error(`Güvenlik freni engelledi: ${decision.ruleName}`, {
          description: decision.reason,
        });
      } else {
        toast.warning(`Güvenlik uyarısı (${decision.ruleName}): ${decision.reason}`);
      }
    } else {
      toast.warning(`Güvenlik uyarısı (${decision.ruleName})`, {
        description: decision.reason,
      });
    }
  }, [pendingPermission, hooksConfig, store]);

  // 2) Düzenleme sonrası otomatik doğrulama kontrolleri (tur tamamlanınca)
  const isWorking = store.affordances.isWorking;
  useEffect(() => {
    const wasWorking = prevWorkingRef.current;
    prevWorkingRef.current = isWorking;

    // Yeni kullanıcı turu başladığında otomatik deneme sayacını sıfırla (kendi tetiklediğimiz retry hariç).
    if (!wasWorking && isWorking) {
      if (pendingAutoRetrySendRef.current) {
        pendingAutoRetrySendRef.current = false;
      } else {
        autoCheckRetriesRef.current = 0;
      }
      return;
    }

    if (!wasWorking || isWorking) return;
    if (!hooksConfig || hooksConfig.paused) return;
    const enabledChecks = (hooksConfig.postEditChecks ?? []).filter(
      (check) =>
        check.enabled &&
        (check.projectIds.length === 0 || check.projectIds.includes(store.projectId))
    );
    if (enabledChecks.length === 0 || !workspacePath) return;
    if (!lastTurnHadFileEdits(store)) return;

    void getLifecycleHooksClient()
      .then((client) =>
        client.runPostEditChecks({
          projectId: store.projectId,
          workspacePath,
          conversationId: store.conversationId,
        })
      )
      .then((result) => {
        if (result.ranCount === 0) return;
        if (result.passed) {
          setPostEditFailures([]);
          autoCheckRetriesRef.current = 0;
          toast.success(`${result.ranCount} otomatik doğrulama kontrolü geçti`);
          return;
        }
        setPostEditFailures(result.failures);
        const autoFeedbackFailures = result.failures.filter((f) => f.autoFeedbackToAgent);
        const maxRetries = autoFeedbackFailures.reduce(
          (max, item) => Math.max(max, item.maxAutoRetries),
          0
        );
        if (autoFeedbackFailures.length > 0 && autoCheckRetriesRef.current < maxRetries) {
          autoCheckRetriesRef.current += 1;
          pendingAutoRetrySendRef.current = true;
          toast.warning('Otomatik kontrolde hata bulundu — ajana düzeltme için iletiliyor');
          onSendPrompt(formatPostEditFeedbackPrompt(autoFeedbackFailures));
        } else {
          toast.warning(`${result.failures.length} otomatik kontrol başarısız oldu`);
        }
      })
      .catch(() => {
        // Kontrol çalıştırma hatası sohbeti engellemesin.
      });
  }, [isWorking, hooksConfig, store, workspacePath, onSendPrompt]);

  // 3) Kota / hız sınırı / yoğunluk hatasında yedek modele geçiş
  const turnCount = store.visibleTurns().length;
  const loadErrorMessage = store.loadError?.message ?? null;
  useEffect(() => {
    if (isWorking || fallbackModels.length === 0) return;
    const { turnKey, errorText, lastUserText } = extractLastTurnErrorAndUserPrompt(store);
    if (!turnKey || !errorText || !isRateLimitOrOverloadError(errorText)) {
      // Temiz geçen turda taşınan fallback geçmişini temizle.
      if (!errorText && turnCount > 0 && attemptedFallbacksRef.current.size > 0) {
        attemptedFallbacksRef.current.clear();
        writeCarriedFallbackAttempts(store.taskId, attemptedFallbacksRef.current);
      }
      return;
    }
    if (handledFallbackTurnsRef.current.has(turnKey)) return;
    handledFallbackTurnsRef.current.add(turnKey);

    // Hata veren mevcut modeli de denenenlere ekle ki zincir çöken modele asla geri dönmesin.
    if (providerId) {
      attemptedFallbacksRef.current.add(
        fallbackEntryKey({ providerId, modelId: store.model ?? null })
      );
      if (!store.model) {
        attemptedFallbacksRef.current.add(fallbackEntryKey({ providerId, modelId: null }));
      }
    }

    const nextEntry = pickNextFallbackModel(
      fallbackModels,
      providerId,
      store.model,
      attemptedFallbacksRef.current
    );
    if (!nextEntry) return;

    if (!autoFallbackOnRateLimit) {
      setManualFallbackOffer({ entry: nextEntry, promptText: lastUserText });
      return;
    }

    attemptedFallbacksRef.current.add(fallbackEntryKey(nextEntry));
    writeCarriedFallbackAttempts(store.taskId, attemptedFallbacksRef.current);
    const displayLabel =
      nextEntry.label || `${nextEntry.providerId}${nextEntry.modelId ? ` · ${nextEntry.modelId}` : ''}`;

    if (nextEntry.providerId === providerId && nextEntry.modelId) {
      void onSwitchSameProviderModel(nextEntry.modelId).then((switched) => {
        if (switched) {
          toast.success(`Limit nedeniyle yedek modele geçildi: ${displayLabel}`);
          if (lastUserText) onSendPrompt(lastUserText);
        }
      });
    } else {
      toast.success(`Limit nedeniyle yedek sağlayıcıya geçiliyor: ${displayLabel}`);
      onSwitchProvider(nextEntry.providerId, nextEntry.modelId, lastUserText);
    }
  }, [
    isWorking,
    turnCount,
    loadErrorMessage,
    fallbackModels,
    providerId,
    autoFallbackOnRateLimit,
    store,
    onSwitchSameProviderModel,
    onSwitchProvider,
    onSendPrompt,
  ]);

  const applyManualFallback = useCallback(() => {
    if (!manualFallbackOffer) return;
    const { entry, promptText } = manualFallbackOffer;
    setManualFallbackOffer(null);
    if (providerId) {
      attemptedFallbacksRef.current.add(
        fallbackEntryKey({ providerId, modelId: store.model ?? null })
      );
    }
    attemptedFallbacksRef.current.add(fallbackEntryKey(entry));
    writeCarriedFallbackAttempts(store.taskId, attemptedFallbacksRef.current);
    if (entry.providerId === providerId && entry.modelId) {
      void onSwitchSameProviderModel(entry.modelId).then((switched) => {
        if (switched && promptText) onSendPrompt(promptText);
      });
    } else {
      onSwitchProvider(entry.providerId, entry.modelId, promptText);
    }
  }, [
    manualFallbackOffer,
    providerId,
    store,
    onSwitchSameProviderModel,
    onSwitchProvider,
    onSendPrompt,
  ]);

  const runDoctor = useCallback(async () => {
    setDoctorLoading(true);
    try {
      const client = await getLogHealthClient();
      const report = await client.runDoctor();
      setDoctorReport(report);
    } catch (error) {
      toast.error('Sağlık taraması çalıştırılamadı', {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setDoctorLoading(false);
    }
  }, []);

  const sendPostEditFailuresToAgent = useCallback(() => {
    if (postEditFailures.length === 0) return;
    const prompt = formatPostEditFeedbackPrompt(postEditFailures);
    setPostEditFailures([]);
    onSendPrompt(prompt);
  }, [postEditFailures, onSendPrompt]);

  return {
    postEditFailures,
    dismissPostEditFailures: () => setPostEditFailures([]),
    sendPostEditFailuresToAgent,
    manualFallbackOffer,
    applyManualFallback,
    dismissManualFallback: () => setManualFallbackOffer(null),
    doctorReport,
    doctorLoading,
    runDoctor,
    dismissDoctor: () => setDoctorReport(null),
  };
}

/** Sohbet içinde otomatik kontrol hatası, yedek model önerisi ve /doctor raporunu gösterir. */
export function HarnessAutomationsBanners({
  postEditFailures,
  onSendPostEditFailures,
  onDismissPostEditFailures,
  manualFallbackOffer,
  onApplyManualFallback,
  onDismissManualFallback,
  doctorReport,
  doctorLoading,
  onRerunDoctor,
  onDismissDoctor,
}: {
  postEditFailures: readonly PostEditCheckFailure[];
  onSendPostEditFailures: () => void;
  onDismissPostEditFailures: () => void;
  manualFallbackOffer: { entry: ModelFallbackEntry; promptText: string | null } | null;
  onApplyManualFallback: () => void;
  onDismissManualFallback: () => void;
  doctorReport: HarnessDoctorReport | null;
  doctorLoading: boolean;
  onRerunDoctor: () => void;
  onDismissDoctor: () => void;
}) {
  return (
    <>
      {postEditFailures.length > 0 && (
        <div className="mx-3 mb-1.5 flex items-center justify-between gap-2 rounded-md border border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5 text-xs">
          <div className="flex min-w-0 items-center gap-2 text-foreground">
            <ShieldAlert className="size-3.5 shrink-0 text-rose-400" aria-hidden="true" />
            <span className="truncate">
              {postEditFailures.length} düzenleme sonrası kontrol başarısız (
              {postEditFailures.map((f) => f.checkName).join(', ')})
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button type="button" size="xs" variant="secondary" onClick={onSendPostEditFailures}>
              Ajana Düzelttir
            </Button>
            <button
              type="button"
              onClick={onDismissPostEditFailures}
              aria-label="Uyarıyı kapat"
              className="cursor-pointer rounded p-0.5 text-foreground-muted hover:bg-foreground/10 hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          </div>
        </div>
      )}

      {manualFallbackOffer && (
        <div className="mx-3 mb-1.5 flex items-center justify-between gap-2 rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-xs">
          <div className="flex min-w-0 items-center gap-2 text-foreground">
            <AlertTriangle className="size-3.5 shrink-0 text-amber-400" aria-hidden="true" />
            <span className="truncate">
              Kota/yoğunluk hatası algılandı — yedek modele geçebilirsiniz:{' '}
              {manualFallbackOffer.entry.label ||
                `${manualFallbackOffer.entry.providerId}${manualFallbackOffer.entry.modelId ? ` · ${manualFallbackOffer.entry.modelId}` : ''}`}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button type="button" size="xs" variant="primary" onClick={onApplyManualFallback}>
              Yedek Modele Geç
            </Button>
            <button
              type="button"
              onClick={onDismissManualFallback}
              aria-label="Öneriyi kapat"
              className="cursor-pointer rounded p-0.5 text-foreground-muted hover:bg-foreground/10 hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          </div>
        </div>
      )}

      {(doctorReport || doctorLoading) && (
        <div className="mx-3 mb-1.5 flex flex-col gap-2 rounded-md border border-sky-500/30 bg-sky-500/[0.08] p-2.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-semibold text-foreground">
              <Stethoscope className="size-3.5 text-sky-400" aria-hidden="true" />
              <span>Ajan ve MCP sağlık taraması (/doctor)</span>
            </div>
            <div className="flex items-center gap-1">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={doctorLoading}
                onClick={onRerunDoctor}
              >
                <RefreshCw className={`size-3 ${doctorLoading ? 'animate-spin' : ''}`} />
                Tara
              </Button>
              <button
                type="button"
                onClick={onDismissDoctor}
                aria-label="Doktor raporunu kapat"
                className="cursor-pointer rounded p-0.5 text-foreground-muted hover:bg-foreground/10 hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </div>
          </div>
          {doctorLoading && !doctorReport ? (
            <div className="text-[11px] text-foreground-muted">
              Ajanlar, MCP sunucuları ve kurallar taranıyor…
            </div>
          ) : doctorReport ? (
            <div className="max-h-44 space-y-1 overflow-y-auto">
              <div className="text-[11px] text-foreground-muted">
                {doctorReport.summary.ok} sağlıklı · {doctorReport.summary.warn} uyarı ·{' '}
                {doctorReport.summary.error} hata · MCP ~
                {Math.round(doctorReport.estimatedMcpTokens / 1000)}K token
              </div>
              {doctorReport.checks.map((check) => (
                <div
                  key={check.id}
                  className="flex items-start justify-between gap-2 rounded bg-background/50 px-2 py-1 text-[11px]"
                >
                  <div className="min-w-0 flex-1">
                    <span className="font-medium text-foreground">{check.title}</span>{' '}
                    <span className="text-[10px] text-foreground-muted">
                      ({DOCTOR_CATEGORY_LABELS[check.category]})
                    </span>
                    <div className="text-foreground-muted">{check.summary}</div>
                    {check.detail && (
                      <div className="mt-0.5 break-all font-mono text-[10px] text-foreground-muted/90">
                        {check.detail}
                      </div>
                    )}
                    {check.suggestion && (
                      <div className="text-[10.5px] text-amber-300/90">{check.suggestion}</div>
                    )}
                  </div>
                  <span
                    className={`shrink-0 ${
                      check.status === 'ok'
                        ? 'text-emerald-400'
                        : check.status === 'warn'
                          ? 'text-amber-400'
                          : 'text-rose-400'
                    }`}
                  >
                    {check.status === 'ok' ? (
                      <CheckCircle2 className="size-3.5" />
                    ) : (
                      <AlertTriangle className="size-3.5" />
                    )}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      )}
    </>
  );
}
