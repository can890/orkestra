import { existsSync } from 'node:fs';
import path from 'node:path';
import { redactAll, type Logger } from '@orkestra/shared/logger';
import type { SecretStore } from '@core/primitives/secrets/api/secret-store';
import type {
  PostEditCheckFailure,
  PostEditChecksRunResult,
} from '../api/active-hooks';
import type { HookRunRecord } from '../api/hook-runs';
import { attachLifecycleHookSink } from '../api/node/hook-event-bus';
import {
  HookConfigStore,
  LIFECYCLE_HOOKS_FILE,
  type HookConfigSnapshot,
} from './hook-config-store';
import { LifecycleHookDispatcher } from './hook-dispatcher';
import type { HookProcessRunner } from './hook-process-runner';

/** Masaüstü bağlama katmanının sağladığı kısım. */
export type LifecycleHooksContextHost = Readonly<{
  /** userData dizini (mutlak). */
  dataDirectory: string;
  secrets: SecretStore;
  /** Kullanıcının kabuk oturumu env'i. */
  baseEnv(): NodeJS.ProcessEnv;
}>;

export type LifecycleHooksHost = LifecycleHooksContextHost &
  Readonly<{
    isLocalProject(projectId: string): Promise<boolean>;
    resolveShellSetup(): Promise<string | undefined>;
    runner: HookProcessRunner;
  }>;

/** Yapılandırma deposu + dağıtıcıyı birleştirir ve olay yoluna bağlar. */
export class LifecycleHooksService {
  readonly store: HookConfigStore;
  readonly dispatcher: LifecycleHookDispatcher;
  private detach: (() => void) | null = null;

  private readonly host: LifecycleHooksHost;

  constructor(host: LifecycleHooksHost, logger: Pick<Logger, 'warn' | 'info'>) {
    this.host = host;
    this.store = new HookConfigStore({
      filePath: path.join(host.dataDirectory, LIFECYCLE_HOOKS_FILE),
      secrets: host.secrets,
      logger,
    });
    this.dispatcher = new LifecycleHookDispatcher({
      getConfig: () => this.store.get().config,
      runner: host.runner,
      isLocalProject: host.isLocalProject,
      resolveShellSetup: host.resolveShellSetup,
      baseEnv: host.baseEnv,
      logger,
    });
  }

  async start(): Promise<void> {
    await this.store.load();
    this.detach = attachLifecycleHookSink((event) => this.dispatcher.emit(event));
  }

  dispose(): void {
    this.detach?.();
    this.detach = null;
  }

  async save(input: unknown) {
    const result = await this.store.save(input);
    if (result.success) {
      this.dispatcher.pruneRuns(new Set(result.snapshot.config.hooks.map((hook) => hook.id)));
    }
    return result;
  }

  state(): HookConfigSnapshot {
    return this.store.get();
  }

  runs(): HookRunRecord[] {
    return this.dispatcher.getRuns();
  }

  clearRuns(): void {
    this.dispatcher.clearRuns();
  }

  /**
   * Yerel projede düzenleme sonrası tanımlanan doğrulama komutlarını sırayla çalıştırır
   * ve başarısız olanların maskelenmiş çıktılarını döndürür.
   */
  async runPostEditChecks(input: {
    projectId: string;
    workspacePath: string;
    conversationId?: string;
  }): Promise<PostEditChecksRunResult> {
    const snap = this.store.get();
    if (snap.status !== 'ok' || snap.config.paused) {
      return { ranCount: 0, passed: true, failures: [] };
    }
    const isLocal = await this.host.isLocalProject(input.projectId).catch(() => false);
    if (!isLocal || !existsSync(input.workspacePath)) {
      return { ranCount: 0, passed: true, failures: [] };
    }
    const matching = (snap.config.postEditChecks ?? []).filter(
      (check) =>
        check.enabled &&
        (check.projectIds.length === 0 || check.projectIds.includes(input.projectId))
    );
    if (matching.length === 0) {
      return { ranCount: 0, passed: true, failures: [] };
    }

    const shellSetup = await this.host.resolveShellSetup().catch(() => undefined);
    const rawEnv = this.host.baseEnv();
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawEnv)) {
      if (typeof v === 'string') env[k] = v;
    }
    env.ORKESTRA_HOOK_EVENT = 'post-edit-check';
    env.ORKESTRA_PROJECT_ID = input.projectId;
    if (input.conversationId) env.ORKESTRA_CONVERSATION_ID = input.conversationId;

    const failures: PostEditCheckFailure[] = [];
    for (const check of matching) {
      const result = await this.host.runner({
        command: check.command,
        cwd: input.workspacePath,
        shellSetup,
        env,
        stdin: JSON.stringify({
          event: 'post-edit-check',
          projectId: input.projectId,
          workspacePath: input.workspacePath,
        }),
        timeoutMs: check.timeoutSec * 1_000,
      });
      const failed = result.timedOut || Boolean(result.spawnError) || result.exitCode !== 0;
      if (failed) {
        const combined = [
          result.spawnError ? `Başlatma hatası: ${result.spawnError}` : '',
          result.timedOut ? `Zaman aşımı (${check.timeoutSec} sn)` : '',
          result.stderr,
          result.stdout,
        ]
          .filter(Boolean)
          .join('\n');
        failures.push({
          checkId: check.id,
          checkName: check.name || check.command.slice(0, 48),
          command: check.command,
          exitCode: result.exitCode,
          output: redactAll(combined).slice(-3_000),
          autoFeedbackToAgent: check.autoFeedbackToAgent,
          maxAutoRetries: check.maxAutoRetries,
        });
      }
    }

    return {
      ranCount: matching.length,
      passed: failures.length === 0,
      failures,
    };
  }
}
