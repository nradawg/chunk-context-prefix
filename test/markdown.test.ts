import { describe, expect, it } from 'vitest';

import { chunkMarkdown, scanMarkdownHeadings, splitBodyUnits, type TokenCounter } from '../src/index.js';

const chars: TokenCounter = (text) => text.length;
const TICKS = '```';

describe('scanMarkdownHeadings', () => {
  it('reads ATX levels and exact offsets', () => {
    const source = '# One\n\n## Two\n\n###### Six\n';
    const found = scanMarkdownHeadings(source);
    expect(found.map((heading) => heading.level)).toEqual([1, 2, 6]);
    expect(found.map((heading) => heading.text)).toEqual(['One', 'Two', 'Six']);
    for (const heading of found) {
      expect(source.slice(heading.start, heading.end)).toMatch(/^#+ /);
    }
  });

  it('strips a closing run of hashes but keeps a trailing sharp', () => {
    const found = scanMarkdownHeadings('## Title ##\n\n## C#\n');
    expect(found.map((heading) => heading.text)).toEqual(['Title', 'C#']);
  });

  it('does not treat a hashtag as a heading', () => {
    expect(scanMarkdownHeadings('#hashtag not a heading\n')).toEqual([]);
  });

  it('does not treat an indented hash as a heading', () => {
    expect(scanMarkdownHeadings('    # indented four spaces\n')).toEqual([]);
    expect(scanMarkdownHeadings('   # indented three spaces\n')).toHaveLength(1);
  });

  it('ignores hashes inside a fenced block', () => {
    const source = ['## Real', '', TICKS + 'sh', '# not a heading', 'echo hi', TICKS, '', 'after', ''].join('\n');
    const found = scanMarkdownHeadings(source);
    expect(found.map((heading) => heading.text)).toEqual(['Real']);
  });

  it('ignores hashes inside a tilde fence', () => {
    const source = ['~~~', '# nope', '~~~', ''].join('\n');
    expect(scanMarkdownHeadings(source)).toEqual([]);
  });

  it('reads setext headings and covers both lines', () => {
    const source = 'Title Here\n==========\n\nbody\n';
    const found = scanMarkdownHeadings(source);
    expect(found).toHaveLength(1);
    expect(found[0]?.level).toBe(1);
    expect(found[0]?.text).toBe('Title Here');
    expect(source.slice(found[0]?.start ?? 0, found[0]?.end ?? 0)).toBe('Title Here\n==========');
  });

  it('reads a dashed underline as level two', () => {
    const found = scanMarkdownHeadings('Sub\n---\n\nbody\n');
    expect(found[0]?.level).toBe(2);
  });

  it('does not read a rule after a blank line as a setext heading', () => {
    expect(scanMarkdownHeadings('para\n\n---\n\nmore\n')).toEqual([]);
  });

  it('skips YAML front matter so its closing rule is not a phantom heading', () => {
    const source = ['---', 'title: Something', 'tags: [a, b]', '---', '', '# Real', '', 'body', ''].join('\n');
    const found = scanMarkdownHeadings(source);
    expect(found.map((heading) => heading.text)).toEqual(['Real']);
  });

  it('handles CRLF line endings without swallowing the carriage return', () => {
    const found = scanMarkdownHeadings('# Title\r\n\r\nbody\r\n');
    expect(found[0]?.text).toBe('Title');
    expect(found[0]?.end).toBe(7);
  });

  it('returns nothing for an empty document', () => {
    expect(scanMarkdownHeadings('')).toEqual([]);
  });
});

describe('splitBodyUnits', () => {
  it('splits on blank lines and trims trailing whitespace', () => {
    const source = 'one one  \n\ntwo two\n';
    const units = splitBodyUnits(source, []);
    expect(units.map((unit) => source.slice(unit.start, unit.end))).toEqual(['one one', 'two two']);
  });

  it('never produces a unit that overlaps a heading', () => {
    const source = '# Title\n\nbody\n';
    const headings = scanMarkdownHeadings(source);
    const units = splitBodyUnits(source, headings);
    expect(units).toHaveLength(1);
    expect(source.slice(units[0]?.start ?? 0, units[0]?.end ?? 0)).toBe('body');
  });

  it('excludes a setext heading, both of its lines', () => {
    const source = 'Title\n=====\n\nbody\n';
    const units = splitBodyUnits(source, scanMarkdownHeadings(source));
    expect(units.map((unit) => source.slice(unit.start, unit.end))).toEqual(['body']);
  });

  it('keeps a fenced block whole across its blank lines', () => {
    const source = [TICKS + 'js', 'const a = 1;', '', 'const b = 2;', TICKS, '', 'after', ''].join('\n');
    const units = splitBodyUnits(source, []);
    expect(units).toHaveLength(2);
    expect(source.slice(units[0]?.start ?? 0, units[0]?.end ?? 0)).toContain('const b = 2;');
    expect(source.slice(units[1]?.start ?? 0, units[1]?.end ?? 0)).toBe('after');
  });

  it('skips front matter rather than indexing it as a paragraph', () => {
    const source = ['---', 'title: Something', '---', '', 'body', ''].join('\n');
    const units = splitBodyUnits(source, scanMarkdownHeadings(source));
    expect(units.map((unit) => source.slice(unit.start, unit.end))).toEqual(['body']);
  });

  it('produces nothing for whitespace only input', () => {
    expect(splitBodyUnits('   \n\n \t \n', [])).toEqual([]);
  });

  it('produces sorted non overlapping units', () => {
    const source = '# A\n\none\n\ntwo\n\n## B\n\nthree\n';
    const units = splitBodyUnits(source, scanMarkdownHeadings(source));
    let previous = 0;
    for (const unit of units) {
      expect(unit.start).toBeGreaterThanOrEqual(previous);
      previous = unit.end;
    }
    expect(units).toHaveLength(3);
  });
});

describe('chunkMarkdown end to end', () => {
  it('carries a fenced code block through with its breadcrumb', () => {
    const source = ['## API', '', TICKS + 'ts', 'call();', TICKS, ''].join('\n');
    const built = chunkMarkdown(source, { budget: 500, counter: chars });
    expect(built).toHaveLength(1);
    expect(built[0]?.prefix).toBe('API\n\n');
    expect(built[0]?.body).toBe(TICKS + 'ts\ncall();\n' + TICKS);
  });

  it('rejects a source that is not a string', () => {
    expect(() => chunkMarkdown(42 as never, { budget: 100, counter: chars })).toThrow(
      /needs the document as a string/,
    );
  });
});
