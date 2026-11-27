import { randomBytes } from 'node:crypto';
import { sshConnectionIdOf } from '@orkestra/core/primitives/host/api';
import type { Logger } from '@orkestra/shared/logger';
import type {
  AgentToolCallResult,
  AgentToolContent,
  AgentToolsMcpServer,
  ConversationMcpServerProvider,
  ConversationToolContext,
} from '@core/services/agent-tools/api/agent-tools';
import { AGENT_TOOLS_BRIDGE_ENV } from '@core/services/agent-tools/node/agent-tools-bridge';
import type { AgentToolsBridgeHost } from '@core/services/agent-tools/node/agent-tools-host';
import {
  PHONE_PRESS_KEYS,
  PHONE_TYPE_TEXT_MAX,
  type PhoneCommandArgs,
  type PhoneCommandTool,
} from '../api/contract';
import {
  PhoneControlError,
  type PhoneCommandOutcome,
  type PhoneControlHub,
} from './phone-control-hub';
import {
  PHONE_APP_NAME_MAX,
  PHONE_LONG_PRESS_MS,
  PHONE_MCP_SERVER_NAME,
  PHONE_PACKAGE_MAX,
  PHONE_QUERY_MAX,
  PHONE_SWIPE_MS,
  PHONE_TOOLS,
  PHONE_TOOLS_INSTRUCTIONS,
  PHONE_TOOLS_SERVER_ID,
  PHONE_WAIT_SECONDS,
} from './phone-tool-definitions';

export const PHONE_UNAVAILABLE_MESSAGE =
  'No phone is available for control. Ask the user to open Sovra on their Android phone, turn on "Telefon kontrolü" (phone control) in Sovra settings, make sure the phone is paired with this computer, and keep the phone online. You cannot turn this on yourself.';

/** Koordinat üst sınırı: ekran koordinatı uzayı (≤ 720 kısa kenar) bunun çok altındadır. */
const MAX_COORDINATE = 100_000;

export type PhoneAgentToolsDeps = {
  tools: AgentToolsBridgeHost;
  hub: Pick<PhoneControlHub, 'hasEnabledDevice' | 'pickDevice' | 'execute'>;
  logger: Pick<Logger, 'info' | 'warn'>;
  /** Test için: `wait` aracının uykusu. */
  sleep?: (ms: number) => Promise<void>;
};

/** Ajan girdisi hatası; mesaj ajana olduğu gibi gösterilir. */
export class PhoneToolInputError extends Error {}

export type ParsedPhoneToolCall =
  | { kind: 'wait'; seconds: number; summary: string }
  | { kind: 'command'; tool: PhoneCommandTool; args: PhoneCommandArgs; summary: string };

/**
 * "orkestra-phone" MCP sunucusu. Sunucu bir oturuma yalnızca yerel (SSH olmayan) projelerde VE
 * en az bir eşleşmiş cihaz telefon kontrolünü açık bildirmişse (kalıcı) eklenir; her çağrıda
 * bağlı + açık bir cihaz yeniden aranır. Telefonu açan/izin veren hiçbir yol yoktur: rıza
 * telefondaki anahtar ve Android erişilebilirlik servisidir.
 */
export class PhoneAgentTools implements ConversationMcpServerProvider {
  private readonly tokens = new Map<string, string>();
  private readonly conversationsByToken = new Map<string, string>();
  private readonly unregister: () => void;

  constructor(private readonly deps: PhoneAgentToolsDeps) {
    this.unregister = deps.tools.register({
      id: PHONE_TOOLS_SERVER_ID,
      authenticate: (token) => this.conversationsByToken.get(token) ?? null,
      handle: (conversationId, method, params) => this.handle(conversationId, method, params),
    });
  }

  async conversationMcpServers(context: ConversationToolContext): Promise<AgentToolsMcpServer[]> {
    // Uzak (SSH) projelerde telefon kontrolü sunulmaz.
    if (sshConnectionIdOf(context.host)) return [];
    if (!(await this.deps.hub.hasEnabledDevice())) return [];
    const server = await this.deps.tools.bridgeServer({
      name: PHONE_MCP_SERVER_NAME,
      host: context.host,
      token: this.tokenFor(context.conversationId),
      env: AGENT_TOOLS_BRIDGE_ENV,
      serverId: PHONE_TOOLS_SERVER_ID,
    });
    return server ? [server] : [];
  }

  dispose(): void {
    this.unregister();
  }

  private tokenFor(conversationId: string): string {
    let token = this.tokens.get(conversationId);
    if (!token) {
      token = randomBytes(32).toString('hex');
      this.tokens.set(conversationId, token);
      this.conversationsByToken.set(token, conversationId);
    }
    return token;
  }

  private async handle(
    conversationId: string,
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    if (method === 'describe') {
      return {
        name: PHONE_MCP_SERVER_NAME,
        instructions: PHONE_TOOLS_INSTRUCTIONS,
        tools: PHONE_TOOLS,
      };
    }
    if (method !== 'call') throw new Error(`Unknown method: ${method}`);
    const name = typeof params.name === 'string' ? params.name : '';
    const args = isRecord(params.arguments) ? params.arguments : {};
    // Aynı cihaza giden komutlar merkezde (hub) sıraya girer; `wait` kimseyi bekletmez.
    return await this.call(conversationId, name, args);
  }

  private async call(
    conversationId: string,
    tool: string,
    args: Record<string, unknown>
  ): Promise<AgentToolCallResult> {
    const { hub, logger } = this.deps;
    let parsed: ParsedPhoneToolCall;
    try {
      parsed = parsePhoneToolCall(tool, args);
    } catch (error) {
      if (error instanceof PhoneToolInputError) return errorResult(error.message);
      throw error;
    }
    if (parsed.kind === 'wait') {
      await (this.deps.sleep ?? defaultSleep)(Math.round(parsed.seconds * 1000));
      return okText(`Waited ${parsed.seconds} s.`);
    }
    const device = hub.pickDevice();
    if (!device) {
      logger.info('Orkestra telefon aracı engellendi', {
        conversationId,
        tool: parsed.tool,
        reason: 'no-device',
      });
      return errorResult(PHONE_UNAVAILABLE_MESSAGE);
    }
    try {
      const outcome = await hub.execute(device.deviceId, parsed.tool, parsed.args);
      // Günlüğe yalnızca özet yazılır (yazılan metin asla).
      logger.info('Orkestra telefon aracı çalıştı', {
        conversationId,
        deviceId: device.deviceId,
        tool: parsed.tool,
        summary: parsed.summary,
        ok: outcome.ok,
      });
      return toToolResult(outcome);
    } catch (error) {
      logger.warn('Orkestra telefon aracı hata verdi', {
        conversationId,
        deviceId: device.deviceId,
        tool: parsed.tool,
        summary: parsed.summary,
        error: error instanceof Error ? error.message : String(error),
      });
      return errorResult(
        error instanceof PhoneControlError ? error.message : 'The phone action failed.'
      );
    }
  }
}

/** Ajan girdisini doğrular ve telefona gidecek normalize edilmiş argümanlara çevirir. */
export function parsePhoneToolCall(
  tool: string,
  args: Record<string, unknown>
): ParsedPhoneToolCall {
  switch (tool) {
    case 'screenshot':
    case 'ui_tree':
      return { kind: 'command', tool, args: {}, summary: tool };
    case 'tap': {
      const x = parseCoordinate(args.x, 'x');
      const y = parseCoordinate(args.y, 'y');
      return { kind: 'command', tool, args: { x, y }, summary: `tap (${x}, ${y})` };
    }
    case 'long_press': {
      const x = parseCoordinate(args.x, 'x');
      const y = parseCoordinate(args.y, 'y');
      const duration = parseDuration(args.duration_ms, PHONE_LONG_PRESS_MS);
      return {
        kind: 'command',
        tool,
        args: { x, y, ...(duration === undefined ? {} : { duration_ms: duration }) },
        summary: `long_press (${x}, ${y})`,
      };
    }
    case 'swipe': {
      const fromX = parseCoordinate(args.from_x, 'from_x');
      const fromY = parseCoordinate(args.from_y, 'from_y');
      const toX = parseCoordinate(args.to_x, 'to_x');
      const toY = parseCoordinate(args.to_y, 'to_y');
      const duration = parseDuration(args.duration_ms, PHONE_SWIPE_MS);
      return {
        kind: 'command',
        tool,
        args: {
          from_x: fromX,
          from_y: fromY,
          to_x: toX,
          to_y: toY,
          ...(duration === undefined ? {} : { duration_ms: duration }),
        },
        summary: `swipe (${fromX}, ${fromY}) -> (${toX}, ${toY})`,
      };
    }
    case 'type_text': {
      const text = args.text;
      if (typeof text !== 'string' || text.length === 0) {
        throw new PhoneToolInputError('text must be a non-empty string.');
      }
      if (text.length > PHONE_TYPE_TEXT_MAX) {
        throw new PhoneToolInputError(`text must be at most ${PHONE_TYPE_TEXT_MAX} characters.`);
      }
      if (args.replace !== undefined && typeof args.replace !== 'boolean') {
        throw new PhoneToolInputError('replace must be a boolean.');
      }
      const replace = args.replace === true;
      return {
        kind: 'command',
        tool,
        args: { text, replace },
        // Metnin kendisi asla özetlenmez; yalnızca uzunluk.
        summary: `type_text (${text.length} chars${replace ? ', replace' : ''})`,
      };
    }
    case 'press': {
      const key = args.key;
      if (typeof key !== 'string' || !(PHONE_PRESS_KEYS as readonly string[]).includes(key)) {
        throw new PhoneToolInputError(`key must be one of: ${PHONE_PRESS_KEYS.join(', ')}.`);
      }
      return { kind: 'command', tool, args: { key }, summary: `press ${key}` };
    }
    case 'open_app': {
      const pkg = optionalString(args.package, 'package', PHONE_PACKAGE_MAX);
      const name = optionalString(args.name, 'name', PHONE_APP_NAME_MAX);
      if (pkg === undefined && name === undefined) {
        throw new PhoneToolInputError('Pass either package or name.');
      }
      if (pkg !== undefined && !/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(pkg)) {
        throw new PhoneToolInputError(
          'package must be an Android package name like com.example.app.'
        );
      }
      return {
        kind: 'command',
        tool,
        args: {
          ...(pkg === undefined ? {} : { package: pkg }),
          ...(name === undefined ? {} : { name }),
        },
        summary: pkg !== undefined ? `open_app ${pkg}` : `open_app by name (${name!.length} chars)`,
      };
    }
    case 'list_apps': {
      const query = optionalString(args.query, 'query', PHONE_QUERY_MAX);
      return {
        kind: 'command',
        tool,
        args: query === undefined ? {} : { query },
        summary: query === undefined ? 'list_apps' : 'list_apps (filtered)',
      };
    }
    case 'wait': {
      const seconds = args.seconds;
      if (
        typeof seconds !== 'number' ||
        !Number.isFinite(seconds) ||
        seconds < PHONE_WAIT_SECONDS.min ||
        seconds > PHONE_WAIT_SECONDS.max
      ) {
        throw new PhoneToolInputError(
          `seconds must be a number between ${PHONE_WAIT_SECONDS.min} and ${PHONE_WAIT_SECONDS.max}.`
        );
      }
      return { kind: 'wait', seconds, summary: `wait ${seconds}s` };
    }
    default:
      throw new PhoneToolInputError(`Unknown tool: ${tool.slice(0, 40)}`);
  }
}

function parseCoordinate(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new PhoneToolInputError(`${name} must be a finite number >= 0 (screenshot pixels).`);
  }
  if (value > MAX_COORDINATE) {
    throw new PhoneToolInputError(
      `${name} is outside the screen; use screenshot pixel coordinates.`
    );
  }
  return Math.round(value);
}

function parseDuration(
  value: unknown,
  range: { readonly min: number; readonly max: number }
): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < range.min ||
    value > range.max
  ) {
    throw new PhoneToolInputError(
      `duration_ms must be a number between ${range.min} and ${range.max}.`
    );
  }
  return Math.round(value);
}

function optionalString(value: unknown, name: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new PhoneToolInputError(`${name} must be a string.`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > max) {
    throw new PhoneToolInputError(`${name} must be at most ${max} characters.`);
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new PhoneToolInputError(`${name} must not contain control characters.`);
  }
  return trimmed;
}

/** Telefonun yanıtını MCP içeriğine çevirir: önce görsel, sonra metin. */
export function toToolResult(outcome: PhoneCommandOutcome): AgentToolCallResult {
  if (!outcome.ok) return errorResult(outcome.error || 'The phone reported an error.');
  const content: AgentToolContent[] = [];
  if (outcome.image) {
    content.push({ type: 'image', data: outcome.image.data, mimeType: outcome.image.mimeType });
  }
  if (outcome.text) content.push({ type: 'text', text: outcome.text });
  else if (outcome.image?.width && outcome.image.height) {
    content.push({
      type: 'text',
      text: `Screenshot ${outcome.image.width}x${outcome.image.height} px.`,
    });
  }
  if (content.length === 0) content.push({ type: 'text', text: 'Done.' });
  return { content };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function okText(text: string): AgentToolCallResult {
  return { content: [{ type: 'text', text }] };
}

function errorResult(text: string): AgentToolCallResult {
  return { content: [{ type: 'text', text }], isError: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
