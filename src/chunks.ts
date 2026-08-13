/**
 * Building chunks: budgeting the breadcrumb before the body is packed,
 * keeping source offsets honest, and hashing the right string.
 *
 * Three of the four things this module exists to prevent live here.
 *
 * BUDGET. The natural order of operations is to pack the body up to the
 * budget and then prepend the breadcrumb, which overflows by exactly the
 * size of the breadcrumb every single time. Nothing complains: the packer
 * measured a string it did not send and the provider truncates the string
 * it did receive. Here the breadcrumb is rendered and measured first, the
 * body is packed against what is left, and the assembled string is measured
 * again because tokenizers merge across the seam and the sum of the parts
 * is not the cost of the whole.
 *
 * OFFSETS. If the breadcrumb is folded into the chunk text and the chunk
 * keeps one `start` offset, then offset arithmetic on that text lands
 * `prefix.length` characters early in the source. A quote the model took
 * from the second sentence gets highlighted starting somewhere in the first,
 * and an offset that falls inside the breadcrumb resolves to source text
 * that has nothing to do with it. The breadcrumb is not in the source at
 * all. So the mapping is a piece table, and offsets inside invented text
 * map to null rather than to a plausible looking lie.
 *
 * HASHES. See `hashBody` and `hashEmbed` below.
 */

import { createHash } from 'node:crypto';

import { HeadingTrail, renderPrefix } from './headings.js';
import {
  ContextPrefixError,
  countTokens,
  resolveOptions,
  type BuildInput,
  type ChunkPiece,
  type ContextChunk,
  type HeadingMark,
  type ResolvedOptions,
  type SourceSpan,
  type Unit,
} from './types.js';

function badInput(message: string): ContextPrefixError {
  return new ContextPrefixError(message, 'badInput');
}

function assertHeadings(source: string, headings: HeadingMark[]): void {
  if (!Array.isArray(headings)) {
    throw badInput(
      'headings must be an array of heading marks sorted by start offset. Pass an empty array for a document with no headings rather than omitting the field, so that the absence is stated instead of guessed.',
    );
  }
  let previousEnd = 0;
  headings.forEach((heading, i) => {
    if (heading === null || typeof heading !== 'object') {
      throw badInput(`headings[${i}] is not an object. Every entry needs level, text, start and end.`);
    }
    if (!Number.isInteger(heading.level) || heading.level < 1) {
      throw badInput(
        `headings[${i}] has level ${String(heading.level)}, which must be an integer of at least 1. Levels drive which ancestors a heading closes, so a zero or a fraction would leave the trail in a state where no later heading can ever pop it. Number your headings from 1 for the outermost.`,
      );
    }
    if (typeof heading.text !== 'string' || heading.text.trim() === '') {
      throw badInput(
        `headings[${i}] at offset ${String(heading.start)} has an empty title. An empty title renders as a gap in the breadcrumb, so "Guide", "", "Flags" reads as "Guide > Flags" and claims Flags is a direct child of Guide. Either give the heading a title or leave it out of the array, which keeps its children under the enclosing heading instead.`,
      );
    }
    if (
      !Number.isInteger(heading.start) ||
      !Number.isInteger(heading.end) ||
      heading.start < 0 ||
      heading.end > source.length ||
      heading.end < heading.start
    ) {
      throw badInput(
        `headings[${i}] has the range [${String(heading.start)}, ${String(heading.end)}), which is not a valid range inside a source of length ${source.length}. Heading offsets are used to prove no body unit repeats the heading text, so an out of bounds range cannot be checked at all.`,
      );
    }
    if (heading.start < previousEnd) {
      throw badInput(
        `headings[${i}] starts at ${heading.start}, before headings[${i - 1}] ends at ${previousEnd}. Headings must be sorted by start offset and must not overlap, because the trail is built by walking them in document order and an unsorted list would nest a heading under one that comes after it. Sort the array before passing it.`,
      );
    }
    previousEnd = heading.end;
  });
}

function assertUnits(source: string, units: Unit[]): void {
  if (!Array.isArray(units)) {
    throw badInput(
      'units must be an array of source ranges sorted by start offset. Use splitBodyUnits if you do not already have them.',
    );
  }
  if (units.length === 0) return;
  let previousEnd = 0;
  units.forEach((unit, i) => {
    if (unit === null || typeof unit !== 'object') {
      throw badInput(`units[${i}] is not an object. Every entry needs a start and an end.`);
    }
    if (
      !Number.isInteger(unit.start) ||
      !Number.isInteger(unit.end) ||
      unit.start < 0 ||
      unit.end > source.length
    ) {
      throw badInput(
        `units[${i}] has the range [${String(unit.start)}, ${String(unit.end)}), which is not a valid range inside a source of length ${source.length}. Body text is sliced from the source using these offsets, so a range outside it would produce a chunk whose text no citation can point at.`,
      );
    }
    if (unit.end <= unit.start) {
      throw badInput(
        `units[${i}] is empty, covering [${unit.start}, ${unit.end}). An empty unit contributes no text but still consumes a joiner and a piece table entry, which shifts every later offset in the chunk. Drop it upstream.`,
      );
    }
    if (unit.start < previousEnd) {
      throw badInput(
        `units[${i}] starts at ${unit.start}, before units[${i - 1}] ends at ${previousEnd}. Units must be sorted and must not overlap, because overlapping units would embed the same sentence twice and give it two different source spans. Sort and merge before passing them.`,
      );
    }
    previousEnd = unit.end;
  });
}

/**
 * A heading inside a body unit is genuinely ambiguous, not merely untidy.
 * The title would appear once in the breadcrumb and once in the body, both
 * charged against the budget, and there would be no way to tell whether the
 * caller meant the heading to belong to the section above it or below it.
 */
function assertNoOverlap(headings: HeadingMark[], units: Unit[]): void {
  let headingIndex = 0;
  for (let i = 0; i < units.length; i += 1) {
    const unit = units[i];
    if (unit === undefined) continue;
    while (headingIndex < headings.length) {
      const candidate = headings[headingIndex];
      if (candidate === undefined || candidate.end > unit.start) break;
      headingIndex += 1;
    }
    const heading = headings[headingIndex];
    if (heading !== undefined && heading.start < unit.end) {
      throw badInput(
        `The heading "${heading.text}" covering [${heading.start}, ${heading.end}) overlaps units[${i}] covering [${unit.start}, ${unit.end}). A heading inside a body unit would be embedded twice, once as breadcrumb and once as text, and there is no way to tell whether you meant it to label the text before it or after it. Exclude heading ranges from your units.`,
      );
    }
  }
}

interface Section {
  sectionId: number;
  titles: string[];
  units: Unit[];
}

function groupBySection(units: Unit[], headings: HeadingMark[]): Section[] {
  const trail = new HeadingTrail();
  const sections: Section[] = [];
  let headingIndex = 0;

  for (const unit of units) {
    while (headingIndex < headings.length) {
      const heading = headings[headingIndex];
      if (heading === undefined || heading.start >= unit.start) break;
      trail.apply(heading);
      headingIndex += 1;
    }
    const last = sections[sections.length - 1];
    if (last !== undefined && last.sectionId === trail.sectionId) {
      last.units.push(unit);
    } else {
      sections.push({ sectionId: trail.sectionId, titles: trail.titles(), units: [unit] });
    }
  }

  return sections;
}

interface FittedPrefix {
  prefix: string;
  kept: string[];
  dropped: string[];
  tokens: number;
}

/**
 * Render the breadcrumb and shrink it until it respects `maxPrefixTokens`.
 *
 * Ancestors are dropped from the outside in. The deepest heading is the one
 * that actually describes the text, and "Reference > Flags" narrows a query
 * far more than "Handbook > Volume Two" does. Titles are never truncated
 * mid word, because a breadcrumb reading "Config" when the section is
 * "Configuration Rollback" is a wrong label rather than a short one, and
 * everything dropped is reported in `droppedTrail` so the loss is visible.
 */
function fitPrefix(titles: string[], options: ResolvedOptions): FittedPrefix {
  const { counter, separator, joiner, maxPrefixTokens, maxTrailDepth } = options;

  let cut = Math.max(0, titles.length - maxTrailDepth);
  const render = (from: number): string => renderPrefix(titles.slice(from), separator, joiner);

  let prefix = render(cut);
  let tokens = countTokens(counter, prefix, 'the heading breadcrumb');

  if (tokens > maxPrefixTokens && options.onPrefixOverflow === 'error') {
    throw new ContextPrefixError(
      `The breadcrumb ${JSON.stringify(prefix.trimEnd())} costs ${tokens} tokens, over the maxPrefixTokens ceiling of ${maxPrefixTokens}. Under onPrefixOverflow "error" nothing is dropped for you, because a silently shortened trail looks exactly like a document that never had those ancestors. Raise budget, raise maxPrefixTokens, lower maxTrailDepth, or switch to "shrink" and read droppedTrail.`,
      'prefixTooLarge',
    );
  }

  while (tokens > maxPrefixTokens && cut < titles.length) {
    cut += 1;
    prefix = render(cut);
    tokens = countTokens(counter, prefix, 'the heading breadcrumb');
  }

  if (tokens > maxPrefixTokens) {
    // Only reachable when the counter charges for the empty string.
    throw new ContextPrefixError(
      `Even an empty breadcrumb costs ${tokens} tokens, over the maxPrefixTokens ceiling of ${maxPrefixTokens}. The counter is charging for the empty string, so no trail can ever fit and every chunk would be shrunk to nothing. Check the counter, or raise maxPrefixTokens above its fixed overhead.`,
      'prefixTooLarge',
    );
  }

  return { prefix, kept: titles.slice(cut), dropped: titles.slice(0, cut), tokens };
}

/**
 * Two digests, because they answer two different questions and one digest
 * over the embedded text answers neither.
 *
 * `bodyHash` covers the normalized body and nothing else. Dedup asks "is
 * this the same text I already indexed", and the same boilerplate paragraph
 * repeated under twelve headings is one paragraph. Hash the embedded string
 * instead and the breadcrumb makes all twelve distinct, so the dedup pass
 * reports nothing duplicated on a corpus that is mostly duplicates.
 *
 * `embedHash` covers the exact string that was sent for embedding, breadcrumb
 * included. Cache invalidation asks "is the stored vector still the vector for
 * this input", and retitling a section changes the input. Key the cache on the
 * body alone and the retitled section keeps serving the vector computed under
 * its old name forever, because nothing downstream ever looks at that heading
 * again.
 *
 * The two are domain separated so a body digest can never collide with the
 * embed digest of some other string.
 */
function hashBody(body: string, normalize: (text: string) => string): string {
  return createHash('sha256').update('body\u0000').update(normalize(body), 'utf8').digest('hex');
}

function hashEmbed(embedText: string): string {
  return createHash('sha256').update('embed\u0000').update(embedText, 'utf8').digest('hex');
}

interface Assembled {
  embedText: string;
  body: string;
  pieces: ChunkPiece[];
  spans: SourceSpan[];
}

function assemble(source: string, prefix: string, units: Unit[], unitJoiner: string): Assembled {
  const pieces: ChunkPiece[] = [];
  const spans: SourceSpan[] = [];
  let embedText = '';

  if (prefix.length > 0) {
    pieces.push({ embedStart: 0, embedEnd: prefix.length, sourceStart: null });
    embedText = prefix;
  }

  units.forEach((unit, i) => {
    if (i > 0 && unitJoiner.length > 0) {
      pieces.push({
        embedStart: embedText.length,
        embedEnd: embedText.length + unitJoiner.length,
        sourceStart: null,
      });
      embedText += unitJoiner;
    }
    pieces.push({
      embedStart: embedText.length,
      embedEnd: embedText.length + (unit.end - unit.start),
      sourceStart: unit.start,
    });
    embedText += source.slice(unit.start, unit.end);
    spans.push({ start: unit.start, end: unit.end });
  });

  return { embedText, body: embedText.slice(prefix.length), pieces, spans };
}

/**
 * Turn a source string, its headings, and its body units into chunks whose
 * embedded text, token budget, source spans, and hashes all agree.
 */
export function buildContextChunks(input: BuildInput): ContextChunk[] {
  if (input === null || typeof input !== 'object') {
    throw badInput('buildContextChunks needs an object carrying source, units, headings, budget and counter.');
  }
  const { source } = input;
  if (typeof source !== 'string') {
    throw badInput(
      `source must be a string, got ${typeof source}. Body text is sliced out of it rather than accepted from the caller, so that a chunk span and its text cannot disagree.`,
    );
  }

  const options = resolveOptions(input);
  const headings = input.headings ?? [];
  const units = input.units ?? [];
  assertHeadings(source, headings);
  assertUnits(source, units);
  assertNoOverlap(headings, units);

  const { counter, budget, unitJoiner, normalize } = options;
  const joinerCost = unitJoiner.length > 0 ? countTokens(counter, unitJoiner, 'the unit joiner') : 0;
  const chunks: ContextChunk[] = [];

  for (const section of groupBySection(units, headings)) {
    const fitted = fitPrefix(section.titles, options);
    const bodyBudget = budget - fitted.tokens;

    let cursor = 0;
    while (cursor < section.units.length) {
      // Fill optimistically using per unit costs, then correct against the
      // assembled string. The additive pass exists only to avoid measuring
      // the whole chunk once per candidate unit.
      let take = 0;
      let running = 0;
      while (cursor + take < section.units.length) {
        const unit = section.units[cursor + take];
        if (unit === undefined) break;
        const cost =
          countTokens(counter, source.slice(unit.start, unit.end), `units[${cursor + take}]`) +
          (take > 0 ? joinerCost : 0);
        if (take > 0 && running + cost > bodyBudget) break;
        running += cost;
        take += 1;
        if (running > bodyBudget) break;
      }

      let assembled = assemble(source, fitted.prefix, section.units.slice(cursor, cursor + take), unitJoiner);
      let total = countTokens(counter, assembled.embedText, 'the assembled chunk');
      while (total > budget && take > 1) {
        take -= 1;
        assembled = assemble(source, fitted.prefix, section.units.slice(cursor, cursor + take), unitJoiner);
        total = countTokens(counter, assembled.embedText, 'the assembled chunk');
      }

      if (total > budget) {
        const unit = section.units[cursor];
        const span = unit === undefined ? 'unknown' : `[${unit.start}, ${unit.end})`;
        throw new ContextPrefixError(
          `A single unit at ${span} costs ${total} tokens once the ${fitted.tokens} token breadcrumb is added, over the budget of ${budget}. Units are indivisible here, so there is nothing left to shed and returning it anyway would hand the embedding model a string it truncates from the end, dropping the tail of your text while keeping the breadcrumb. Split this unit upstream, raise budget, or lower maxPrefixTokens so the breadcrumb takes less room.`,
          'unitTooLarge',
        );
      }

      const first = assembled.spans[0];
      const last = assembled.spans[assembled.spans.length - 1];
      chunks.push({
        index: chunks.length,
        sectionId: section.sectionId,
        embedText: assembled.embedText,
        prefix: fitted.prefix,
        body: assembled.body,
        trail: fitted.kept,
        droppedTrail: fitted.dropped,
        spans: assembled.spans,
        span: {
          start: first === undefined ? 0 : first.start,
          end: last === undefined ? 0 : last.end,
        },
        pieces: assembled.pieces,
        tokens: {
          prefix: fitted.tokens,
          body: countTokens(counter, assembled.body, 'the chunk body'),
          total,
        },
        bodyHash: hashBody(assembled.body, normalize),
        embedHash: hashEmbed(assembled.embedText),
      });

      cursor += take;
    }
  }

  return chunks;
}

/**
 * Map an offset in `embedText` back to an offset in the source.
 *
 * Returns null when the offset lands in text this module invented. The
 * tempting alternative is `chunk.span.start + offset`, which is off by the
 * length of the breadcrumb for every character of the body and returns a
 * confidently wrong number for every character of the breadcrumb itself.
 */
export function mapEmbedOffset(chunk: ContextChunk, offset: number): number | null {
  if (!Number.isInteger(offset) || offset < 0 || offset >= chunk.embedText.length) {
    throw badInput(
      `Offset ${String(offset)} is outside the embedded text of chunk ${chunk.index}, which has length ${chunk.embedText.length}. Offsets are indexes into embedText, not into the source and not into the body.`,
    );
  }
  for (const piece of chunk.pieces) {
    if (offset >= piece.embedStart && offset < piece.embedEnd) {
      if (piece.sourceStart === null) return null;
      return piece.sourceStart + (offset - piece.embedStart);
    }
  }
  return null;
}

/**
 * Map a range of `embedText` to the source ranges it covers.
 *
 * A range that crosses a unit boundary yields more than one span, because
 * the units on either side need not be adjacent in the source. Synthetic
 * text contributes nothing, so quoting across the breadcrumb into the body
 * highlights only the body.
 */
export function mapEmbedRange(chunk: ContextChunk, start: number, end: number): SourceSpan[] {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > chunk.embedText.length) {
    throw badInput(
      `The range [${String(start)}, ${String(end)}) is outside the embedded text of chunk ${chunk.index}, which has length ${chunk.embedText.length}. Both offsets are indexes into embedText.`,
    );
  }
  if (end < start) {
    throw badInput(`The range [${start}, ${end}) ends before it begins. Pass start first.`);
  }

  const spans: SourceSpan[] = [];
  for (const piece of chunk.pieces) {
    if (piece.sourceStart === null) continue;
    const from = Math.max(start, piece.embedStart);
    const to = Math.min(end, piece.embedEnd);
    if (to <= from) continue;
    const span = {
      start: piece.sourceStart + (from - piece.embedStart),
      end: piece.sourceStart + (to - piece.embedStart),
    };
    const previous = spans[spans.length - 1];
    if (previous !== undefined && previous.end === span.start) previous.end = span.end;
    else spans.push(span);
  }
  return spans;
}
