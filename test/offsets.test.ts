import { describe, expect, it } from 'vitest';

import {
  chunkMarkdown,
  ContextPrefixError,
  mapEmbedOffset,
  mapEmbedRange,
  type ContextChunk,
  type TokenCounter,
} from '../src/index.js';

const chars: TokenCounter = (text) => text.length;

const DOC = [
  '# Guide',
  '',
  'Intro paragraph here.',
  '',
  '## Install',
  '',
  'Run the installer first.',
  '',
  '',
  'Then restart the daemon.',
  '',
  '### Flags',
  '',
  'Verbose mode is opt in.',
  '',
].join('\n');

const chunks = (): ContextChunk[] => chunkMarkdown(DOC, { budget: 500, counter: chars });

describe('every source backed character maps to itself', () => {
  it('resolves every offset in the body to the character it came from', () => {
    let checked = 0;
    for (const chunk of chunks()) {
      for (let offset = 0; offset < chunk.embedText.length; offset += 1) {
        const source = mapEmbedOffset(chunk, offset);
        if (source === null) continue;
        expect(DOC.charAt(source)).toBe(chunk.embedText.charAt(offset));
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(50);
  });

  it('returns null inside the breadcrumb, which is not in the source', () => {
    const chunk = chunks().find((candidate) => candidate.prefix.length > 0);
    expect(chunk).toBeDefined();
    if (chunk === undefined) return;
    for (let offset = 0; offset < chunk.prefix.length; offset += 1) {
      expect(mapEmbedOffset(chunk, offset)).toBeNull();
    }
  });

  it('returns null inside a joiner between two units', () => {
    const chunk = chunks().find((candidate) => candidate.spans.length > 1);
    expect(chunk).toBeDefined();
    if (chunk === undefined) return;
    const firstUnitLength = (chunk.spans[0]?.end ?? 0) - (chunk.spans[0]?.start ?? 0);
    expect(mapEmbedOffset(chunk, chunk.prefix.length + firstUnitLength)).toBeNull();
  });

  it('maps the first body character to the first span start', () => {
    const chunk = chunks()[0];
    expect(chunk).toBeDefined();
    if (chunk === undefined) return;
    expect(mapEmbedOffset(chunk, chunk.prefix.length)).toBe(chunk.spans[0]?.start);
  });
});

describe('the naive offset formula is measurably wrong', () => {
  it('lands on the wrong character when the breadcrumb is folded into the span', () => {
    const chunk = chunks().find((candidate) => candidate.prefix.length > 0);
    expect(chunk).toBeDefined();
    if (chunk === undefined) return;

    let wrong = 0;
    for (let offset = 0; offset < chunk.embedText.length; offset += 1) {
      // What you get by treating the chunk as one run starting at span.start.
      if (DOC.charAt(chunk.span.start + offset) !== chunk.embedText.charAt(offset)) wrong += 1;
    }
    expect(wrong).toBeGreaterThan(0);
  });

  it('would highlight text that is not in the chunk at all', () => {
    const chunk = chunks().find((candidate) => candidate.prefix.length > 0);
    expect(chunk).toBeDefined();
    if (chunk === undefined) return;
    const naiveEnd = chunk.span.start + chunk.embedText.length;
    expect(naiveEnd).toBeGreaterThan(chunk.span.end);
  });
});

describe('spans round trip against the source', () => {
  it('reconstructs the body from the spans alone', () => {
    for (const chunk of chunks()) {
      const rebuilt = chunk.spans.map((span) => DOC.slice(span.start, span.end)).join('\n\n');
      expect(rebuilt).toBe(chunk.body);
    }
  });

  it('never lets a span reach outside the source', () => {
    for (const chunk of chunks()) {
      for (const span of chunk.spans) {
        expect(span.start).toBeGreaterThanOrEqual(0);
        expect(span.end).toBeLessThanOrEqual(DOC.length);
        expect(span.end).toBeGreaterThan(span.start);
      }
    }
  });

  it('never includes heading text in a span', () => {
    for (const chunk of chunks()) {
      for (const span of chunk.spans) {
        expect(DOC.slice(span.start, span.end)).not.toContain('#');
      }
    }
  });

  it('covers the whole embedded text with pieces, in order and without gaps', () => {
    for (const chunk of chunks()) {
      let cursor = 0;
      for (const piece of chunk.pieces) {
        expect(piece.embedStart).toBe(cursor);
        expect(piece.embedEnd).toBeGreaterThan(piece.embedStart);
        cursor = piece.embedEnd;
      }
      expect(cursor).toBe(chunk.embedText.length);
    }
  });

  it('exposes an envelope that can be wider than the text it holds', () => {
    const chunk = chunks().find((candidate) => candidate.spans.length > 1);
    expect(chunk).toBeDefined();
    if (chunk === undefined) return;
    expect(chunk.span.end - chunk.span.start).toBeGreaterThan(chunk.body.length);
  });
});

describe('mapping a quoted range back to the source', () => {
  it('resolves a quote taken from the body', () => {
    const chunk = chunks().find((candidate) => candidate.embedText.includes('installer'));
    expect(chunk).toBeDefined();
    if (chunk === undefined) return;

    const quote = 'installer';
    const at = chunk.embedText.indexOf(quote);
    const spans = mapEmbedRange(chunk, at, at + quote.length);
    expect(spans).toHaveLength(1);
    expect(DOC.slice(spans[0]?.start ?? 0, spans[0]?.end ?? 0)).toBe(quote);
  });

  it('splits a quote that crosses a unit joiner into separate spans', () => {
    const chunk = chunks().find((candidate) => candidate.spans.length > 1);
    expect(chunk).toBeDefined();
    if (chunk === undefined) return;

    const firstEnd = chunk.prefix.length + ((chunk.spans[0]?.end ?? 0) - (chunk.spans[0]?.start ?? 0));
    const spans = mapEmbedRange(chunk, firstEnd - 5, firstEnd + 7);
    expect(spans.length).toBe(2);
    const text = spans.map((span) => DOC.slice(span.start, span.end)).join('');
    expect(text).toBe(chunk.embedText.slice(firstEnd - 5, firstEnd + 7).split('\n\n').join(''));
  });

  it('drops the breadcrumb from a range that starts inside it', () => {
    const chunk = chunks().find((candidate) => candidate.prefix.length > 0);
    expect(chunk).toBeDefined();
    if (chunk === undefined) return;
    const spans = mapEmbedRange(chunk, 0, chunk.prefix.length + 4);
    expect(spans).toHaveLength(1);
    expect(spans[0]?.start).toBe(chunk.spans[0]?.start);
    expect((spans[0]?.end ?? 0) - (spans[0]?.start ?? 0)).toBe(4);
  });

  it('returns nothing for a range wholly inside the breadcrumb', () => {
    const chunk = chunks().find((candidate) => candidate.prefix.length > 3);
    expect(chunk).toBeDefined();
    if (chunk === undefined) return;
    expect(mapEmbedRange(chunk, 0, 3)).toEqual([]);
  });

  it('returns nothing for an empty range', () => {
    const chunk = chunks()[0];
    expect(chunk).toBeDefined();
    if (chunk === undefined) return;
    expect(mapEmbedRange(chunk, 4, 4)).toEqual([]);
  });

  it('rejects an offset outside the embedded text', () => {
    const chunk = chunks()[0];
    expect(chunk).toBeDefined();
    if (chunk === undefined) return;
    expect(() => mapEmbedOffset(chunk, chunk.embedText.length)).toThrow(ContextPrefixError);
    expect(() => mapEmbedOffset(chunk, -1)).toThrow(/indexes into embedText/);
    expect(() => mapEmbedRange(chunk, 0, chunk.embedText.length + 1)).toThrow(ContextPrefixError);
    expect(() => mapEmbedRange(chunk, 5, 2)).toThrow(/ends before it begins/);
  });
});
