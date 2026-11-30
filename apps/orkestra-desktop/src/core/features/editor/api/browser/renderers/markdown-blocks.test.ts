import { describe, expect, it } from 'vitest';
import {
  formatMarkdownCommentsForAgent,
  splitMarkdownIntoBlocks,
  type MarkdownBlockComment,
} from './markdown-blocks';

describe('markdown-blocks', () => {
  it('splits headings, paragraphs, and fenced code blocks with accurate line numbers', () => {
    const doc = [
      '# Uygulama Planı',
      '',
      'Birinci paragraf satır 1.',
      'Birinci paragraf satır 2.',
      '',
      '```ts',
      'const x = 1;',
      '',
      'const y = 2;',
      '```',
      '',
      '## Adımlar',
      '- İlk adım',
      '- İkinci adım',
    ].join('\n');

    const blocks = splitMarkdownIntoBlocks(doc);
    expect(blocks).toHaveLength(5);
    expect(blocks[0]).toMatchObject({ startLine: 1, endLine: 1, excerpt: 'Uygulama Planı' });
    expect(blocks[1]).toMatchObject({ startLine: 3, endLine: 4 });
    expect(blocks[2]).toMatchObject({ startLine: 6, endLine: 10 });
    expect(blocks[3]).toMatchObject({ startLine: 12, endLine: 12, excerpt: 'Adımlar' });
    expect(blocks[4]).toMatchObject({ startLine: 13, endLine: 14 });
  });

  it('splits horizontal rules without surrounding blank lines into separate blocks', () => {
    const doc = ['İlk satır', '---', 'İkinci satır'].join('\n');
    const blocks = splitMarkdownIntoBlocks(doc);
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toMatchObject({ startLine: 1, endLine: 1 });
    expect(blocks[1]).toMatchObject({ startLine: 2, endLine: 2 });
    expect(blocks[2]).toMatchObject({ startLine: 3, endLine: 3 });
  });

  it('formats inline document comments sorted by line number for the active chat', () => {
    const comments: MarkdownBlockComment[] = [
      {
        id: 'c2',
        blockId: 'b2',
        startLine: 12,
        endLine: 14,
        excerpt: 'Test adımı',
        body: 'Entegrasyon testini de ekle.',
        createdAt: 2,
      },
      {
        id: 'c1',
        blockId: 'b1',
        startLine: 3,
        endLine: 3,
        excerpt: 'Özet',
        body: 'Bunu daha kısa yazalım.',
        createdAt: 1,
      },
    ];

    const output = formatMarkdownCommentsForAgent('/repo/docs/plan.md', comments);
    expect(output).toContain('Belge inceleme yorumları (plan.md · /repo/docs/plan.md):');
    expect(output.indexOf('Satır 3')).toBeLessThan(output.indexOf('Satır 12–14'));
    expect(output).toContain('Bunu daha kısa yazalım.');
    expect(output).toContain('Entegrasyon testini de ekle.');
  });
});
