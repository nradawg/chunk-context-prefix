/**
 * The heading stack, plus a small Markdown scanner and paragraph splitter
 * for callers who do not already have offsets.
 *
 * The stack is the part that matters. The obvious implementation is one
 * line:
 *
 *   stack[heading.level] = heading.text;
 *
 * and it is wrong in a way that never throws. Walk a document that goes
 * H1 "Guide", H3 "Flags", H2 "Install". Writing into slot 2 leaves slot 3
 * holding "Flags", so every paragraph under "Install" is labelled
 * "Guide > Install > Flags". The breadcrumb names a section the text is not
 * in, the embedding drifts toward that section, and retrieval returns
 * install instructions to a question about flags. Nothing in the pipeline
 * can detect it later, because by then the stale title is indistinguishable
 * from a real one.
 *
 * Opening a heading at level L closes every open heading at level L or
 * deeper. That is the whole fix, and it also handles the case the array
 * version gets right by accident (a sibling at the same level) and the case
 * it gets wrong silently (a document that skips a level on the way down).
 */

import type { HeadingMark, Unit } from './types.js';

export class HeadingTrail {
  private readonly stack: HeadingMark[] = [];
  private section = 0;

  /**
   * Apply the next heading in document order.
   *
   * Popping on `>=` rather than `>` is deliberate: a sibling at the same
   * level replaces its predecessor rather than nesting under it.
   */
  apply(heading: HeadingMark): void {
    for (;;) {
      const top = this.stack[this.stack.length - 1];
      if (top === undefined || top.level < heading.level) break;
      this.stack.pop();
    }
    this.stack.push(heading);
    this.section += 1;
  }

  /**
   * Identifier for the current section. Zero before any heading, and it
   * advances on every `apply`, so two sections that happen to carry the
   * same titles are still distinct. Merging them would let a chunk span a
   * real section boundary and inherit a breadcrumb correct for only half of
   * its text.
   */
  get sectionId(): number {
    return this.section;
  }

  /** Titles of the currently open headings, outermost first. */
  titles(): string[] {
    return this.stack.map((heading) => heading.text);
  }

  /** Levels of the currently open headings, outermost first. */
  levels(): number[] {
    return this.stack.map((heading) => heading.level);
  }

  get depth(): number {
    return this.stack.length;
  }
}

/** Render a breadcrumb. An empty trail produces an empty string, not a bare joiner. */
export function renderPrefix(titles: string[], separator: string, joiner: string): string {
  if (titles.length === 0) return '';
  return titles.join(separator) + joiner;
}

interface Line {
  start: number;
  /** Exclusive, and it excludes the line terminator and any carriage return. */
  end: number;
  text: string;
}

function readLines(source: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  for (;;) {
    let newline = source.indexOf('\n', start);
    if (newline === -1) newline = source.length;
    let end = newline;
    if (end > start && source.charAt(end - 1) === '\r') end -= 1;
    lines.push({ start, end, text: source.slice(start, end) });
    if (newline === source.length) break;
    start = newline + 1;
  }
  return lines;
}

const ATX = /^ {0,3}(#{1,6})(?:[ \t]+([^\n]*?))?[ \t]*$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * YAML front matter has to be skipped before anything else looks at the
 * text, because its closing `---` sits directly under the last metadata
 * line and is therefore a perfectly well formed setext H2 underline. Left
 * in, a document with front matter gets a phantom top level heading titled
 * with whatever the last metadata key happened to be.
 */
function frontMatterEnd(lines: Line[]): number {
  const first = lines[0];
  if (first === undefined || !/^---[ \t]*$/.test(first.text)) return 0;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line !== undefined && /^(---|\.\.\.)[ \t]*$/.test(line.text)) return i + 1;
  }
  return 0;
}

interface Fence {
  marker: string;
  size: number;
}

function openFence(text: string): Fence | null {
  const match = FENCE.exec(text);
  const run = match?.[1];
  if (run === undefined) return null;
  return { marker: run.charAt(0), size: run.length };
}

function closesFence(text: string, fence: Fence): boolean {
  const match = FENCE.exec(text);
  const run = match?.[1];
  if (run === undefined) return false;
  if (run.charAt(0) !== fence.marker || run.length < fence.size) return false;
  return /^[ \t]*$/.test(match?.[2] ?? '');
}

/**
 * Find ATX and setext headings with exact source offsets.
 *
 * Fenced code is skipped. A shell transcript full of comment lines is the
 * common case, and treating `# install the thing` as an H1 does not merely
 * add a wrong breadcrumb, it splits the surrounding prose into two sections
 * at a point where the author wrote no boundary.
 */
export function scanMarkdownHeadings(source: string): HeadingMark[] {
  const lines = readLines(source);
  const headings: HeadingMark[] = [];
  let fence: Fence | null = null;
  let previous: Line | null = null;

  for (let i = frontMatterEnd(lines); i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined) continue;

    if (fence !== null) {
      if (closesFence(line.text, fence)) fence = null;
      previous = null;
      continue;
    }

    const opened = openFence(line.text);
    if (opened !== null) {
      fence = opened;
      previous = null;
      continue;
    }

    const atx = ATX.exec(line.text);
    if (atx !== null) {
      const hashes = atx[1] ?? '';
      // A closing run of hashes is only a closing run when whitespace
      // precedes it, so `## C#` keeps its sharp and `## C ##` does not.
      const text = (atx[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim();
      headings.push({ level: hashes.length, text, start: line.start, end: line.end });
      previous = null;
      continue;
    }

    if (SETEXT.test(line.text) && previous !== null && previous.text.trim() !== '') {
      const underline = SETEXT.exec(line.text)?.[1] ?? '';
      headings.push({
        level: underline.startsWith('=') ? 1 : 2,
        text: previous.text.trim(),
        start: previous.start,
        end: line.end,
      });
      previous = null;
      continue;
    }

    previous = line;
  }

  return headings;
}

/**
 * Split everything that is not a heading into paragraph units.
 *
 * Blank lines inside a fenced block do not split, because a code sample cut
 * in half at its blank line embeds as two fragments neither of which runs.
 * Heading ranges are excluded outright so that no unit can overlap one,
 * which is the precondition the builder enforces.
 */
export function splitBodyUnits(source: string, headings: HeadingMark[]): Unit[] {
  const lines = readLines(source);
  const units: Unit[] = [];
  let current: { start: number; end: number } | null = null;
  let fence: Fence | null = null;
  let headingIndex = 0;

  const flush = (): void => {
    if (current === null) return;
    let { start, end } = current;
    while (end > start && /\s/u.test(source.charAt(end - 1))) end -= 1;
    if (end > start) units.push({ start, end });
    current = null;
  };

  for (let i = frontMatterEnd(lines); i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined) continue;

    while (headingIndex < headings.length) {
      const candidate = headings[headingIndex];
      if (candidate === undefined || candidate.end >= line.start) break;
      headingIndex += 1;
    }
    const heading = headings[headingIndex];
    if (heading !== undefined && line.start >= heading.start && line.end <= heading.end) {
      flush();
      continue;
    }

    if (fence === null) {
      const opened = openFence(line.text);
      if (opened !== null) fence = opened;
    } else if (closesFence(line.text, fence)) {
      fence = null;
      if (current === null) current = { start: line.start, end: line.end };
      else current.end = line.end;
      continue;
    }

    if (fence === null && line.text.trim() === '') {
      flush();
      continue;
    }

    if (current === null) current = { start: line.start, end: line.end };
    else current.end = line.end;
  }

  flush();
  return units;
}
