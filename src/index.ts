/**
 * chunk-context-prefix: attach heading breadcrumbs to chunks without
 * breaking the embedding budget, the source offsets, or the dedup hash.
 *
 * Prepending "Guide > Install > Flags" to a chunk is one string
 * concatenation and it costs you four things at once, none of which throws:
 *
 *   THE BUDGET. Packed to the limit, then prefixed. The chunk is now over
 *   by the size of the breadcrumb, the provider truncates from the end, and
 *   the text deleted is the body you wanted indexed.
 *
 *   THE OFFSETS. The breadcrumb is not in the source document. Fold it into
 *   the chunk text while keeping one start offset and every citation lands
 *   `prefix.length` characters early, highlighting a sentence the model
 *   never quoted.
 *
 *   THE TRAIL. `stack[level] = title` never clears deeper levels, so an H3
 *   from the previous section sits under the new H2 and labels text that is
 *   nowhere near it.
 *
 *   THE HASHES. One digest taken over the embedded text makes identical
 *   paragraphs look distinct, because their breadcrumbs differ, while a
 *   retitled section keeps its old cached vector, because its body did not.
 *
 * Each of those is handled where it arises: the budget and the offsets and
 * the hashes in `chunks.ts`, the trail in `headings.ts`.
 */

export {
  ContextPrefixError,
  defaultNormalize,
  type BuildInput,
  type ChunkPiece,
  type ContextChunk,
  type ErrorCode,
  type HeadingMark,
  type PrefixOptions,
  type SourceSpan,
  type TokenBreakdown,
  type TokenCounter,
  type Unit,
} from './types.js';

export { HeadingTrail, renderPrefix, scanMarkdownHeadings, splitBodyUnits } from './headings.js';

export { buildContextChunks, mapEmbedOffset, mapEmbedRange } from './chunks.js';

import { buildContextChunks } from './chunks.js';
import { scanMarkdownHeadings, splitBodyUnits } from './headings.js';
import { ContextPrefixError, type ContextChunk, type PrefixOptions } from './types.js';

/**
 * Scan Markdown headings, split the rest into paragraphs, and build chunks.
 *
 * A convenience over `buildContextChunks` for the common case. Anything
 * structural (tables you want kept whole, list items you want split apart)
 * wants its own splitter and the lower level entry point.
 */
export function chunkMarkdown(source: string, options: PrefixOptions): ContextChunk[] {
  if (typeof source !== 'string') {
    throw new ContextPrefixError(
      `chunkMarkdown needs the document as a string, got ${typeof source}. Every offset it returns is an index into that exact string, so it has to be the one you keep for rendering citations later.`,
      'badInput',
    );
  }
  const headings = scanMarkdownHeadings(source);
  return buildContextChunks({ ...options, source, headings, units: splitBodyUnits(source, headings) });
}

export interface DedupeResult {
  /** First occurrence of each distinct body, in input order. */
  kept: ContextChunk[];
  /** Later chunks whose body matched one already kept. */
  dropped: ContextChunk[];
}

/**
 * Drop chunks whose body duplicates an earlier one.
 *
 * Keyed on `bodyHash`, which is the whole point of that field existing
 * separately. A shared licence notice or navigation blurb repeated under
 * every heading in a manual is one piece of text that happens to appear in
 * many places, and keying this on the embedded string would call each copy
 * unique because each copy carries a different breadcrumb.
 */
export function dedupeByBody(chunks: ContextChunk[]): DedupeResult {
  if (!Array.isArray(chunks)) {
    throw new ContextPrefixError(
      `dedupeByBody needs an array of chunks, got ${typeof chunks}.`,
      'badInput',
    );
  }
  const seen = new Set<string>();
  const kept: ContextChunk[] = [];
  const dropped: ContextChunk[] = [];
  for (const chunk of chunks) {
    if (chunk === null || typeof chunk !== 'object' || typeof chunk.bodyHash !== 'string') {
      throw new ContextPrefixError(
        'dedupeByBody was given something that is not a chunk from buildContextChunks. It compares the bodyHash field, which is a digest of the body alone and not of the embedded text, so a hand rolled object without it cannot be deduplicated correctly.',
        'badInput',
      );
    }
    if (seen.has(chunk.bodyHash)) dropped.push(chunk);
    else {
      seen.add(chunk.bodyHash);
      kept.push(chunk);
    }
  }
  return { kept, dropped };
}
