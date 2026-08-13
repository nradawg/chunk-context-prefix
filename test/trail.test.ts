import { describe, expect, it } from 'vitest';

import { chunkMarkdown, HeadingTrail, renderPrefix, type HeadingMark, type TokenCounter } from '../src/index.js';

const chars: TokenCounter = (text) => text.length;

let cursor = 0;
function heading(level: number, text: string): HeadingMark {
  const start = cursor;
  cursor += text.length + level + 1;
  return { level, text, start, end: cursor };
}

describe('the heading stack closes what it should', () => {
  it('nests a deeper heading under a shallower one', () => {
    const trail = new HeadingTrail();
    trail.apply(heading(1, 'Guide'));
    trail.apply(heading(2, 'Install'));
    expect(trail.titles()).toEqual(['Guide', 'Install']);
  });

  it('drops a stale deeper heading when a shallower one opens', () => {
    // The case that breaks stack[level] = title. Writing into slot 2 leaves
    // slot 3 holding "Flags", so Install inherits a sibling section title.
    const trail = new HeadingTrail();
    trail.apply(heading(1, 'Guide'));
    trail.apply(heading(3, 'Flags'));
    trail.apply(heading(2, 'Install'));
    expect(trail.titles()).toEqual(['Guide', 'Install']);
    expect(trail.titles()).not.toContain('Flags');
  });

  it('replaces a sibling at the same level rather than nesting under it', () => {
    const trail = new HeadingTrail();
    trail.apply(heading(1, 'Guide'));
    trail.apply(heading(2, 'Install'));
    trail.apply(heading(2, 'Usage'));
    expect(trail.titles()).toEqual(['Guide', 'Usage']);
  });

  it('unwinds several levels at once', () => {
    const trail = new HeadingTrail();
    trail.apply(heading(1, 'A'));
    trail.apply(heading(2, 'B'));
    trail.apply(heading(3, 'C'));
    trail.apply(heading(4, 'D'));
    trail.apply(heading(2, 'E'));
    expect(trail.titles()).toEqual(['A', 'E']);
    expect(trail.depth).toBe(2);
  });

  it('clears everything when a top level heading opens', () => {
    const trail = new HeadingTrail();
    trail.apply(heading(2, 'Orphan'));
    trail.apply(heading(3, 'Child'));
    trail.apply(heading(1, 'Real Title'));
    expect(trail.titles()).toEqual(['Real Title']);
    expect(trail.levels()).toEqual([1]);
  });

  it('keeps a skipped level as a real gap rather than filling it in', () => {
    const trail = new HeadingTrail();
    trail.apply(heading(1, 'A'));
    trail.apply(heading(4, 'D'));
    expect(trail.titles()).toEqual(['A', 'D']);
    expect(trail.levels()).toEqual([1, 4]);
  });

  it('advances the section id on every heading, including repeats', () => {
    const trail = new HeadingTrail();
    expect(trail.sectionId).toBe(0);
    trail.apply(heading(2, 'Notes'));
    const first = trail.sectionId;
    trail.apply(heading(2, 'Notes'));
    expect(trail.sectionId).not.toBe(first);
    expect(trail.titles()).toEqual(['Notes']);
  });
});

describe('renderPrefix', () => {
  it('produces nothing for an empty trail rather than a bare joiner', () => {
    expect(renderPrefix([], ' > ', '\n\n')).toBe('');
  });

  it('joins titles and appends the joiner once', () => {
    expect(renderPrefix(['A', 'B'], ' > ', '\n\n')).toBe('A > B\n\n');
  });
});

describe('the stale heading reaches the chunks', () => {
  const SOURCE = ['# Guide', '', '### Flags', '', 'alpha body', '', '## Install', '', 'beta body', ''].join('\n');

  it('labels text under the reopened level without the stale child', () => {
    const built = chunkMarkdown(SOURCE, { budget: 500, counter: chars });
    const beta = built.find((chunk) => chunk.body.includes('beta'));
    expect(beta?.trail).toEqual(['Guide', 'Install']);
    expect(beta?.prefix).toBe('Guide > Install\n\n');
  });

  it('still labels the earlier text with the deeper heading', () => {
    const built = chunkMarkdown(SOURCE, { budget: 500, counter: chars });
    const alpha = built.find((chunk) => chunk.body.includes('alpha'));
    expect(alpha?.trail).toEqual(['Guide', 'Flags']);
  });

  it('walks a full document without leaking a title across sections', () => {
    const source = [
      '# Manual',
      '',
      '## Setup',
      '',
      '### Linux',
      '',
      'apt install',
      '',
      '### Windows',
      '',
      'winget install',
      '',
      '## Teardown',
      '',
      'remove everything',
      '',
    ].join('\n');
    const built = chunkMarkdown(source, { budget: 500, counter: chars });
    expect(built.map((chunk) => chunk.trail)).toEqual([
      ['Manual', 'Setup', 'Linux'],
      ['Manual', 'Setup', 'Windows'],
      ['Manual', 'Teardown'],
    ]);
  });

  it('assigns a paragraph to the heading that precedes it, never the one after', () => {
    const source = 'lead in\n\n# Section\n\nunder section\n';
    const built = chunkMarkdown(source, { budget: 500, counter: chars });
    expect(built[0]?.body).toBe('lead in');
    expect(built[0]?.trail).toEqual([]);
    expect(built[1]?.trail).toEqual(['Section']);
  });
});
