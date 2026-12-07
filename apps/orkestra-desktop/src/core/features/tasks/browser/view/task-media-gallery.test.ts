import type { TranscriptTurn } from '@orkestra/chat-ui';
import { describe, expect, it } from 'vitest';
import { collectTaskMedia } from './task-media-gallery';

describe('collectTaskMedia', () => {
  it('collects media from messages, tool artifacts, and command outputs for the sidebar gallery', () => {
    const turns: TranscriptTurn[] = [
      {
        id: 't1',
        seq: 0,
        initiator: 'user',
        items: [
          {
            kind: 'execute-tool-call',
            id: 'exec1',
            seq: 0,
            toolCallId: 'c1',
            title: 'render',
            command: 'render',
            status: 'done',
            outputText: 'saved /work/out/frame.png\n',
          },
          {
            kind: 'mcp-tool-call',
            id: 'gflow-1',
            seq: 1,
            toolCallId: 'c2',
            server: 'gflow',
            tool: 'gflow_generate_image',
            title: 'gflow_generate_image',
            status: 'done',
            artifacts: [{ uri: '/work/out/hero.png', name: 'hero.png' }],
          },
          {
            kind: 'message',
            id: 'a1',
            seq: 2,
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
      '/work/out/frame.png',
    ]);
  });
});
