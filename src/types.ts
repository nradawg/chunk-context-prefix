/**
 * Shared types, the error type, and option resolution.
 *
 * The token counter is required and has no default. A breadcrumb is charged
 * against the same budget as the body it labels, so a wrong count does not
 * produce a slightly wrong chunk, it produces a chunk the embedding endpoint
 * truncates. Truncation happens at the end of the string, and the end of the
 * string is where the body lives, so the text that gets silently dropped is
 * exactly the text you wanted indexed. The breadcrumb survives. A four
 * characters per token estimate is close enough for English prose and wrong
 * by more than a factor of three for CJK, which is the difference between a
 * chunk that fits and a chunk whose last paragraph never made it into the
 * index.
 */

export type ErrorCode =
  | 'badConfig'
  | 'badInput'
  | 'overlap'
  | 'prefixTooLarge'
  | 'unitTooLarge'
  | 'badCount';

export class ContextPrefixError extends Error {
  constructor(
    message: string,
    readonly code: ErrorCode,
  ) {
    super(message);
    this.name = 'ContextPrefixError';
  }
}

/** A half open range `[start, end)` of the original source string. */
export interface SourceSpan {
  start: number;
  end: number;
}

/**
 * A heading found in the source.
 *
 * `start` and `end` cover the heading markup itself so that the builder can
 * prove no body unit also contains it. If a unit contained the heading text,
 * the breadcrumb would repeat text already present in the body and both
 * copies would be charged against the budget.
 */
export interface HeadingMark {
  /** Nesting depth, one based. `# Title` is level 1. */
  level: number;
  /** Title text with the markup removed. Must not be empty. */
  text: string;
  start: number;
  end: number;
}

/** One indivisible piece of body text, addressed by source offsets only. */
export interface Unit {
  start: number;
  end: number;
}

/**
 * One contiguous run of the embedded text and where it came from.
 *
 * `sourceStart` is null for text this module invented: the breadcrumb prefix
 * and the joiners between units. Synthetic text has no source position, and
 * pretending it does is what makes a citation highlight the wrong sentence.
 */
export interface ChunkPiece {
  embedStart: number;
  embedEnd: number;
  sourceStart: number | null;
}

export interface TokenBreakdown {
  prefix: number;
  body: number;
  /**
   * Measured on the assembled string, not `prefix + body`. Tokenizers merge
   * across the seam between the breadcrumb and the first word of the body,
   * so the sum of the parts is an estimate and this number is the fact. The
   * budget is enforced against this one.
   */
  total: number;
}

export interface ContextChunk {
  /** Position in the returned array. */
  index: number;
  /**
   * Increments once per heading applied, so two sections with identical
   * titles are still different sections. Chunks never straddle a change.
   */
  sectionId: number;
  /** Exactly what you send to the embedding model. */
  embedText: string;
  /** The breadcrumb, including its trailing joiner. Empty when there is none. */
  prefix: string;
  /** `embedText` with the prefix removed. Every character of it came from the source. */
  body: string;
  /** Titles present in the prefix, outermost first. */
  trail: string[];
  /** Titles removed to respect `maxPrefixTokens` or `maxTrailDepth`, outermost first. */
  droppedTrail: string[];
  /** One span per contributing unit. These are the ranges a citation may highlight. */
  spans: SourceSpan[];
  /**
   * The envelope from the first unit start to the last unit end. It may cover
   * source text that is not in this chunk, because units are not required to
   * be adjacent. Highlight `spans`, not this.
   */
  span: SourceSpan;
  /** Full cover of `embedText`, source backed and synthetic runs alike. */
  pieces: ChunkPiece[];
  tokens: TokenBreakdown;
  /** SHA-256 over the normalized body alone. Equal bodies collide, on purpose. */
  bodyHash: string;
  /** SHA-256 over the exact embedded string. Changes when the breadcrumb changes. */
  embedHash: string;
}

/** Counts tokens for an arbitrary string. Injected, so tests are exact. */
export type TokenCounter = (text: string) => number;

export interface PrefixOptions {
  /** Token ceiling for the whole embedded string, breadcrumb included. */
  budget: number;
  /** Required. There is no default, deliberately. */
  counter: TokenCounter;
  /**
   * Ceiling for the breadcrumb alone. Defaults to half the budget. A chunk
   * that is mostly breadcrumb retrieves on the heading rather than on its
   * content, which quietly turns every section into a near duplicate.
   */
  maxPrefixTokens?: number;
  /** What to do when the full trail exceeds `maxPrefixTokens`. Default `shrink`. */
  onPrefixOverflow?: 'shrink' | 'error';
  /** Placed between titles. Default `' > '`. */
  separator?: string;
  /** Placed between the breadcrumb and the body. Default `'\n\n'`. */
  joiner?: string;
  /** Placed between units inside one chunk. Default `'\n\n'`. */
  unitJoiner?: string;
  /** Keep at most this many titles, counting inward from the deepest. */
  maxTrailDepth?: number;
  /** Applied before hashing the body for dedup. Default collapses whitespace. */
  normalize?: (text: string) => string;
}

export interface BuildInput extends PrefixOptions {
  source: string;
  /** Body ranges, sorted, non overlapping, non empty. */
  units: Unit[];
  /** Heading marks, sorted, non overlapping, not overlapping any unit. */
  headings: HeadingMark[];
}

export interface ResolvedOptions {
  budget: number;
  counter: TokenCounter;
  maxPrefixTokens: number;
  onPrefixOverflow: 'shrink' | 'error';
  separator: string;
  joiner: string;
  unitJoiner: string;
  maxTrailDepth: number;
  normalize: (text: string) => string;
}

/**
 * Collapse runs of whitespace and normalize the Unicode form.
 *
 * Dedup is about "the same paragraph appeared twice", and a paragraph that
 * got rewrapped at a different column is still the same paragraph. NFC
 * matters because a title pasted from macOS may carry decomposed accents
 * that render identically and hash differently.
 */
export function defaultNormalize(text: string): string {
  return text.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

function badConfig(message: string): ContextPrefixError {
  return new ContextPrefixError(message, 'badConfig');
}

export function resolveOptions(options: PrefixOptions): ResolvedOptions {
  if (options === null || typeof options !== 'object') {
    throw badConfig(
      'Options must be an object carrying at least a budget and a counter. Without them there is no way to know how much room the breadcrumb is allowed to take, and the module will not pick a number for you.',
    );
  }

  const { budget } = options;
  if (!Number.isInteger(budget) || budget <= 0) {
    throw badConfig(
      `budget must be a positive integer, got ${String(budget)}. The budget is the token ceiling for the whole embedded string, breadcrumb included, so a value of zero or less leaves no room for any text at all. Pass the same per input limit your embedding model enforces.`,
    );
  }

  if (typeof options.counter !== 'function') {
    throw badConfig(
      'counter is required and must be a function from a string to a token count. There is no default because a character based estimate is roughly right for English and wrong by a factor of three or more elsewhere, and the cost of being wrong here is a chunk whose body gets truncated away while its breadcrumb survives. Pass your embedding provider tokenizer.',
    );
  }

  const maxPrefixTokens =
    options.maxPrefixTokens === undefined ? Math.floor(budget / 2) : options.maxPrefixTokens;
  if (!Number.isInteger(maxPrefixTokens) || maxPrefixTokens < 0) {
    throw badConfig(
      `maxPrefixTokens must be a non negative integer, got ${String(options.maxPrefixTokens)}. It caps how much of the budget the breadcrumb may consume. Leave it unset to allow half the budget.`,
    );
  }
  if (maxPrefixTokens >= budget) {
    throw badConfig(
      `maxPrefixTokens (${maxPrefixTokens}) must be smaller than budget (${budget}). If the breadcrumb is allowed to fill the budget then a chunk can consist of a heading trail and no body, which indexes a label instead of the text it labels. Lower maxPrefixTokens or raise budget.`,
    );
  }

  const onPrefixOverflow = options.onPrefixOverflow ?? 'shrink';
  if (onPrefixOverflow !== 'shrink' && onPrefixOverflow !== 'error') {
    throw badConfig(
      `onPrefixOverflow must be "shrink" or "error", got ${JSON.stringify(options.onPrefixOverflow)}. Use "shrink" to drop outer ancestors until the breadcrumb fits, or "error" to be told about the document instead of quietly getting a shorter trail.`,
    );
  }

  const separator = options.separator ?? ' > ';
  const joiner = options.joiner ?? '\n\n';
  const unitJoiner = options.unitJoiner ?? '\n\n';
  for (const [name, value] of [
    ['separator', separator],
    ['joiner', joiner],
    ['unitJoiner', unitJoiner],
  ] as const) {
    if (typeof value !== 'string') {
      throw badConfig(
        `${name} must be a string, got ${typeof value}. It is concatenated into the embedded text and its length is used to map offsets back to the source, so a non string would corrupt every citation this chunk produces.`,
      );
    }
  }

  const maxTrailDepth = options.maxTrailDepth ?? Number.POSITIVE_INFINITY;
  if (maxTrailDepth !== Number.POSITIVE_INFINITY) {
    if (!Number.isInteger(maxTrailDepth) || maxTrailDepth < 0) {
      throw badConfig(
        `maxTrailDepth must be a non negative integer when set, got ${String(options.maxTrailDepth)}. It keeps at most that many titles counting inward from the deepest heading. Leave it unset for no cap.`,
      );
    }
  }

  const normalize = options.normalize ?? defaultNormalize;
  if (typeof normalize !== 'function') {
    throw badConfig(
      `normalize must be a function from a string to a string, got ${typeof options.normalize}. It runs over the body before the dedup hash is taken, so anything else would make bodyHash meaningless.`,
    );
  }

  return {
    budget,
    counter: options.counter,
    maxPrefixTokens,
    onPrefixOverflow,
    separator,
    joiner,
    unitJoiner,
    maxTrailDepth,
    normalize,
  };
}

/**
 * Count tokens and refuse anything that would poison a comparison.
 *
 * A counter that returns NaN is the dangerous case: every `cost > budget`
 * test evaluates to false, so nothing is ever shed, the budget is never
 * enforced, and the failure surfaces as a rejected request from the
 * embedding provider rather than as a local error.
 */
export function countTokens(counter: TokenCounter, text: string, label: string): number {
  const count = counter(text);
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
    throw new ContextPrefixError(
      `The counter returned ${String(count)} for ${label}. A token count must be a finite non negative number: NaN makes every budget comparison false, so nothing is ever evicted and the overflow shows up as a rejected request instead of an error here. Fix the counter or wrap it so it throws on inputs it cannot handle.`,
      'badCount',
    );
  }
  return count;
}
