# chunk-context-prefix

Attach a heading breadcrumb to every chunk without breaking the embedding budget, the source offsets, or the dedup hash.

```ts
import { chunkMarkdown, mapEmbedRange } from 'chunk-context-prefix';

const chunks = chunkMarkdown(markdown, {
  budget: 512,               // tokens for the whole embedded string
  counter: providerTokenizer, // required, see below
  maxPrefixTokens: 64,
});

for (const chunk of chunks) {
  chunk.embedText;  // "Guide > Install > Flags\n\nUse the verbose flag for more output."
  chunk.trail;      // ['Guide', 'Install', 'Flags']
  chunk.spans;      // [{ start: 412, end: 449 }]  body only, safe to highlight
  chunk.tokens;     // { prefix: 9, body: 8, total: 17 }
  chunk.bodyHash;   // dedup key: the body alone
  chunk.embedHash;  // cache key: the exact string you sent for embedding
}
```

## One string concatenation, four broken invariants

Adding the breadcrumb is `prefix + body`. It is the right idea: a paragraph reading "set it to false" retrieves badly on its own and retrieves well once it says which section it came from. The cost is that four things which used to agree now quietly disagree, and none of them throws.

## The budget is spent before the body is packed

Pack the body up to the limit and prepend the breadcrumb afterwards and every chunk is over by exactly the size of the breadcrumb. Nothing reports it. The packer measured a string it did not send, and the provider truncates the string it did receive. Truncation takes from the end, the end is where the body lives, so the text deleted from your index is the text you were indexing. The breadcrumb survives in full.

Here the trail is rendered and measured first, the body is packed against what is left, and then the assembled string is measured again:

```ts
chunkMarkdown('# ABC\n\np1p1p1\n\np2p2p2\n', { budget: 16, counter: (t) => t.length });
// two chunks of 11, not one chunk of 19
```

The second measurement is not paranoia. Tokenizers merge across the seam between the breadcrumb and the first word of the body, so `count(prefix) + count(body)` is an estimate and `count(prefix + body)` is the fact. `tokens.total` is always the second one, and it is what the budget is enforced against. When the assembled string comes in over budget, the last unit is shed and the chunk is measured again. When a single unit cannot fit even alone, the module throws instead of returning something it knows the provider will cut.

Shrinking drops ancestors from the outside in, because the deepest heading is the one that actually describes the text. Titles are never truncated mid word: a breadcrumb reading "Config" when the section is "Configuration Rollback" is a wrong label rather than a short one. Everything dropped comes back in `droppedTrail`, so `[...droppedTrail, ...trail]` is always the full stack.

## The breadcrumb is not in the document

The chunk text is now partly synthetic. Keep one `start` offset for it and every citation lands `prefix.length` characters early: the model quotes a sentence, your UI highlights the one before it. Offsets that fall inside the breadcrumb are worse, because they resolve to source text that has nothing to do with the breadcrumb and the result looks plausible enough to ship.

So a chunk carries a piece table rather than a single offset, and offsets into invented text map to `null` rather than to a number:

```ts
const at = chunk.embedText.indexOf('verbose');
mapEmbedRange(chunk, at, at + 7);   // [{ start: 431, end: 438 }]
mapEmbedOffset(chunk, 0);           // null, that character is in the breadcrumb
```

`spans` holds one range per contributing unit and those are the ranges a citation may highlight. `span` is the envelope from the first unit start to the last unit end, and it can cover source text that is not in the chunk, because units inside a section are not required to be adjacent. Highlight `spans`.

Body text is never accepted from the caller. It is sliced out of `source` using the offsets, which is why a chunk's text and its span cannot drift apart: there is only one copy of the string.

## `stack[level] = title` leaves the previous section behind

The heading stack is where the wrong implementation is shortest. Walk a document that goes H1 "Guide", H3 "Flags", H2 "Install". Writing the title into slot 2 leaves slot 3 holding "Flags", so every paragraph under "Install" is labelled `Guide > Install > Flags`. The breadcrumb names a section the text is not in. The embedding drifts toward that section, retrieval hands install instructions to a question about flags, and nothing downstream can detect it, because by then a stale title is indistinguishable from a real one.

Opening a heading at level L closes every open heading at level L or deeper. That is the whole fix, and it also gets right the case the array version gets right by accident (a sibling at the same level replaces its predecessor) and the case it gets wrong silently (a document that skips a level on the way down keeps the gap, so `H1 > H4` stays two entries rather than being padded out to four).

Chunks never straddle a heading. A section boundary is tracked by an id that advances on every heading applied, not by comparing rendered breadcrumbs, so two sections that happen to share a title stay two sections. Merging them would produce a chunk whose breadcrumb is correct for half of its text.

## Two hashes, because there are two questions

One digest over the embedded text answers neither question, and it fails in opposite directions at the same time.

Dedup asks whether this is text you already indexed. The same boilerplate paragraph repeated under twelve headings is one paragraph, but its twelve breadcrumbs differ, so a digest over the embedded string makes all twelve unique and the dedup pass reports nothing duplicated on a corpus that is mostly duplicates. `bodyHash` covers the normalized body and nothing else, so those twelve collide on purpose.

Cache invalidation asks whether the stored vector is still the vector for this input. Retitling a section changes the input, because the breadcrumb is part of what you send. Key the cache on the body and the retitled section serves the vector computed under its old name forever, since nothing downstream ever looks at that heading again. `embedHash` covers the exact string that went to the embedding model.

```ts
a.bodyHash === b.bodyHash    // same paragraph, different sections
a.embedHash !== b.embedHash  // different strings were embedded
```

The two are domain separated, so a body digest can never collide with the embed digest of some other string. `dedupeByBody` uses the first one.

## The counter is required, and that is deliberate

There is no default and no built in estimate. Four characters per token is roughly right for English and wrong by more than a factor of three elsewhere, and the cost of being wrong here is not a slightly misjudged chunk. It is a chunk whose tail is silently cut off by the provider while its breadcrumb arrives intact. A counter that returns `NaN` is caught for the same reason: every `cost > budget` comparison would come out false, so nothing would ever be shed and the failure would surface as a rejected request rather than as an error you can see.

Ambiguous input is refused rather than resolved. A heading that sits inside a body unit would be embedded twice, once as a label and once as text, and there is no way to tell which side of it you meant the text to belong to. An empty title renders as a gap, so `Guide`, ``, `Flags` reads as `Guide > Flags` and claims a parent relationship that does not exist. Overlapping units would give one sentence two different source spans. All three throw, with a message that says what to do about it.

## Known limitations

**The Markdown scanner is a scanner, not a parser.** It understands ATX headings, setext headings, fenced code, and YAML front matter. Lists, tables, block quotes, HTML blocks, and indented code are ordinary text and get split at blank lines like everything else. When structure matters, produce your own units and call `buildContextChunks`.

**Setext detection follows CommonMark**, so a line of dashes directly under a paragraph is an H2 and not a horizontal rule. A document that uses `---` as a visual separator immediately after a line of text gets a heading it did not intend.

**A chunk never spans a section.** A document of one line sections produces one chunk per line. Merging them means deciding which breadcrumb the merged text carries, and this module will not decide that for you.

**Units are partitioned, not windowed.** There is no overlap or stride option, so a sentence that straddles a chunk boundary is split rather than duplicated into both.

**Token accounting covers the string you embed and nothing else.** If your provider prepends an instruction or a task prefix of its own, subtract it from `budget` yourself.

**The default normalizer collapses whitespace before hashing the body**, so two code blocks differing only in indentation dedupe as identical. Pass `normalize: (text) => text` when whitespace is load bearing.

**Offsets are UTF-16 code unit indexes**, the same units `String.prototype.slice` uses. If your renderer counts codepoints or grapheme clusters, convert before highlighting.

**`bodyHash` is a dedup key, not a security boundary.** It is SHA-256 over normalized text and nothing here defends against a chosen collision.

## Test

```bash
npm install
npm test   # 113 tests: budgeting, offset mapping, heading stacks, hashing, scanning, refusals
```

## License

MIT
