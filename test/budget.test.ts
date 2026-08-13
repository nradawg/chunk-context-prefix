import { describe, expect, it } from 'vitest';

import {
  buildContextChunks,
  chunkMarkdown,
  ContextPrefixError,
  scanMarkdownHeadings,
  splitBodyUnits,
  type TokenCounter,
} from '../src/index.js';

/** One token per character. Coarse, but it makes every assertion exact. */
const chars: TokenCounter = (text) => text.length;

const TWO_PARAGRAPHS = '# ABC\n\np1p1p1\n\np2p2p2\n';

describe('the breadcrumb is charged before the body is packed', () => {
  it('keeps the assembled chunk inside the budget', () => {
    const chunks = chunkMarkdown(TWO_PARAGRAPHS, { budget: 16, counter: chars });
    for (const chunk of chunks) {
      expect(chunk.embedText.length).toBeLessThanOrEqual(16);
    }
  });

  it('splits where a pack-then-prefix implementation would not', () => {
    // Prefix is "ABC\n\n" (5). Both bodies plus their joiner cost 14, which
    // fits a budget of 16 on its own, so packing first and prefixing after
    // yields one chunk of 19 characters. Reserving the prefix yields two.
    const chunks = chunkMarkdown(TWO_PARAGRAPHS, { budget: 16, counter: chars });
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.embedText).toBe('ABC\n\np1p1p1');
    expect(chunks[1]?.embedText).toBe('ABC\n\np2p2p2');
  });

  it('packs both units when the budget really does have room', () => {
    const chunks = chunkMarkdown(TWO_PARAGRAPHS, { budget: 21, counter: chars });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.embedText).toBe('ABC\n\np1p1p1\n\np2p2p2');
    expect(chunks[0]?.embedText.length).toBe(19);
  });

  it('reports the prefix cost separately from the total', () => {
    const chunk = chunkMarkdown(TWO_PARAGRAPHS, { budget: 16, counter: chars })[0];
    expect(chunk?.tokens.prefix).toBe(5);
    expect(chunk?.tokens.body).toBe(6);
    expect(chunk?.tokens.total).toBe(11);
  });

  it('measures total on the assembled string, not on prefix plus body', () => {
    // This counter charges six extra whenever the breadcrumb joiner is
    // followed by body text, which is exactly the seam an additive estimate
    // cannot see.
    const seamy: TokenCounter = (text) => text.length + (text.includes('\n\np') ? 6 : 0);
    const source = '# ABC\n\npAAAA\n\npBBBB\n';
    const chunks = chunkMarkdown(source, { budget: 20, counter: seamy });

    for (const chunk of chunks) {
      expect(seamy(chunk.embedText)).toBeLessThanOrEqual(20);
      expect(chunk.tokens.total).toBe(seamy(chunk.embedText));
    }
    // Additively the two units and their joiner cost 12 against a body
    // budget of 15, so the optimistic pass takes both. The assembled string
    // costs 23, so one gets shed.
    expect(chunks).toHaveLength(2);
    const first = chunks[0];
    expect(first?.tokens.prefix).toBe(5);
    expect(first?.tokens.body).toBe(5);
    expect(first?.tokens.total).toBe(16);
  });
});

describe('shrinking the trail', () => {
  const DEEP = '# Alpha\n\n## Beta\n\n### Gamma\n\nbody text\n';

  it('drops ancestors from the outside in', () => {
    const chunk = chunkMarkdown(DEEP, { budget: 60, maxPrefixTokens: 15, counter: chars })[0];
    expect(chunk?.trail).toEqual(['Beta', 'Gamma']);
    expect(chunk?.droppedTrail).toEqual(['Alpha']);
    expect(chunk?.prefix).toBe('Beta > Gamma\n\n');
  });

  it('keeps the dropped titles recoverable in document order', () => {
    const chunk = chunkMarkdown(DEEP, { budget: 60, maxPrefixTokens: 15, counter: chars })[0];
    expect([...(chunk?.droppedTrail ?? []), ...(chunk?.trail ?? [])]).toEqual([
      'Alpha',
      'Beta',
      'Gamma',
    ]);
  });

  it('honours maxTrailDepth before the token ceiling', () => {
    const chunk = chunkMarkdown(DEEP, { budget: 60, maxTrailDepth: 1, counter: chars })[0];
    expect(chunk?.trail).toEqual(['Gamma']);
    expect(chunk?.droppedTrail).toEqual(['Alpha', 'Beta']);
  });

  it('shrinks all the way to no breadcrumb rather than truncating a title', () => {
    const chunk = chunkMarkdown(TWO_PARAGRAPHS, { budget: 16, maxPrefixTokens: 4, counter: chars })[0];
    expect(chunk?.prefix).toBe('');
    expect(chunk?.trail).toEqual([]);
    expect(chunk?.droppedTrail).toEqual(['ABC']);
    // With no breadcrumb to pay for, the whole 16 token budget goes to body.
    expect(chunk?.embedText).toBe('p1p1p1\n\np2p2p2');
  });

  it('refuses instead of shrinking under onPrefixOverflow error', () => {
    expect(() =>
      chunkMarkdown(DEEP, {
        budget: 60,
        maxPrefixTokens: 15,
        onPrefixOverflow: 'error',
        counter: chars,
      }),
    ).toThrow(ContextPrefixError);

    try {
      chunkMarkdown(DEEP, {
        budget: 60,
        maxPrefixTokens: 15,
        onPrefixOverflow: 'error',
        counter: chars,
      });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ContextPrefixError).code).toBe('prefixTooLarge');
      expect((error as ContextPrefixError).message).toContain('droppedTrail');
    }
  });

  it('applies maxTrailDepth of zero as no breadcrumb at all', () => {
    const chunk = chunkMarkdown(DEEP, { budget: 60, maxTrailDepth: 0, counter: chars })[0];
    expect(chunk?.prefix).toBe('');
    expect(chunk?.trail).toEqual([]);
  });
});

describe('units that cannot fit', () => {
  it('refuses a unit larger than the budget rather than truncating it', () => {
    const source = 'aaaaaaaaaaaaaaaaaaaa\n';
    expect(() => chunkMarkdown(source, { budget: 10, counter: chars })).toThrow(ContextPrefixError);
    try {
      chunkMarkdown(source, { budget: 10, counter: chars });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ContextPrefixError).code).toBe('unitTooLarge');
      expect((error as ContextPrefixError).message).toContain('truncates from the end');
    }
  });

  it('counts the breadcrumb when deciding a unit does not fit', () => {
    // The body alone is 6 against a budget of 8. Only once the 5 character
    // breadcrumb is added does it stop fitting.
    expect(() =>
      chunkMarkdown(TWO_PARAGRAPHS, { budget: 8, maxPrefixTokens: 7, counter: chars }),
    ).toThrow(/single unit/);
  });

  it('names the offending span so the caller can find it', () => {
    const source = '# ABC\n\nshort\n\naaaaaaaaaaaaaaaaaaaaaaaa\n';
    try {
      chunkMarkdown(source, { budget: 20, counter: chars });
      expect.unreachable('should have thrown');
    } catch (error) {
      const message = (error as ContextPrefixError).message;
      const start = source.indexOf('aaaa');
      expect(message).toContain(`[${start}, ${start + 24})`);
    }
  });
});

describe('sections are never packed together', () => {
  it('starts a new chunk at every heading even when the titles match', () => {
    const source = '## Notes\n\naaa\n\n## Notes\n\nbbb\n';
    const chunks = chunkMarkdown(source, { budget: 500, counter: chars });
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.prefix).toBe(chunks[1]?.prefix);
    expect(chunks[0]?.sectionId).not.toBe(chunks[1]?.sectionId);
  });

  it('packs multiple units inside one section', () => {
    const source = '## Notes\n\naaa\n\nbbb\n\nccc\n';
    const chunks = chunkMarkdown(source, { budget: 500, counter: chars });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.spans).toHaveLength(3);
  });

  it('gives text before any heading an empty trail', () => {
    const source = 'preamble text\n\n# Later\n\nbody\n';
    const chunks = chunkMarkdown(source, { budget: 500, counter: chars });
    expect(chunks[0]?.trail).toEqual([]);
    expect(chunks[0]?.prefix).toBe('');
    expect(chunks[0]?.sectionId).toBe(0);
    expect(chunks[1]?.trail).toEqual(['Later']);
  });

  it('returns nothing for a document with no body units', () => {
    expect(chunkMarkdown('# Only A Heading\n', { budget: 100, counter: chars })).toEqual([]);
    expect(chunkMarkdown('', { budget: 100, counter: chars })).toEqual([]);
  });
});

describe('the lower level entry point', () => {
  it('accepts caller supplied units and headings', () => {
    const source = '# ABC\n\np1p1p1\n\np2p2p2\n';
    const headings = scanMarkdownHeadings(source);
    const units = splitBodyUnits(source, headings);
    const chunks = buildContextChunks({ source, headings, units, budget: 500, counter: chars });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.body).toBe('p1p1p1\n\np2p2p2');
  });

  it('respects a custom separator and joiner', () => {
    const source = '# A\n\n## B\n\nbody\n';
    const chunks = chunkMarkdown(source, {
      budget: 500,
      counter: chars,
      separator: ' / ',
      joiner: ' :: ',
    });
    expect(chunks[0]?.prefix).toBe('A / B :: ');
    expect(chunks[0]?.embedText).toBe('A / B :: body');
  });

  it('supports an empty unit joiner without corrupting the piece table', () => {
    const source = '## S\n\naaa\n\nbbb\n';
    const chunk = chunkMarkdown(source, { budget: 500, counter: chars, unitJoiner: '' })[0];
    expect(chunk?.body).toBe('aaabbb');
    expect(chunk?.pieces.filter((piece) => piece.sourceStart === null)).toHaveLength(1);
  });
});
