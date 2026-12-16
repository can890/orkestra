import { randomUUID } from 'node:crypto';
import type { Scope } from '@orkestra/shared/concurrency';
import { encodeTopic, type Controller } from '@orkestra/wire/rpc';
import { eq } from 'drizzle-orm';
import type {
  CommandHubChatMessage,
  CommandHubChatSummary,
} from '@core/features/hey-sovra/node/command-hub';
import type { OutsideAgentsService } from '@core/features/outside-agents/node/outside-agents-service';
import type { RemoteAccessService } from '@core/features/remote-access/node/remote-access-service';
import { getProjects } from '@core/features/projects/node/operations/getProjects';
import {
  desktopNodeControllers,
  type DesktopControllerContext,
} from '@core/manifests/node/controllers';
import { desktopDomainContracts } from '@core/manifests/shared/domain-contracts';
import { conversations } from '@core/services/app-db/node/schema';
import type { DesktopRuntimes } from '@main/gateway/desktop-runtimes';
import { appScope } from '../../core/app-scope';
import { createDesktopWireOptions } from '../wiring';
import type { DatabaseBundle } from './database';
import type { InfrastructureBundle } from './infrastructure';
import type { ServicesBundle } from './services';

export type ControllersBundle = {
  readonly controllers: Record<string, Controller>;
  /** Mobil uzak erişim servisi; açılışta `installGateway` başlatır. */
  readonly remoteAccess: RemoteAccessService;
  /** Dış ajan MCP sunucusu; açılışta `installGateway` başlatır. */
  readonly outsideAgents: OutsideAgentsService;
  readonly scope: Scope;
};

export async function bootControllers(
  database: DatabaseBundle,
  infrastructure: InfrastructureBundle,
  runtimes: DesktopRuntimes,
  services: ServicesBundle
): Promise<ControllersBundle> {
  if (import.meta.env.DEV) assertDomainKeyParity();
  const options = createDesktopWireOptions(database, services, runtimes);
  const scope = appScope.child('desktop-controllers');
  try {
    const entries = await Promise.all(
      Object.entries(desktopNodeControllers).map(async ([domain, contribution]) => {
        const controllerScope = scope.child(`controller:${domain}`);
        const context: DesktopControllerContext = {
          ...options,
          hosts: infrastructure.hosts,
          runtimes: runtimes.broker,
          scope: controllerScope,
          ssh: infrastructure.ssh,
        };
        const controller = await contribution.create(context);
        if (controller.dispose) controllerScope.add(() => controller.dispose?.());
        return [domain, controller] as const;
      })
    );
    const controllers = Object.fromEntries(entries);
    const conversationsController = controllers.conversations;
    if (conversationsController) {
      const assertRpcSuccess = (result: unknown, stepName: string) => {
        if (
          result &&
          typeof result === 'object' &&
          'success' in result &&
          (result as { success?: unknown }).success === false
        ) {
          const detail =
            'error' in result ? JSON.stringify((result as { error?: unknown }).error) : stepName;
          throw new Error(`ACP oturumu başlatılamadı (${stepName}): ${detail}`);
        }
      };
      const ensureTaskWorkspaceReady = async (conversationId: string, knownTaskId?: string) => {
        let taskId = knownTaskId?.trim() || '';
        if (!taskId) {
          const [row] = await database.db
            .select({ taskId: conversations.taskId })
            .from(conversations)
            .where(eq(conversations.id, conversationId))
            .limit(1);
          taskId = row?.taskId?.trim() || '';
        }
        if (!taskId) return;
        const provisioned = await services.taskService.provisionWorkspace(taskId);
        if (!provisioned.success) {
          const errDetail =
            'message' in provisioned.error && typeof provisioned.error.message === 'string'
              ? `${provisioned.error.type}: ${provisioned.error.message}`
              : provisioned.error.type;
          throw new Error(`Çalışma alanı hazırlanamadı (${errDetail})`);
        }
      };
      services.heySovra.setDispatchedConversationStarter(async (conversationId, taskId) => {
        // Yeni oluşturulan görevlerde worktree/çalışma alanı arka planda hazırlanmadan
        // acp.attach çağrılırsa `missing-workspace` hatası oluşur; önce idempotent hazırlığı bekle.
        await ensureTaskWorkspaceReady(conversationId, taskId);
        const attachResult = await conversationsController.call('acp.attach', { conversationId });
        assertRpcSuccess(attachResult, 'attach');
        // attach askıda kayıt oluşturur; loadHistory oturumu gerçekten uyandırıp ilk isteği çalıştırır.
        const loadResult = await conversationsController.call('acp.loadHistory', {
          conversationId,
          limit: 1,
        });
        assertRpcSuccess(loadResult, 'loadHistory');
      });
      services.heySovra.setConversationSteerer(async ({ conversationId, promptText, hiddenContext }) => {
        try {
          await ensureTaskWorkspaceReady(conversationId);
          const attachResult = await conversationsController.call('acp.attach', { conversationId });
          assertRpcSuccess(attachResult, 'attach');
          await conversationsController
            .call('acp.loadHistory', { conversationId, limit: 1 })
            .catch(() => {});
          const sendResult = await conversationsController.call('acp.sendPrompt', {
            conversationId,
            promptId: randomUUID(),
            prompt: {
              text: promptText,
              ...(hiddenContext ? { hiddenContext } : {}),
            },
            placement: 'steer',
          });
          assertRpcSuccess(sendResult, 'sendPrompt');
          return { ok: true };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      });

      const readLivePendingPermissions = async (
        conversationId: string
      ): Promise<
        ReadonlyArray<{
          readonly requestId: string;
          readonly title?: string;
          readonly detail?: string;
          readonly options: ReadonlyArray<{ readonly optionId: string; readonly kind: string }>;
        }>
      > => {
        const topic = encodeTopic('acp.session.state', { conversationId });
        let data: unknown = null;
        const lease = conversationsController.acquireLive(topic);
        if (lease) {
          try {
            const source = await lease.ready();
            data = (await source.snapshot()).data;
          } finally {
            void Promise.resolve(lease.release()).catch(() => {});
          }
        } else {
          const source = conversationsController.resolveLive(topic);
          if (source) {
            data = (await source.snapshot()).data;
          }
        }
        if (!data || typeof data !== 'object') return [];
        const rawList = (data as { pendingPermissions?: unknown }).pendingPermissions;
        if (!Array.isArray(rawList)) return [];
        return rawList.flatMap((entry) => {
          if (!entry || typeof entry !== 'object') return [];
          const rec = entry as Record<string, unknown>;
          const requestId = typeof rec.requestId === 'string' ? rec.requestId.trim() : '';
          if (!requestId) return [];
          const rawOptions = Array.isArray(rec.options) ? rec.options : [];
          const options = rawOptions.flatMap((opt) => {
            if (!opt || typeof opt !== 'object') return [];
            const o = opt as Record<string, unknown>;
            if (typeof o.optionId === 'string' && typeof o.kind === 'string') {
              return [{ optionId: o.optionId, kind: o.kind }];
            }
            return [];
          });
          const toolCall =
            rec.toolCall && typeof rec.toolCall === 'object'
              ? (rec.toolCall as Record<string, unknown>)
              : null;
          const title =
            (typeof rec.title === 'string' && rec.title.trim()) ||
            (typeof toolCall?.title === 'string' && toolCall.title.trim()) ||
            undefined;
          const detail =
            (typeof rec.description === 'string' && rec.description.trim()) ||
            (typeof toolCall?.kind === 'string' && toolCall.kind.trim()) ||
            undefined;
          return [
            {
              requestId,
              ...(title ? { title } : {}),
              ...(detail ? { detail } : {}),
              options,
            },
          ];
        });
      };

      services.heySovra.setCommandHubPorts({
        listActiveChats: async () => {
          const [rawConversations, projects] = await Promise.all([
            conversationsController.call('getConversations', undefined).catch(() => []),
            getProjects(database.db).catch(() => []),
          ]);
          const projectNameById = new Map(projects.map((p) => [p.id, p.name]));
          const rows = Array.isArray(rawConversations)
            ? (rawConversations as Array<Record<string, unknown>>)
            : [];
          const summaries: CommandHubChatSummary[] = [];
          for (const row of rows) {
            const id = typeof row.id === 'string' ? row.id : '';
            const projectId = typeof row.projectId === 'string' ? row.projectId : '';
            if (!id || !projectId) continue;
            const rawStatus = typeof row.agentStatus === 'string' ? row.agentStatus : '';
            const status: CommandHubChatSummary['status'] =
              rawStatus === 'working'
                ? 'running'
                : rawStatus === 'awaiting-input'
                  ? 'awaiting-permission'
                  : rawStatus === 'completed'
                    ? 'completed'
                    : rawStatus === 'error'
                      ? 'error'
                      : 'idle';
            const updatedRaw = row.lastInteractedAt ?? row.updatedAt;
            const updatedAt =
              typeof updatedRaw === 'number'
                ? updatedRaw
                : typeof updatedRaw === 'string'
                  ? Date.parse(updatedRaw) || 0
                  : 0;
            summaries.push({
              id,
              projectId,
              projectName: projectNameById.get(projectId) ?? 'Proje',
              title: typeof row.title === 'string' && row.title.trim() ? row.title.trim() : 'Sohbet',
              provider:
                typeof row.providerId === 'string' && row.providerId.trim()
                  ? row.providerId.trim()
                  : typeof row.provider === 'string' && row.provider.trim()
                    ? row.provider.trim()
                    : 'antigravity',
              status,
              updatedAt,
            });
          }
          return summaries;
        },
        readChatMessages: async (conversationId, limit) => {
          const extractMessages = (turns: unknown): CommandHubChatMessage[] => {
            if (!Array.isArray(turns)) return [];
            const messages: CommandHubChatMessage[] = [];
            for (const turn of turns) {
              const items =
                turn && typeof turn === 'object' ? (turn as { items?: unknown }).items : null;
              if (!Array.isArray(items)) continue;
              for (const item of items) {
                if (!item || typeof item !== 'object') continue;
                const rec = item as { kind?: unknown; role?: unknown; text?: unknown };
                if (
                  rec.kind === 'message' &&
                  (rec.role === 'user' || rec.role === 'assistant') &&
                  typeof rec.text === 'string' &&
                  rec.text.trim()
                ) {
                  messages.push({ role: rec.role, text: rec.text.trim() });
                }
              }
            }
            return messages.slice(-Math.max(1, limit));
          };

          const live = (await conversationsController
            .call('acp.loadHistory', { conversationId, limit: 12 })
            .catch(() => null)) as { success?: boolean; data?: { turns?: unknown } } | null;
          if (live?.success && live.data?.turns) {
            const parsed = extractMessages(live.data.turns);
            if (parsed.length > 0) return parsed;
          }
          const cached = (await conversationsController
            .call('acp.getCachedHistory', { conversationId })
            .catch(() => null)) as { turns?: unknown } | null;
          return extractMessages(cached?.turns);
        },
        steerChat: async (conversationId, prompt, hiddenContext) => {
          try {
            await conversationsController.call('acp.attach', { conversationId }).catch(() => {});
            const result = (await conversationsController.call('acp.sendPrompt', {
              conversationId,
              promptId: randomUUID(),
              prompt: {
                text: prompt,
                ...(hiddenContext ? { hiddenContext } : {}),
              },
              placement: 'steer',
            })) as { success?: boolean; error?: { message?: string } } | null;
            if (result && result.success === false) {
              return { ok: false, error: result.error?.message ?? 'Mesaj gönderilemedi.' };
            }
            return { ok: true };
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        },
        cancelChat: async (conversationId) => {
          try {
            const result = (await conversationsController.call('acp.cancelTurn', {
              conversationId,
            })) as { success?: boolean; error?: { message?: string } } | null;
            if (result && result.success === false) {
              return { ok: false, error: result.error?.message ?? 'Tur iptal edilemedi.' };
            }
            return { ok: true };
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        },
        listPendingPermissionsForConversation: readLivePendingPermissions,
        resolveAgentPermission: async ({ conversationId, requestId, approved }) => {
          try {
            const livePermissions = await readLivePendingPermissions(conversationId);
            const matched =
              livePermissions.find((item) => item.requestId === requestId) ?? livePermissions[0];
            const preferredKinds = approved
              ? ['allow_once', 'allow_always']
              : ['reject_once', 'reject_always'];
            const chosenOption =
              matched?.options.find((opt) => preferredKinds.includes(opt.kind)) ??
              matched?.options[0];
            const optionId = chosenOption?.optionId ?? (approved ? 'allow_once' : 'reject_once');
            const targetRequestId = matched?.requestId ?? requestId;
            const result = (await conversationsController.call('acp.resolvePermission', {
              conversationId,
              requestId: targetRequestId,
              optionId,
            })) as { success?: boolean; error?: { message?: string } } | null;
            if (result && result.success === false) {
              return { ok: false, error: result.error?.message ?? 'İzin yanıtı iletilemedi.' };
            }
            return { ok: true };
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        },
        registerAgentTeam: async (input) => {
          await conversationsController.call('orchestra.register', input);
        },
      });
    }
    return {
      controllers,
      remoteAccess: options.remoteAccess,
      outsideAgents: options.outsideAgents,
      scope,
    };
  } catch (error) {
    await scope.dispose(error);
    throw error;
  }
}

function assertDomainKeyParity(): void {
  const contractDomains = Object.keys(desktopDomainContracts).sort();
  const controllerDomains = Object.keys(desktopNodeControllers).sort();
  if (
    contractDomains.length === controllerDomains.length &&
    contractDomains.every((domain, index) => domain === controllerDomains[index])
  ) {
    return;
  }

  const contractSet = new Set(contractDomains);
  const controllerSet = new Set(controllerDomains);
  const missingControllers = contractDomains.filter((domain) => !controllerSet.has(domain));
  const unknownControllers = controllerDomains.filter((domain) => !contractSet.has(domain));
  throw new Error(
    `Desktop Wire domain mismatch: missing controllers [${missingControllers.join(
      ', '
    )}], unknown controllers [${unknownControllers.join(', ')}]`
  );
}
