import { describe, expect, it } from 'vitest';

import {
  chunkMarkdown,
  ContextPrefixError,
  dedupeByBody,
  defaultNormalize,
  type TokenCounter,
} from '../src/index.js';

const chars: TokenCounter = (text) => text.length;

const REPEATED = [
  '## Alpha',
  '',
  'Shared boilerplate text.',
  '',
  '## Beta',
  '',
  'Shared boilerplate text.',
  '',
].join('\n');

describe('the dedup hash covers the body and only the body', () => {
  it('collides for identical paragraphs under different headings', () => {
    const built = chunkMarkdown(REPEATED, { budget: 500, counter: chars });
    expect(built).toHaveLength(2);
    expect(built[0]?.bodyHash).toBe(built[1]?.bodyHash);
  });

  it('would not collide if the digest were taken over the embedded text', () => {
    // The failure this separation exists to prevent: hashing what you embed
    // makes every copy of a repeated paragraph unique, so the dedup pass
    // finds nothing on a corpus that is mostly boilerplate.
    const built = chunkMarkdown(REPEATED, { budget: 500, counter: chars });
    expect(built[0]?.embedText).not.toBe(built[1]?.embedText);
    expect(built[0]?.embedHash).not.toBe(built[1]?.embedHash);
  });

  it('collapses whitespace so a rewrapped paragraph still matches', () => {
    const wrapped = '## A\n\nthe quick brown\nfox jumps\n\n## B\n\nthe quick brown fox jumps\n';
    const built = chunkMarkdown(wrapped, { budget: 500, counter: chars });
    expect(built[0]?.body).not.toBe(built[1]?.body);
    expect(built[0]?.bodyHash).toBe(built[1]?.bodyHash);
  });

  it('normalizes Unicode so a decomposed accent matches a composed one', () => {
    const composed = `## A\n\ncaf${String.fromCharCode(0xe9)} notes\n`;
    const decomposed = `## A\n\ncafe${String.fromCharCode(0x301)} notes\n`;
    const one = chunkMarkdown(composed, { budget: 500, counter: chars })[0];
    const two = chunkMarkdown(decomposed, { budget: 500, counter: chars })[0];
    expect(one?.body).not.toBe(two?.body);
    expect(one?.bodyHash).toBe(two?.bodyHash);
  });

  it('accepts a stricter normalizer when whitespace is meaningful', () => {
    const wrapped = '## A\n\nthe quick brown\nfox\n\n## B\n\nthe quick brown fox\n';
    const built = chunkMarkdown(wrapped, {
      budget: 500,
      counter: chars,
      normalize: (text) => text,
    });
    expect(built[0]?.bodyHash).not.toBe(built[1]?.bodyHash);
  });
});

describe('the cache hash covers the exact embedded string', () => {
  it('changes when a section is retitled and the body is untouched', () => {
    const before = chunkMarkdown('## Old Title\n\nunchanged body\n', { budget: 500, counter: chars })[0];
    const after = chunkMarkdown('## New Title\n\nunchanged body\n', { budget: 500, counter: chars })[0];
    expect(before?.bodyHash).toBe(after?.bodyHash);
    expect(before?.embedHash).not.toBe(after?.embedHash);
  });

  it('changes when an ancestor several levels up is retitled', () => {
    const before = chunkMarkdown('# Book\n\n## Ch\n\ndeep body\n', { budget: 500, counter: chars })[0];
    const after = chunkMarkdown('# Manual\n\n## Ch\n\ndeep body\n', { budget: 500, counter: chars })[0];
    expect(before?.bodyHash).toBe(after?.bodyHash);
    expect(before?.embedHash).not.toBe(after?.embedHash);
  });

  it('changes when the breadcrumb is shrunk away, because the input changed', () => {
    const full = chunkMarkdown('# Book\n\n## Ch\n\ndeep body\n', { budget: 500, counter: chars })[0];
    const bare = chunkMarkdown('# Book\n\n## Ch\n\ndeep body\n', {
      budget: 500,
      counter: chars,
      maxTrailDepth: 0,
    })[0];
    expect(full?.embedHash).not.toBe(bare?.embedHash);
    expect(full?.bodyHash).toBe(bare?.bodyHash);
  });

  it('stays stable across rebuilds of the same input', () => {
    const one = chunkMarkdown(REPEATED, { budget: 500, counter: chars });
    const two = chunkMarkdown(REPEATED, { budget: 500, counter: chars });
    expect(one.map((chunk) => chunk.embedHash)).toEqual(two.map((chunk) => chunk.embedHash));
  });

  it('never equals the body hash, even when the breadcrumb is empty', () => {
    const chunk = chunkMarkdown('no headings at all\n', { budget: 500, counter: chars })[0];
    expect(chunk?.prefix).toBe('');
    expect(chunk?.embedText).toBe(chunk?.body);
    expect(chunk?.embedHash).not.toBe(chunk?.bodyHash);
  });
});

describe('dedupeByBody', () => {
  it('keeps the first copy and reports the rest', () => {
    const built = chunkMarkdown(REPEATED, { budget: 500, counter: chars });
    const { kept, dropped } = dedupeByBody(built);
    expect(kept).toHaveLength(1);
    expect(dropped).toHaveLength(1);
    expect(kept[0]?.trail).toEqual(['Alpha']);
    expect(dropped[0]?.trail).toEqual(['Beta']);
  });

  it('keeps genuinely different bodies', () => {
    const built = chunkMarkdown('## A\n\none\n\n## B\n\ntwo\n', { budget: 500, counter: chars });
    expect(dedupeByBody(built).kept).toHaveLength(2);
  });

  it('handles an empty input', () => {
    expect(dedupeByBody([])).toEqual({ kept: [], dropped: [] });
  });

  it('refuses objects that are not chunks', () => {
    expect(() => dedupeByBody([{ index: 0 }] as never)).toThrow(ContextPrefixError);
    expect(() => dedupeByBody('nope' as never)).toThrow(/needs an array/);
  });
});

describe('defaultNormalize', () => {
  it('collapses runs of whitespace and trims', () => {
    expect(defaultNormalize('  a \n\t b  ')).toBe('a b');
  });

  it('is idempotent', () => {
    const once = defaultNormalize('  a \n b ');
    expect(defaultNormalize(once)).toBe(once);
  });
});
