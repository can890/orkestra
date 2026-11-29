import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Readable, Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { pluginRegistry } from '../../registry';

/**
 * Claude ACP adaptörü çalışan tura gelen (steer) mesajı upstream'de `priority: "now"` ile
 * iletiyor; bu, sürmekte olan araç çağrısını iptal edip işi baştan başlatıyordu. Orkestra
 * `patches/@agentclientprotocol__claude-agent-acp@*.patch` ile bunu `"next"` yapar: mesaj işi
 * kesmeden bir sonraki adımda tura katılır. Paket güncellenip yama düşerse bu test kırılır.
 */
describe('claude-agent-acp steer priority patch', () => {
  const require = createRequire(import.meta.url);
  const source = readFileSync(
    require.resolve('@agentclientprotocol/claude-agent-acp/dist/acp-agent.js'),
    'utf8'
  );

  it('delivers steered messages with priority "next" so the running turn is not aborted', () => {
    expect(source).toContain('const STEER_PRIORITY_NEXT = "next";');
    expect(source).toMatch(/\?\s*STEER_PRIORITY_LATER\s*:\s*STEER_PRIORITY_NEXT;/);
    expect(source).not.toMatch(/\?\s*STEER_PRIORITY_LATER\s*:\s*STEER_PRIORITY_NOW;/);
  });

  it('forwards extMethod through Claude and GLM ACP connect wrappers so steering reaches the adapter', () => {
    const createClient = () =>
      ({
        requestPermission: vi.fn(),
        sessionUpdate: vi.fn(),
      }) as never;

    const makeIo = () => ({
      stdin: new Writable({ write: (_c, _e, cb) => cb() }),
      stdout: new Readable({ read: () => {} }),
    });

    const claudeApi = pluginRegistry.get('claude')!.behavior.acp!.connect(makeIo(), createClient);
    const glmApi = pluginRegistry.get('glm')!.behavior.acp!.connect(makeIo(), createClient);

    expect(typeof claudeApi.extMethod).toBe('function');
    expect(typeof glmApi.extMethod).toBe('function');
  });
});
