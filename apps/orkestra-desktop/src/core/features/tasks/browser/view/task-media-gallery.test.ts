import type { TranscriptTurn } from '@orkestra/chat-ui';
import { describe, expect, it } from 'vitest';
import { collectTaskMedia } from './task-media-gallery';

describe('collectTaskMedia', () => {
  it('ignores shell outputs, read_file inspections, non-media MCP tools, and internal attachments', () => {
    const turns: TranscriptTurn[] = [
      {
        id: 't1',
        seq: 0,
        initiator: 'user',
        items: [
          {
            kind: 'message',
            id: 'u1',
            seq: 0,
            role: 'user',
            text: 'Buna bak',
            artifacts: [
              {
                uri: '/Users/selim/.local/state/orkestra/antigravity/attachments/1/shot.png',
                name: 'shot.png',
              },
            ],
          },
          {
            kind: 'execute-tool-call',
            id: 'exec1',
            seq: 1,
            toolCallId: 'c1',
            title: 'ls',
            command: 'ls',
            status: 'done',
            outputText: '/work/a.png\n/work/b.png\n/Users/selim/.local/state/orkestra/a.png',
          },
          {
            kind: 'read-tool-call',
            id: 'read1',
            seq: 2,
            toolCallId: 'c2',
            title: 'read',
            status: 'done',
            locations: [{ path: '/work/inspected.png' }],
          },
          {
            kind: 'unknown-tool-call',
            id: 'agy-cmd',
            seq: 3,
            toolCallId: 'c3',
            name: 'run_command',
            toolKind: 'other',
            title: 'run_command',
            status: 'done',
            artifacts: [
              { uri: '/work/from-ls.png', name: 'from-ls.png' },
              {
                uri: '/Users/selim/.gemini/antigravity-cli/brain/abc/.system_generated/logs/media/x.jpg',
                name: 'x.jpg',
              },
            ],
          },
          {
            kind: 'mcp-tool-call',
            id: 'mcp-chats',
            seq: 4,
            toolCallId: 'c4',
            server: 'orkestra-extras',
            tool: 'read_chat_messages',
            title: 'read_chat_messages',
            status: 'done',
            artifacts: [{ uri: '/work/chat-ref.png', name: 'chat-ref.png' }],
          },
          {
            kind: 'message',
            id: 'a1',
            seq: 5,
            role: 'assistant',
            text: 'Eski ekran görüntüsü `/work/plain-mention.png` ve [link.png](/work/link-only.png) incelendi.',
          },
        ],
      },
    ];

    expect(collectTaskMedia([turns])).toEqual([]);
  });

  it('collects explicitly embedded final images, linked final videos, and media-generator tool outputs', () => {
    const turns: TranscriptTurn[] = [
      {
        id: 't1',
        seq: 0,
        initiator: 'user',
        items: [
          {
            kind: 'mcp-tool-call',
            id: 'gflow-1',
            seq: 0,
            toolCallId: 'c1',
            server: 'gflow',
            tool: 'gflow_generate_image',
            title: 'gflow_generate_image',
            status: 'done',
            artifacts: [{ uri: '/work/out/hero.png', name: 'hero.png' }],
          },
          {
            kind: 'message',
            id: 'a1',
            seq: 1,
            role: 'assistant',
            text: 'Hazır:\n![Final görsel](/work/out/final.png)\n[Final video](/work/out/final.mp4)',
          },
        ],
      },
    ];

    expect(collectTaskMedia([turns]).map((item) => item.uri)).toEqual([
      '/work/out/final.mp4',
      '/work/out/final.png',
      '/work/out/hero.png',
    ]);
  });
});
