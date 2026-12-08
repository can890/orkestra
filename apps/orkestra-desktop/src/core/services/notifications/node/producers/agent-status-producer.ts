import { eq, sql } from 'drizzle-orm';
import type { AgentEvent } from '@core/primitives/agents/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { tasks } from '@core/services/app-db/node/schema';
import type { NotificationService } from '../notification-service';
import { agentNotificationInputFromEvent, notificationMapping } from './agent-status-mapping';

const BACKGROUND_WORKER_TITLE_PREFIXES = ['⚡ İşçi', '🔍 Müfettiş', '📝 Yazman', '🎼'] as const;

export function isBackgroundWorkerConversationTitle(title: string | null | undefined): boolean {
  if (!title) return false;
  const trimmed = title.trimStart();
  return BACKGROUND_WORKER_TITLE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

export function installAgentStatusNotificationProducer(
  service: NotificationService,
  deps: {
    db: AppDb;
    onAgentEvent(handler: (event: AgentEvent) => void): () => void;
    resolveProviderName(providerId: string): string;
  }
): () => void {
  return deps.onAgentEvent((event) => {
    void publishAgentNotification(service, event, deps.db, deps.resolveProviderName);
  });
}

export async function publishAgentNotification(
  service: Pick<NotificationService, 'publish'>,
  event: AgentEvent,
  db: AppDb,
  resolveProviderName: (providerId: string) => string
): Promise<string | null> {
  const mapping = notificationMapping(event);
  if (!mapping) return null;

  const conversationTitle = await getConversationTitle(db, event.conversationId);
  if (isBackgroundWorkerConversationTitle(conversationTitle)) return null;

  const providerName = event.providerId ? resolveProviderName(event.providerId) : 'Agent';
  const taskName = await getTaskName(db, event.taskId);
  return service.publish(agentNotificationInputFromEvent(event, providerName, taskName, mapping));
}

async function getConversationTitle(
  db: AppDb,
  conversationId: string | undefined
): Promise<string | null> {
  if (!conversationId || typeof db?.select !== 'function') return null;
  try {
    const rows = await db
      .select({ title: sql<string>`title` })
      .from(sql`conversations`)
      .where(sql`id = ${conversationId}`)
      .limit(1);
    return Array.isArray(rows) ? (rows[0]?.title ?? null) : null;
  } catch {
    return null;
  }
}

async function getTaskName(db: AppDb, taskId: string | undefined): Promise<string | null> {
  if (!taskId || typeof db?.select !== 'function') return null;
  try {
    const rows = await db
      .select({ name: tasks.name })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .limit(1);
    return Array.isArray(rows) ? (rows[0]?.name ?? null) : null;
  } catch {
    return null;
  }
}
