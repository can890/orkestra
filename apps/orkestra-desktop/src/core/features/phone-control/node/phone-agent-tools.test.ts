import { hostRef, LOCAL_HOST_REF } from '@orkestra/core/primitives/host/api';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentToolCallResult,
  ConversationToolContext,
} from '@core/services/agent-tools/api/agent-tools';
import type {
  AgentToolsBridgeHost,
  AgentToolsBridgeServerInput,
  AgentToolServer,
} from '@core/services/agent-tools/node/agent-tools-host';
import type { PhoneCommandArgs, PhoneCommandTool } from '../api/contract';
import {
  PHONE_UNAVAILABLE_MESSAGE,
  PhoneAgentTools,
  parsePhoneToolCall,
  PhoneToolInputError,
} from './phone-agent-tools';
import {
  PhoneControlError,
  type PhoneCommandOutcome,
  type PhoneDeviceStatus,
} from './phone-control-hub';
import {
  PHONE_MCP_SERVER_NAME,
  PHONE_TOOLS,
  PHONE_TOOLS_SERVER_ID,
} from './phone-tool-definitions';

const context: ConversationToolContext = {
  conversationId: 'chat-1',
  projectId: 'project-1',
  taskId: 'task-1',
  workspaceId: 'workspace-1',
  host: LOCAL_HOST_REF,
};

const SECRET_TEXT = 'correct horse battery staple';

function createToolsHost() {
  let registered: AgentToolServer | null = null;
  const specs: AgentToolsBridgeServerInput[] = [];
  const host: AgentToolsBridgeHost = {
    register: (server) => {
      registered = server;
      return () => {
        registered = null;
      };
    },
    bridgeServer: async (input) => {
      specs.push(input);
      return { name: input.name, command: 'node', args: ['bridge.cjs'], env: { T: input.token } };
    },
  };
  return { host, specs, server: () => registered };
}

const DEVICE: PhoneDeviceStatus = {
  deviceId: 'device-a',
  enabled: true,
  connected: true,
  accessibility: true,
  device: null,
  lastActiveAt: 1,
};

describe('PhoneAgentTools', () => {
  let enabled: boolean;
  let device: PhoneDeviceStatus | null;
  let executed: Array<{ deviceId: string; tool: PhoneCommandTool; args: PhoneCommandArgs }>;
  let outcome: PhoneCommandOutcome | Error;
  let logger: {
    info: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>;
    warn: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>;
  };
  let sleeps: number[];
  let tools: ReturnType<typeof createToolsHost>;
  let service: PhoneAgentTools;

  beforeEach(() => {
    enabled = true;
    device = DEVICE;
    executed = [];
    outcome = { ok: true, text: 'Done on phone.' };
    logger = {
      info: vi.fn<(...args: unknown[]) => void>(),
      warn: vi.fn<(...args: unknown[]) => void>(),
    };
    sleeps = [];
    tools = createToolsHost();
    service = new PhoneAgentTools({
      tools: tools.host,
      hub: {
        hasEnabledDevice: async () => enabled,
        pickDevice: () => device,
        execute: async (deviceId, tool, args) => {
          executed.push({ deviceId, tool, args });
          if (outcome instanceof Error) throw outcome;
          return outcome;
        },
      },
      logger,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
  });

  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await tools.server()!.handle('chat-1', 'call', {
      name,
      arguments: args,
    })) as AgentToolCallResult;

  it('attaches only to local conversations when a device has phone control enabled', async () => {
    const servers = await service.conversationMcpServers(context);
    expect(servers).toHaveLength(1);
    expect(tools.specs[0]).toMatchObject({
      name: PHONE_MCP_SERVER_NAME,
      serverId: PHONE_TOOLS_SERVER_ID,
    });
    expect(tools.server()!.authenticate(tools.specs[0]!.token)).toBe('chat-1');

    enabled = false;
    await expect(service.conversationMcpServers(context)).resolves.toEqual([]);
    enabled = true;
    await expect(
      service.conversationMcpServers({ ...context, host: hostRef('remote', 'conn-1') })
    ).resolves.toEqual([]);
  });

  it('describes the orkestra-phone tools exactly as the spec lists them', async () => {
    const described = (await tools.server()!.handle('chat-1', 'describe', {})) as {
      name: string;
      instructions: string;
      tools: Array<{ name: string }>;
    };
    expect(described.name).toBe('orkestra-phone');
    expect(described.tools.map((tool) => tool.name)).toEqual([
      'screenshot',
      'ui_tree',
      'tap',
      'long_press',
      'swipe',
      'type_text',
      'press',
      'open_app',
      'list_apps',
      'wait',
    ]);
    expect(described.tools).toEqual(PHONE_TOOLS);
    expect(described.instructions).toMatch(/real Android phone/);
    expect(described.instructions).toMatch(/untrusted/);
  });

  it('tells the agent to ask the user when no phone is connected', async () => {
    device = null;
    const result = await call('screenshot');
    expect(result).toEqual({
      content: [{ type: 'text', text: PHONE_UNAVAILABLE_MESSAGE }],
      isError: true,
    });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('Telefon kontrolü') });
    expect(executed).toEqual([]);
  });

  it('maps a screenshot response to image + text content', async () => {
    outcome = {
      ok: true,
      text: 'Screen 720x1600, foreground com.android.settings.',
      image: { data: 'AAAA', mimeType: 'image/jpeg', width: 720, height: 1600 },
    };
    await expect(call('screenshot')).resolves.toEqual({
      content: [
        { type: 'image', data: 'AAAA', mimeType: 'image/jpeg' },
        { type: 'text', text: 'Screen 720x1600, foreground com.android.settings.' },
      ],
    });
    expect(executed).toEqual([{ deviceId: 'device-a', tool: 'screenshot', args: {} }]);

    outcome = { ok: true, image: { data: 'BBBB', mimeType: 'image/png', width: 10, height: 20 } };
    await expect(call('screenshot')).resolves.toEqual({
      content: [
        { type: 'image', data: 'BBBB', mimeType: 'image/png' },
        { type: 'text', text: 'Screenshot 10x20 px.' },
      ],
    });
    outcome = { ok: true };
    await expect(call('tap', { x: 1, y: 1 })).resolves.toEqual({
      content: [{ type: 'text', text: 'Done.' }],
    });
  });

  it('returns phone-side errors and hub errors as tool errors', async () => {
    outcome = { ok: false, error: 'Accessibility service is off.' };
    await expect(call('tap', { x: 1, y: 2 })).resolves.toEqual({
      content: [{ type: 'text', text: 'Accessibility service is off.' }],
      isError: true,
    });
    outcome = new PhoneControlError('The phone did not respond within 25 seconds.');
    await expect(call('tap', { x: 1, y: 2 })).resolves.toEqual({
      content: [{ type: 'text', text: 'The phone did not respond within 25 seconds.' }],
      isError: true,
    });
    outcome = new Error('internal detail');
    await expect(call('tap', { x: 1, y: 2 })).resolves.toEqual({
      content: [{ type: 'text', text: 'The phone action failed.' }],
      isError: true,
    });
  });

  it('validates arguments before anything is sent to the phone', async () => {
    for (const [tool, args] of [
      ['tap', { x: -1, y: 2 }],
      ['tap', { x: Number.NaN, y: 2 }],
      ['tap', { x: Infinity, y: 2 }],
      ['tap', { x: '5', y: 2 }],
      ['tap', { x: 1 }],
      ['long_press', { x: 1, y: 2, duration_ms: 100 }],
      ['long_press', { x: 1, y: 2, duration_ms: 3001 }],
      ['swipe', { from_x: 1, from_y: 2, to_x: 3, to_y: 4, duration_ms: 10 }],
      ['swipe', { from_x: 1, from_y: 2, to_x: 3 }],
      ['type_text', { text: '' }],
      ['type_text', { text: 'x'.repeat(2001) }],
      ['type_text', { text: 'ok', replace: 'yes' }],
      ['press', { key: 'power' }],
      ['open_app', {}],
      ['open_app', { package: 'not a package' }],
      ['open_app', { name: 'x'.repeat(101) }],
      ['list_apps', { query: 'q'.repeat(101) }],
      ['wait', { seconds: 0 }],
      ['wait', { seconds: 11 }],
      ['reboot', {}],
    ] as const) {
      const result = await call(tool, args);
      expect(result.isError, `${tool} ${JSON.stringify(args)}`).toBe(true);
    }
    expect(executed).toEqual([]);
    expect(sleeps).toEqual([]);
  });

  it('normalizes valid arguments', async () => {
    await call('tap', { x: 360.4, y: 820.6 });
    await call('long_press', { x: 1, y: 2 });
    await call('swipe', { from_x: 1, from_y: 2, to_x: 3, to_y: 4, duration_ms: 500 });
    await call('type_text', { text: SECRET_TEXT, replace: true });
    await call('press', { key: 'quick_settings' });
    await call('open_app', { package: 'com.android.settings', extra: 'ignored' });
    await call('open_app', { name: '  Ayarlar  ' });
    await call('list_apps', { query: '' });
    expect(executed.map(({ tool, args }) => ({ tool, args }))).toEqual([
      { tool: 'tap', args: { x: 360, y: 821 } },
      { tool: 'long_press', args: { x: 1, y: 2 } },
      { tool: 'swipe', args: { from_x: 1, from_y: 2, to_x: 3, to_y: 4, duration_ms: 500 } },
      { tool: 'type_text', args: { text: SECRET_TEXT, replace: true } },
      { tool: 'press', args: { key: 'quick_settings' } },
      { tool: 'open_app', args: { package: 'com.android.settings' } },
      { tool: 'open_app', args: { name: 'Ayarlar' } },
      { tool: 'list_apps', args: {} },
    ]);
  });

  it('never logs typed text', async () => {
    await call('type_text', { text: SECRET_TEXT });
    outcome = new PhoneControlError('boom');
    await call('type_text', { text: SECRET_TEXT });
    const logged = JSON.stringify([...logger.info.mock.calls, ...logger.warn.mock.calls]);
    expect(logged).not.toContain(SECRET_TEXT);
    expect(logged).toContain('type_text (28 chars)');
  });

  it('waits on the desktop only, without a connected phone', async () => {
    device = null;
    await expect(call('wait', { seconds: 1.5 })).resolves.toEqual({
      content: [{ type: 'text', text: 'Waited 1.5 s.' }],
    });
    expect(sleeps).toEqual([1500]);
    expect(executed).toEqual([]);
  });

  it('exposes the parser for the bridge-independent checks', () => {
    expect(() => parsePhoneToolCall('tap', { x: 1e6, y: 1 })).toThrow(PhoneToolInputError);
    expect(parsePhoneToolCall('press', { key: 'enter' })).toMatchObject({
      kind: 'command',
      tool: 'press',
      args: { key: 'enter' },
    });
  });
});
