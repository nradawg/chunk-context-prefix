import { describe, expect, it } from 'vitest';

import {
  buildContextChunks,
  chunkMarkdown,
  ContextPrefixError,
  type HeadingMark,
  type TokenCounter,
  type Unit,
} from '../src/index.js';

const chars: TokenCounter = (text) => text.length;
const SOURCE = '# Title\n\nbody text here\n';

function build(overrides: Partial<{ source: string; units: Unit[]; headings: HeadingMark[] }> & Record<string, unknown>) {
  return buildContextChunks({
    source: SOURCE,
    headings: [{ level: 1, text: 'Title', start: 0, end: 7 }],
    units: [{ start: 9, end: 23 }],
    budget: 500,
    counter: chars,
    ...overrides,
  } as never);
}

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as ContextPrefixError).code;
  }
  throw new Error('expected a ContextPrefixError');
}

describe('configuration is refused rather than guessed', () => {
  it('requires a counter', () => {
    expect(codeOf(() => chunkMarkdown(SOURCE, { budget: 100 } as never))).toBe('badConfig');
    expect(() => chunkMarkdown(SOURCE, { budget: 100 } as never)).toThrow(/no default/);
  });

  it('rejects a non positive or fractional budget', () => {
    expect(codeOf(() => chunkMarkdown(SOURCE, { budget: 0, counter: chars }))).toBe('badConfig');
    expect(codeOf(() => chunkMarkdown(SOURCE, { budget: -5, counter: chars }))).toBe('badConfig');
    expect(codeOf(() => chunkMarkdown(SOURCE, { budget: 1.5, counter: chars }))).toBe('badConfig');
  });

  it('rejects a prefix ceiling that leaves no room for a body', () => {
    expect(
      codeOf(() => chunkMarkdown(SOURCE, { budget: 20, maxPrefixTokens: 20, counter: chars })),
    ).toBe('badConfig');
    expect(() =>
      chunkMarkdown(SOURCE, { budget: 20, maxPrefixTokens: 25, counter: chars }),
    ).toThrow(/indexes a label instead of the text it labels/);
  });

  it('rejects a negative prefix ceiling', () => {
    expect(
      codeOf(() => chunkMarkdown(SOURCE, { budget: 20, maxPrefixTokens: -1, counter: chars })),
    ).toBe('badConfig');
  });

  it('rejects an unknown overflow policy', () => {
    expect(
      codeOf(() => chunkMarkdown(SOURCE, { budget: 20, onPrefixOverflow: 'truncate' as never, counter: chars })),
    ).toBe('badConfig');
  });

  it('rejects a non integer maxTrailDepth', () => {
    expect(codeOf(() => chunkMarkdown(SOURCE, { budget: 20, maxTrailDepth: 1.5, counter: chars }))).toBe(
      'badConfig',
    );
  });

  it('rejects a non function normalizer', () => {
    expect(
      codeOf(() => chunkMarkdown(SOURCE, { budget: 20, normalize: 'lower' as never, counter: chars })),
    ).toBe('badConfig');
  });

  it('rejects a non string separator', () => {
    expect(
      codeOf(() => chunkMarkdown(SOURCE, { budget: 20, separator: 3 as never, counter: chars })),
    ).toBe('badConfig');
  });
});

describe('a broken counter is caught locally', () => {
  it('refuses NaN instead of letting every comparison come out false', () => {
    const nan: TokenCounter = () => Number.NaN;
    expect(codeOf(() => chunkMarkdown(SOURCE, { budget: 100, counter: nan }))).toBe('badCount');
    expect(() => chunkMarkdown(SOURCE, { budget: 100, counter: nan })).toThrow(
      /nothing is ever evicted/,
    );
  });

  it('refuses Infinity', () => {
    const infinite: TokenCounter = () => Number.POSITIVE_INFINITY;
    expect(codeOf(() => chunkMarkdown(SOURCE, { budget: 100, counter: infinite }))).toBe('badCount');
  });

  it('refuses a negative count', () => {
    const negative: TokenCounter = (text) => -text.length;
    expect(codeOf(() => chunkMarkdown(SOURCE, { budget: 100, counter: negative }))).toBe('badCount');
  });

  it('refuses a non numeric count', () => {
    const stringy = ((text: string) => String(text.length)) as unknown as TokenCounter;
    expect(codeOf(() => chunkMarkdown(SOURCE, { budget: 100, counter: stringy }))).toBe('badCount');
  });
});

describe('headings are validated', () => {
  it('rejects a level below one', () => {
    expect(codeOf(() => build({ headings: [{ level: 0, text: 'T', start: 0, end: 7 }] }))).toBe('badInput');
  });

  it('rejects a fractional level', () => {
    expect(codeOf(() => build({ headings: [{ level: 1.5, text: 'T', start: 0, end: 7 }] }))).toBe('badInput');
  });

  it('rejects an empty title that would render as a gap in the breadcrumb', () => {
    expect(codeOf(() => build({ headings: [{ level: 1, text: '   ', start: 0, end: 7 }] }))).toBe('badInput');
    expect(() => build({ headings: [{ level: 1, text: '', start: 0, end: 7 }] })).toThrow(
      /direct child of Guide/,
    );
  });

  it('rejects an out of bounds range', () => {
    expect(codeOf(() => build({ headings: [{ level: 1, text: 'T', start: 0, end: 9999 }] }))).toBe('badInput');
  });

  it('rejects an unsorted list', () => {
    expect(
      codeOf(() =>
        build({
          headings: [
            { level: 1, text: 'B', start: 9, end: 12 },
            { level: 1, text: 'A', start: 0, end: 7 },
          ],
          units: [],
        }),
      ),
    ).toBe('badInput');
  });

  it('rejects a heading that sits inside a body unit', () => {
    expect(
      codeOf(() =>
        build({
          headings: [{ level: 1, text: 'Title', start: 0, end: 7 }],
          units: [{ start: 0, end: 23 }],
        }),
      ),
    ).toBe('badInput');
    expect(() =>
      build({
        headings: [{ level: 1, text: 'Title', start: 0, end: 7 }],
        units: [{ start: 0, end: 23 }],
      }),
    ).toThrow(/embedded twice/);
  });
});

describe('units are validated', () => {
  it('rejects an empty unit', () => {
    expect(codeOf(() => build({ units: [{ start: 9, end: 9 }] }))).toBe('badInput');
  });

  it('rejects a unit reaching past the end of the source', () => {
    expect(codeOf(() => build({ units: [{ start: 9, end: SOURCE.length + 1 }] }))).toBe('badInput');
  });

  it('rejects overlapping units', () => {
    expect(
      codeOf(() =>
        build({
          units: [
            { start: 9, end: 20 },
            { start: 15, end: 23 },
          ],
        }),
      ),
    ).toBe('badInput');
    expect(() =>
      build({
        units: [
          { start: 9, end: 20 },
          { start: 15, end: 23 },
        ],
      }),
    ).toThrow(/two different source spans/);
  });

  it('rejects a fractional offset', () => {
    expect(codeOf(() => build({ units: [{ start: 9.5, end: 23 }] }))).toBe('badInput');
  });

  it('rejects a non string source', () => {
    expect(codeOf(() => build({ source: 12 as never }))).toBe('badInput');
    expect(() => build({ source: null as never })).toThrow(/cannot disagree/);
  });

  it('accepts an empty unit list', () => {
    expect(build({ units: [] })).toEqual([]);
  });

  it('accepts an empty heading list', () => {
    const built = build({ headings: [], units: [{ start: 0, end: SOURCE.length - 1 }] });
    expect(built[0]?.prefix).toBe('');
  });
});
