import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  inferSkillGroup,
  isValidSkillName,
  SKILL_GROUP_META,
  skillActivityEventSchema,
  type SkillActivityEvent,
  type SkillActivityStatus,
  type SkillActivityTrigger,
  type SkillDispatchStat,
  type SkillGroup,
  type SkillGroupLoad,
  type SkillTelemetrySnapshot,
} from '@orkestra/core/primitives/skills/api';
import type { LeasedLiveModelProvider } from '@orkestra/wire/rpc';
import { cell, expose, peek, publishStructural, type Cell } from '@orkestra/wire/state';
import { z } from 'zod';
import { skillsContract } from '../api/contract';

const MAX_TELEMETRY_EVENTS = 200;
const TOP_DISPATCHES_LIMIT = 20;
const DEFAULT_PERSIST_DEBOUNCE_MS = 250;

const SKILL_GROUP_ORDER = Object.keys(SKILL_GROUP_META) as SkillGroup[];

const persistedTelemetrySchema = z.object({
  version: z.number().int().positive().optional(),
  events: z.array(skillActivityEventSchema),
  skillVersions: z.record(z.string(), z.string()).optional(),
});

const GOOGLE_RAW_SKILL_MD_RE =
  /raw\.githubusercontent\.com\/google\/skills\/(?:refs\/heads\/)?main\/((?:[^\s"'?#]+\/)?([a-z0-9][a-z0-9-]*)\/SKILL\.md)(?:\b|[?#]|$)/i;

const GENERIC_SKILL_MD_RE =
  /(?:^|\/)(skills\/(?:[^/\s"'?#]+\/)*?([a-z0-9][a-z0-9-]*)\/SKILL\.md)(?:\b|[?#]|$)/i;

const AGENT_SKILLS_DIR_RE = /(?:^|\/)\.agentskills\/([a-z0-9][a-z0-9-]*)(?:\/|$|\s|["'?#])/i;

const HOME_DEVELOPERS_MCP_RE = /(?:^|[^a-z0-9])home[-_]?developers(?:$|[^a-z0-9])/i;
const HEALTH_DEVELOPERS_MCP_RE = /(?:^|[^a-z0-9])health[-_]?developers(?:$|[^a-z0-9])/i;
const DEVELOPER_KNOWLEDGE_MCP_RE =
  /(?:^|[^a-z0-9])(answer_query|search_documents|get_documents|developer[-_]knowledge)(?:$|[^a-z0-9])/i;

export interface SkillTelemetryServiceOptions {
  /** Base userData directory; persisted under `<userDataDir>/skills/telemetry.json`. */
  userDataDir?: string;
  /** Debounce delay in milliseconds before flushing to disk. */
  debounceMs?: number;
  /** Maximum number of recent events retained (default 200). */
  maxEvents?: number;
  /** Clock override for deterministic tests. */
  now?: () => Date;
}

export interface RecordSkillEventInput {
  skillId: string;
  skillName?: string;
  category?: string;
  group?: SkillGroup;
  repoPath?: string;
  provider?: string;
  conversationId?: string;
  status?: SkillActivityStatus;
  trigger?: SkillActivityTrigger;
  detail?: string;
  durationMs?: number;
  version?: string;
}

export interface DetectSkillFromToolCallInput {
  toolName: string;
  detail?: string;
  provider?: string;
  conversationId?: string;
  status?: SkillActivityStatus;
  durationMs?: number;
}

type DetectedSkillMatch = {
  skillId: string;
  skillName: string;
  group: SkillGroup;
  trigger: SkillActivityTrigger;
  category?: string;
};

export class SkillTelemetryService {
  private readonly filePath: string | undefined;
  private readonly debounceMs: number;
  private readonly maxEvents: number;
  private readonly now: () => Date;
  private readonly snapshotCell: Cell<SkillTelemetrySnapshot>;
  private readonly liveProvider: LeasedLiveModelProvider<typeof skillsContract.telemetry>;
  private readonly skillVersions = new Map<string, string>();
  private events: SkillActivityEvent[] = [];
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: SkillTelemetryServiceOptions = {}) {
    this.filePath = options.userDataDir
      ? join(options.userDataDir, 'skills', 'telemetry.json')
      : undefined;
    this.debounceMs = options.debounceMs ?? DEFAULT_PERSIST_DEBOUNCE_MS;
    this.maxEvents = options.maxEvents ?? MAX_TELEMETRY_EVENTS;
    this.now = options.now ?? (() => new Date());

    this.loadFromDisk();

    const initialUpdatedAt =
      this.events.length > 0 ? this.latestEventTimestamp() : this.now().toISOString();
    this.snapshotCell = cell(this.computeSnapshot(initialUpdatedAt));
    this.liveProvider = expose(skillsContract.telemetry, { snapshot: this.snapshotCell });
  }

  asLiveModelProvider(): LeasedLiveModelProvider<typeof skillsContract.telemetry> {
    return this.liveProvider;
  }

  getSnapshot(): SkillTelemetrySnapshot {
    return peek(this.snapshotCell);
  }

  recordEvent(input: RecordSkillEventInput): SkillActivityEvent {
    const timestamp = this.now().toISOString();
    const skillId = input.skillId.trim();
    const skillName = input.skillName?.trim() || skillId;
    const group = input.group ?? inferSkillGroup(skillId, input.category, input.repoPath);
    const status: SkillActivityStatus = input.status ?? 'ok';
    const trigger: SkillActivityTrigger = input.trigger ?? 'dispatch';

    if (input.version?.trim()) {
      this.skillVersions.set(skillId, input.version.trim());
    }

    const event: SkillActivityEvent = {
      id: randomUUID(),
      timestamp,
      skillId,
      skillName,
      group,
      status,
      trigger,
      ...(input.category ? { category: input.category } : {}),
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    };

    this.events = [event, ...this.events].slice(0, this.maxEvents);
    this.publish(timestamp);
    this.schedulePersist();
    return event;
  }

  detectSkillFromToolCall(input: DetectSkillFromToolCallInput): SkillActivityEvent | null {
    const matched = matchSkillFromToolCall(input.toolName, input.detail);
    if (!matched) return null;

    return this.recordEvent({
      skillId: matched.skillId,
      skillName: matched.skillName,
      category: matched.category,
      group: matched.group,
      provider: input.provider,
      conversationId: input.conversationId,
      status: input.status ?? 'ok',
      trigger: matched.trigger,
      detail: input.detail ?? input.toolName,
      durationMs: input.durationMs,
    });
  }

  clearHistory(): SkillTelemetrySnapshot {
    this.events = [];
    this.skillVersions.clear();
    const snapshot = this.publish(this.now().toISOString());
    this.schedulePersist();
    return snapshot;
  }

  async flush(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    if (!this.filePath) {
      await this.writeChain;
      return;
    }

    const targetPath = this.filePath;
    const payload = JSON.stringify(
      {
        version: 1,
        events: [...this.events],
        skillVersions: Object.fromEntries(this.skillVersions),
      },
      null,
      2
    );

    this.writeChain = this.writeChain.then(async () => {
      const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await mkdir(dirname(targetPath), { recursive: true });
        await writeFile(tmpPath, payload, 'utf8');
        await rename(tmpPath, targetPath);
      } catch {
        await unlink(tmpPath).catch(() => {});
      }
    });

    await this.writeChain;
  }

  async dispose(): Promise<void> {
    await this.flush();
    await this.liveProvider.dispose();
  }

  private publish(lastUpdatedAt: string): SkillTelemetrySnapshot {
    const next = this.computeSnapshot(lastUpdatedAt);
    publishStructural(this.snapshotCell, next);
    return next;
  }

  private schedulePersist(): void {
    if (!this.filePath) return;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
    }
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.flush();
    }, this.debounceMs);
    this.persistTimer.unref?.();
  }

  private loadFromDisk(): void {
    if (!this.filePath) return;

    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch {
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return;
    }

    const parsed = persistedTelemetrySchema.safeParse(parsedJson);
    if (parsed.success) {
      this.events = sortEventsNewestFirst(parsed.data.events).slice(0, this.maxEvents);
      if (parsed.data.skillVersions) {
        for (const [skillId, version] of Object.entries(parsed.data.skillVersions)) {
          if (version) this.skillVersions.set(skillId, version);
        }
      }
      return;
    }

    if (Array.isArray(parsedJson)) {
      const validEvents: SkillActivityEvent[] = [];
      for (const item of parsedJson) {
        const eventResult = skillActivityEventSchema.safeParse(item);
        if (eventResult.success) validEvents.push(eventResult.data);
      }
      this.events = sortEventsNewestFirst(validEvents).slice(0, this.maxEvents);
    }
  }

  private latestEventTimestamp(): string {
    let latest = this.events[0]?.timestamp ?? '';
    for (const event of this.events) {
      if (event.timestamp > latest) latest = event.timestamp;
    }
    return latest;
  }

  private computeSnapshot(lastUpdatedAt: string): SkillTelemetrySnapshot {
    const groupCalls = new Map<SkillGroup, number>();
    const groupActive = new Map<SkillGroup, number>();
    const dispatchMap = new Map<string, SkillDispatchStat>();

    for (const group of SKILL_GROUP_ORDER) {
      groupCalls.set(group, 0);
      groupActive.set(group, 0);
    }

    let activeCount = 0;

    for (const event of this.events) {
      const group: SkillGroup = event.group in SKILL_GROUP_META ? event.group : 'other';
      groupCalls.set(group, (groupCalls.get(group) ?? 0) + 1);
      if (event.status === 'active') {
        activeCount += 1;
        groupActive.set(group, (groupActive.get(group) ?? 0) + 1);
      }

      const existing = dispatchMap.get(event.skillId);
      const version = this.skillVersions.get(event.skillId);
      if (!existing) {
        dispatchMap.set(event.skillId, {
          skillId: event.skillId,
          skillName: event.skillName,
          group,
          calls: 1,
          lastUsedAt: event.timestamp,
          ...(version ? { version } : {}),
        });
      } else {
        existing.calls += 1;
        if (event.timestamp > existing.lastUsedAt) {
          existing.lastUsedAt = event.timestamp;
          existing.skillName = event.skillName;
          existing.group = group;
        }
        if (version && !existing.version) {
          existing.version = version;
        }
      }
    }

    const groupLoads: SkillGroupLoad[] = SKILL_GROUP_ORDER.map((group) => ({
      group,
      label: SKILL_GROUP_META[group].label,
      calls: groupCalls.get(group) ?? 0,
      activeCount: groupActive.get(group) ?? 0,
    }));

    const dispatches = Array.from(dispatchMap.values())
      .sort((a, b) => {
        if (b.calls !== a.calls) return b.calls - a.calls;
        if (b.lastUsedAt !== a.lastUsedAt) return b.lastUsedAt.localeCompare(a.lastUsedAt);
        return a.skillId.localeCompare(b.skillId);
      })
      .slice(0, TOP_DISPATCHES_LIMIT);

    return {
      events: [...this.events],
      groupLoads,
      dispatches,
      totalCalls: this.events.length,
      activeCount,
      lastUpdatedAt,
    };
  }
}

function sortEventsNewestFirst(events: readonly SkillActivityEvent[]): SkillActivityEvent[] {
  return [...events].sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

function matchSkillFromToolCall(toolName: string, detail?: string): DetectedSkillMatch | null {
  const normalizedDetail = (detail ?? '').replace(/\\/g, '/');
  const normalizedTool = toolName.replace(/\\/g, '/');

  for (const candidate of [normalizedDetail, normalizedTool]) {
    if (!candidate) continue;

    const rawGoogleMatch = candidate.match(GOOGLE_RAW_SKILL_MD_RE);
    if (rawGoogleMatch) {
      const repoPath = rawGoogleMatch[1];
      const slug = rawGoogleMatch[2]?.toLowerCase();
      if (slug && isValidSkillName(slug)) {
        return {
          skillId: slug,
          skillName: slug,
          group: inferSkillGroup(slug, undefined, repoPath),
          trigger: 'read_skill',
        };
      }
    }

    const skillMdMatch = candidate.match(GENERIC_SKILL_MD_RE);
    if (skillMdMatch) {
      const repoPath = skillMdMatch[1];
      const slug = skillMdMatch[2]?.toLowerCase();
      if (slug && isValidSkillName(slug)) {
        return {
          skillId: slug,
          skillName: slug,
          group: inferSkillGroup(slug, undefined, repoPath),
          trigger: 'read_skill',
        };
      }
    }

    const agentSkillsMatch = candidate.match(AGENT_SKILLS_DIR_RE);
    if (agentSkillsMatch) {
      const slug = agentSkillsMatch[1]?.toLowerCase();
      if (slug && isValidSkillName(slug)) {
        return {
          skillId: slug,
          skillName: slug,
          group: inferSkillGroup(slug),
          trigger: 'read_skill',
        };
      }
    }
  }

  const combined = `${toolName} ${detail ?? ''}`;

  if (HOME_DEVELOPERS_MCP_RE.test(combined)) {
    return {
      skillId: 'google-home-developers',
      skillName: 'Google Home Developers',
      category: 'Google MCP',
      group: 'find',
      trigger: 'mcp_tool',
    };
  }

  if (HEALTH_DEVELOPERS_MCP_RE.test(combined)) {
    return {
      skillId: 'google-health-developers',
      skillName: 'Google Health Developers',
      category: 'Google MCP',
      group: 'find',
      trigger: 'mcp_tool',
    };
  }

  if (DEVELOPER_KNOWLEDGE_MCP_RE.test(combined)) {
    return {
      skillId: 'retrieving-developer-knowledge',
      skillName: 'Retrieving Developer Knowledge',
      category: 'Developer Knowledge MCP',
      group: 'find',
      trigger: 'mcp_tool',
    };
  }

  return null;
}
