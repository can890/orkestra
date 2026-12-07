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

  it('ignores template placeholders, globs, and local path fragments inside http URLs while preserving unicode and tilde paths', () => {
    const turns: TranscriptTurn[] = [
      {
        id: 't2',
        seq: 0,
        initiator: 'user',
        items: [
          {
            kind: 'message',
            id: 'a1',
            seq: 0,
            role: 'assistant',
            text: [
              'Web adresi: https://cdn.example.com/images/banner.png',
              'Şablonlar: `/seed-garments/${spec.slug}.png`, `/tmp/frame_%04d.png`, `/tmp/scene_*.mp4`',
              'Protokolsüz: //cdn.example.com/logo.png',
              'Türkçe yol: /Users/selim/Masaüstü/görsel.png',
              'Ev dizini: ~/Desktop/kapak.png',
              'Göreli backtick: `public/hero.png`',
              'Aynı dosya tekrarı: `file:///tmp/a%20b.png` ve `/private/tmp/a b.png`',
            ].join('\n'),
          },
          {
            kind: 'unknown-tool-call',
            id: 'tool1',
            seq: 1,
            toolCallId: 'tc1',
            name: 'run_command',
            toolKind: 'other',
            title: 'run_command',
            status: 'done',
            artifacts: [
              { uri: '/seed-garments/${s.slug}.png', name: '${s.slug}.png' },
              { uri: '/Users/selim/out/h_scene_*.mp4', name: 'h_scene_*.mp4' },
            ],
          },
        ],
      },
    ];

    const items = collectTaskMedia([turns]);
    expect(items.map((item) => item.uri)).toEqual([
      '~/Desktop/kapak.png',
      '/Users/selim/Masaüstü/görsel.png',
      '/tmp/a%20b.png',
      'public/hero.png',
    ]);
  });
});
