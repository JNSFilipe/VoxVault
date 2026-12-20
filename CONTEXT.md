# CONTEXT - Local TTS Reader

Architecture map and vocabulary. Read this before changing anything structural.
Rules and gates live in `AGENTS.md`; the contract lives in `srs.md`.

---

## The one-paragraph version

A note's raw markdown is stripped into speakable text that remembers where every
character came from. That text is split into chunks, each chunk is handed to a speech
engine, and the audio that comes back is played while the word currently being spoken
is highlighted in the editor. The mapping from spoken character back to markdown offset
is what makes highlighting possible, and it is the load-bearing idea in the codebase.

---

## Vocabulary

| Term | Meaning |
|---|---|
| **chunk** | One sentence of the queue. `SpeechChunk` in `src/audio/types.ts`. |
| **passage** | One utterance handed to the engine: consecutive sentences of a paragraph joined up to `GROUP_CHARS` (`Unit` in `player.ts`, planned by `planUnits`). |
| **kept audio** | The WAV of a passage, stored by `AudioCache` under a hash of model, voice and text, so it plays again without synthesis on any weights build or device (ADRs 0042, 0043). |
| **source offset** | A character position in the note's **raw markdown**, not in the spoken text. |
| **`sourceIndex`** | Per-character array on a chunk: `sourceIndex[i]` is the raw offset that produced `text[i]`. Survives stripping. |
| **engine** | A speech backend implementing `SpeechEngine`. Kokoro is the only one (ADR 0042); `CachedEngine` wraps it with kept audio, and every read speaks through that. |
| **`SegmenterSource`** | Where `Intl.Segmenter` instances come from. Injected, so the no-segmenter path is a value (`noSegmenters`) rather than a deleted global. `src/text/segment.ts`. |
| **legacy boundary** | A sentence boundary the old ASCII regex found. Only these may be erased by `mergeShort`; an ICU-only one must survive or CJK folds back into one chunk. |
| **weights build** | A quantisation of the Kokoro model: `gpu` (fp32), `fast` (q4f16), `small` (q8). |
| **backend plan** | The ordered list of (device, weights) attempts Kokoro will make, with a WASM tail as fallback. |

Spec vocabulary differs from the code: `srs.md` says `TTSBackend` / `TTSVoice` /
`SpeechSegment`, the code says `SpeechEngine` / `VoiceInfo` / `SpeechChunk`. They are approximate, not exact, synonyms. All four of
`id`, `sequence`, `blockType` and `filePath` now exist on `SpeechChunk`; what still
differs is shape. `SpeechSegment` nests the location as `source: { filePath, from, to }`
(srs.md, R-M11 Source Mapping, the conceptual `SpeechSegment` shape) where `SpeechChunk` flattens it to a `filePath` plus flat
`sourceStart`/`sourceEnd` (`src/audio/types.ts:139-152`).

---

## Pipeline

```
note markdown
      │
      ▼
extract.ts ──────────► SpeechChunk[]   text + sourceIndex + sourceStart/End
      │                                 (block scan, then per-character inline scan,
      │                                  plus one forward lookahead for code spans)
      │   └─► segment.ts ───► sentence boundaries (ICU ∪ regex), grapheme
      │                       boundaries for the hard split, word boundaries
      ▼
Player ──────────────► plans passages (planUnits), synthesises ahead, plays, advances, emits events
      │
      ├─► CachedEngine.synthesize() ──► SynthResult: WAV + word timings
      │        kept passage ──► AudioCache (vault folder) ──► timings rebuilt from the chunk read now
      │        otherwise    ──► KokoroEngine ──► worker ──► audio, kept for next time
      │
      ├─► words.ts ────────────► WordTiming[]  offsets + ms, apportioned by syllables
      │
      ├─► emits "chunk" ───────► main.ts ──► highlight.ts ──► sentence decoration + viewport scroll
      └─► emits "word" ────────► main.ts ──► highlight.ts ──► word decoration, over it
                                          └─► readingHighlight.ts ──► the same two layers in Reading view (ADR 0044)
```

---

## Layout

```
src/
├── main.ts                     plugin entry: commands, wiring, notices, prewarm
├── diagnostics.ts              trace() / reportError() - metadata only, never text
├── settings/index.ts           Settings type, defaults, normaliseSettings()
├── settings/data.ts            data.json container: version (v2), v0 and v1 migrations, save round trip
├── settings/positionThrottle.ts leading/trailing position saves, injected timers and queue-path guard (NRL-51)
├── settings/vaultEvents.ts     rename/delete orchestration behind a narrow port, obsidian-free (NRL-58)
├── settings/saveQueue.ts       single-flight coalescing saveData queue, obsidian-free (NRL-58)
├── text/extract.ts             markdown → SpeechChunk[] with source offsets; two
│                               confirmed carries plus one document scalar (ADR 0025)
├── text/obsidianBlocks.ts      transcription of the block tokenizers Obsidian bundles (remark-parse 8 and friends), with notices
├── text/segment.ts             sentence/grapheme/word boundaries, injected SegmenterSource, pure (ADR 0009)
├── audio/
│   ├── types.ts                SpeechEngine, SynthResult, SpeechChunk, VoiceInfo
│   ├── player.ts               the single playback controller; planUnits() splits a queue into passages
│   ├── audioCache.ts           AudioCache (kept passages in a vault folder) and CachedEngine (ADR 0042)
│   ├── sha256.ts               pure-JS SHA-256 for kept-audio keys (no crypto.subtle: mobile WebViews may lack it)
│   ├── pregenerate.ts          "Generate audio": synthesise and keep every planned passage of a note
│   ├── voiceChoice.ts          which voice to use when the stored one is not an exact match; never swaps silently
│   ├── clip.ts                 clipChunksToSelection(): narrows a queue to a selection by scanning sourceIndex (NRL-57)
│   ├── words.ts                word spans and timing apportionment
│   ├── wav.ts                  WAV parsing / duration
│   └── emitter.ts              tiny typed event emitter, isolates listener throws
├── engines/
│   └── onnx/
│       ├── kokoro.ts           engine, weights table, GPU probe, backend plan
│       ├── runtime.ts          bundled ORT runtime: lazy gzip inflate, digest check, blob URL (ADR 0028)
│       ├── kokoro.worker.ts    the worker: transformers.js + ORT, network-refusing
│       └── browser-environment.ts  hides Node from transformers.js
└── ui/
    ├── settingsTab.ts          the Local TTS panel: Get started, This note, Voice, then collapsible groups
    ├── settingsView.ts         the panel as a left-sidebar view, plus the settings-dialog pointer to it
    ├── voiceLibrary.ts         modal listing every Kokoro voice: filter, listen, download, remove, choose
    ├── downloads.ts            DownloadManager: model/voice downloads and removals, owned by the plugin
    ├── controlBar.ts           transport controls
    ├── controlBarCss.ts        the names controlBar.ts and styles.css must agree on, pure
    ├── highlight.ts             two CodeMirror StateFields (sentence, word) + highlightPlan (ADR 0020) + viewport scroll on the chunk event (ADR 0022) + shouldHighlightLeaf gating both on active-leaf-change (NRL-89)
    ├── highlightColour.ts      highlight colour setting -> CSS variable, pure (ADR 0005)
    ├── readingAlign.ts         Reading view: offset to line, spoken-to-rendered word alignment, pure (ADR 0044)
    ├── readingHighlight.ts     Reading view: section registry (post-processor), CSS Custom Highlights, follow scroll
    ├── loadingNotice.ts        dismissal policy for the "Loading X..." Notice, obsidian-free (NRL-65)
    ├── modelStore.ts           model/voice downloads, vault file IO; no runtime path (ADR 0028)
    └── paths.ts                vault path resolution
```

---

## Load-bearing decisions

**Offsets, not search.** Highlighting never looks for the spoken string in the editor.
It carries raw-markdown offsets end to end. This is why `extract.ts` pushes an index
entry for every dropped span, and why a stripping change that forgets to is a silent
corruption rather than a crash. Three consumers turn a raw offset into a position in
spoken text, not one: the highlight, the stored-position resume, and since NRL-57 the
selection clip in `audio/clip.ts`. All three must **read** `sourceIndex` to find that
position. The clip is the one that got it wrong, by subtracting `chunk.sourceStart`
from the selection's `from`, which assumes one raw character produced one spoken
character. Stripping is exactly what makes that false, so the paragraph above was
already true when the defect was written under it: say "read the index" rather than
"carry offsets", because arithmetic on an offset also looks like carrying one.

**Lines are scanned one at a time, with three deliberate cross-line facts, and the loop
is a two-pass.** `cleanLine` sees a single source line and nothing else, which is why the
same `%%` can be a comment on one line and literal text on another. Two of the three are
constructs CommonMark lets cross a soft line break: an inline code span, and an image or
link label. **The third is not shaped like them and must not be filed with them**: it is a
whole-document scalar, `lastHtmlCloser`, read once before the first pass, and it adds no
pass (NRL-74, ADR 0025). See below.

For a code span, `Cleaned.openCode` reports the length of a backtick run left open and
`extractChunks` only carries it forward once `codeSpanClosesLater` has found a run of the
same length on a later line of the same paragraph. The confirmation is not an optimisation.
An unmatched run is literal text, so carrying it blindly would stop the next line's `%%`
being recognised as a block opener and would speak text the author hid, which is the one
direction ADR 0006 exists to prevent.

**The per-line loop cleans a paragraph line twice** (NRL-64, ADR 0006 clause 4 and ADR 0019
clause 3 as amended). The first pass exists only to learn the unmatched run length;
`codeSpanClosesLater` is then called with the identical arguments; and only then is the line
cleaned again, with `cleanLine`'s 6th parameter `outgoingCode` set, so the tail after the
opener goes through the **same region emitter** as a carried-in span. Confirming before
committing the line's output is the whole point: it is what makes the opening line's tail
literal too, and it is why `codeSpanClosesLater` and `interruptsParagraph` could stay
byte-identical while the behaviour changed.

A soft-wrapped image or link label uses the same shape through `bracketClosesLater`
(NRL-63, ADR 0023), which mirrors `codeSpanClosesLater` including its `interruptsParagraph`
stops and adds one requirement of its own: the label's own `]` must be followed by
`(` or `[`, so a shortcut label with no destination is never confirmed and no visible prose
is silenced. The two carries are mutually exclusive on any one line and a code span binds
tighter, so a line opening both arms the code carry only. The label carry is a **partial**
fix: four distinct roots still leave a destination spoken, tracked as NRL-88 and enumerated
in `AGENTS.md`.

**Which `]` is "the label's own" is decided by one shared scan, and the sharing is the
load-bearing part** (NRL-88, ADR 0027). `labelClose(line, from, depth)` tracks bracket
**depth** and is called by `bracketClosesLater` *and* by the block in `cleanLine` that
consumes a carried label. Before it, the confirmation tested the first `]` on the line and
the consumer closed the label at that same `]` unconditionally, without the test - so
teaching only the confirmation to walk past an inner bracket pair measured **strictly worse
than changing nothing**: the destination still leaked and the alt text was silenced too. One
question, one helper.

Depth rather than "skip any `]` that is not a closer" is also measured rather than
preferred: the naive skip lets a shortcut label's own closer be skipped and an unrelated
later `](` adopted, swallowing the prose between. A `]` reached at **depth 0 is ours**, is
tested, and on failure the confirmation returns false - the fail-closed direction ADR 0023
clause 3 takes everywhere. And `labelClose` deliberately **stops counting** at the first
step with no `]` left on the line, so a trailing unmatched `[` is not counted: completing
that accounting newly leaked a destination and moved a pinned fixture, because this
codebase's carry takes the **first** unmatched opener where CommonMark takes the **last**.
The residual depth travels with `openBracket` as `Cleaned.openBracketDepth` and
`cleanLine`'s tenth parameter, cleared by exactly the same paths, because it is part of that
one carry rather than state of its own.

The third cross-line fact is the HTML-comment block rule (NRL-74, ADR 0025), and it is
deliberately a different shape. A `<!--` opens a block only if it begins its line **or**
some later line carries `-->`, and the second term cannot be answered by any line about
itself. `extractChunks` therefore computes ONE scalar, `lastHtmlCloser` - the highest index
of a line containing `-->` - immediately after `source.split("\n")`, and `lastHtmlCloser > n`
answers the question in O(1). It is threaded as a **required** parameter through `cleanLine`,
`opensHiddenComment`, `interruptsParagraph`, `codeSpanClosesLater` and `bracketClosesLater`;
required, so `tsc` names every call site rather than letting one silently keep the old
answer. Three things follow. It is **not** a confirm-then-commit carry - it asks nothing
about the current line, so it is known before pass 1 and is passed identically to all three
passes; do not add a fourth. Its scan runs to **EOF**, not to the end of the paragraph,
deliberately unlike the two carries above, because an HTML comment legitimately spans
blocks. And `interruptsParagraph` is consequently **no longer a pure line predicate**; the
in-file precedent for that is `opensMathBlock`, already document-aware and already called
beside it.

Anything else that needs cross-line state should follow one of those two shapes: a
confirm-then-commit carry when the question is about this line, or a precomputed scalar
when it is about the document. Never a lookahead callback into `cleanLine`.

**The worker is a jail, and the jail has no door.** `kokoro.worker.ts` shims `fetch` to
reject any cross-origin URL and asserts locality on the ORT paths, because both
transformers.js and kokoro-js default to CDN URLs. As of NRL-96 (ADR 0028) the runtime
files themselves are packed into `main.js` by `esbuild.config.mjs` - gzipped, base64'd,
with a SHA-256 of the *plain* bytes compiled in beside each - so there is nothing left for
the jail to guard. The download path ADR 0024 added is gone: it could not be submitted,
because Obsidian's community-plugin guidelines prohibit a plugin installing or updating
its own dependencies at runtime, and a runtime fetched from a release URL is that however
carefully it is verified.

Three things about the pack are load-bearing rather than tidiness. The digest is of the
**plain** bytes and checked **after** decompression, so a decode bug cannot pass
verification by agreeing with itself. Inflation is **per file and lazy**, because a WASM
backend read never touches the 21 MB JSEP payload, which is the one saving that makes this
trade survivable on a phone. And the file list is **not** trimmed per platform, because a
build whose shipped bytes depend on the build machine would make the release
unreproducible and the SLSA attestation meaningless.

**Blob URLs for local code.** Obsidian serves the plugin folder from `app://`, which
cannot be used as a worker origin, so `kokoro.ts` re-wraps both the inlined worker code
and each unpacked runtime file as same-origin blob URLs. The worker code arrives as a
`globalThis.KOKORO_WORKER_CODE` string and the runtime as a lazy `readBundledRuntime()`
call - different mechanisms, same reason.

**Weights live outside the plugin folder** (`<configDir>/local-tts/kokoro`, `.obsidian` by default; `resolveKokoroModelPath` in `src/settings/index.ts`) so a plugin
update does not discard hundreds of megabytes, and out of the file tree so they do not
clutter the vault. Weights are the only thing this plugin downloads, and only on an
explicit click. `paths.ts` still exposes `ortFile()` for one reason: an install upgrading
from ADR 0024 can have real `ort/` files on disk, and `getTotalUsage` counts them so the
usage figure in the settings tab stays true rather than quietly dropping 31 MB. Nothing
reads them.

**One setting key, one option field, no negation.** Each row in the settings tab's
"Content" group writes exactly one `Settings` key, `main.ts` hands that key to the
identically named and identically polarised field on `ExtractOptions`, and every one of
those fields is **required** rather than optional. The shape is deliberate, because the
dead-toggle defect has landed twice in two different disguises: a stored key that
extraction never read at all (`speakImageAlt`, `speakEmbeds` and `skipFrontmatter` until
NRL-21) and one row quietly writing two keys (the old shared "Code" switch). An optional
field with a default is how the first kind hides; a required one makes the compiler name
every call site. Adding an exclusion means a key, a field and a row, not a clever
shared control. The tenth, `skipPatterns`, is a list rather than a switch, and reaches
extraction as source ranges only (`src/text/skipPatterns.ts`, ADR 0041).

**One player, one engine.** `Player` holds the queue, the index and the state. It is
the only thing that decides what is spoken next. The engine does not know about
documents or the editor.

**Passages are planned from the top of the note** (ADR 0042). `planUnits` splits the
queue into passages from its first sentence, so the split depends on the chunks alone,
never on where a read starts. That is what lets kept audio be found: a passage made by
one read, or by "Generate audio", has the same text the next time. A run that starts
inside a planned passage asks the engine `hasAudioFor` that passage; if it is kept, the
whole passage plays from the first word of the requested sentence (`seekFor`), and if
not, a short passage from that sentence is synthesised so speech starts quickly, and the
run is back on the plan at the next planned passage. `main.ts`'s `GROUP_CHARS` is passed
to both the player and `pregenerate`; they must agree.

**Kept audio is keyed by text, highlighted from now.** `CachedEngine` hashes voice,
weights build and passage text. A hit returns the WAV with a word timeline rebuilt by
`timedResult` from the chunk being read now, so raw-markdown offsets follow the note's
current state even when the passage moved (non-negotiable 8). Two requests for one
passage share one synthesis; a caller whose shared synthesis was aborted by the other
asks again rather than ending its own read. Writes are not awaited by playback; the cache
answers from memory until the file lands.

**Pause holds the element.** Kokoro returns finished audio, so pausing is pausing the
`<audio>` element and resuming continues at the exact sample. A pause before any audio is
sounding (`holdStart`) holds the next passage back until resume. Both of `audio.play()`'s
callbacks in `resume()` re-check the `runToken` captured before the call: a `stop()` or a
fresh `play()` can land in between, and a superseded rejection is swallowed on purpose.

---

## Known structural gaps

These are design-level, not bugs, and they shape any new work:

- `Player` is a **chunk-queue player, not a reading session**. It knows its file path
  and hands it out (`getFilePath()`, `getChunk()`), which is what lets `main.ts` record
  a position against the note it is actually reading rather than whichever note is in
  front. What it still does not hold is a document, a revision or a vault handle.
  `readActiveNote()` extracts `current.source` and looks up the saved position using
  that same captured `current.filePath`; extracting from the active view is not itself
  a mismatched-key defect. NRL-51 passes that offset to the player. Durable save ordering
  and real-vault resume remain unverified (see `AGENTS.md`, Known state).
- **A stored offset is resolved by `Player`, not by the caller.** `main.ts` passes
  `storedPosition.sourceOffset` straight through as `play()`'s `startAtSource`; it does not
  pre-resolve it to a chunk. This is not tidiness, it is the whole of R-M12's nearest-valid
  rule. `Player.play` matches on `sourceEnd > off`, so an offset sitting in a span nothing was
  spoken from - a skipped code block, a skipped table - resolves forward to the chunk after
  it, and an offset past the end falls back to the last chunk. A caller that requires
  `sourceStart <= off < sourceEnd` first cannot express either case: it finds no chunk, passes
  -1, and `-1` means "the top of the note". That is how a reading position from inside a code
  block silently restarted the note, and it is why the pre-filter is gone rather than patched.
  The empty-queue guard in `play()` is what makes the `chunks.length - 1` expression safe, and
  it must stay between the `start` computation and `this.index = start`.
- **The `positions` map is re-keyed on vault rename and pruned on delete, in
  `settings/data.ts`, not in `main.ts`.** `moveReadingPositions` / `dropReadingPositions` are
  pure and obsidian-free, which is what keeps them in the bare-Node suite; main.ts cannot run
  there without a stub. One predicate, `key === path || key.startsWith(path + "/")`, covers
  a file (exact key only) and a folder (the subtree), with no type branch. Both return the
  input *unchanged* when nothing matched, so repeating an already-applied event is a no-op.
  That predicate is `covers`, and since NRL-58 it is **exported and serves two callers**: the
  sweeps here and the playback stop in `settings/vaultEvents.ts`, which is the whole of
  "the same path-boundary-safe relation". The orchestration - stop, then sweep, then save -
  lives in `settings/vaultEvents.ts` behind a narrow port, not in main.ts, for the same
  reason the sweeps live here. `covers(candidate, eventPath)` is **not symmetric and the
  argument order is load-bearing**: the queue's file path is the candidate and the event's
  path is the prefix, so a folder event covers a descendant read while a file event covers
  neither its folder nor a sibling. Reversed, renaming one note would stop a read of every
  sibling under its parent. The stop sits **ahead** of the identity early-out, so a folder
  holding no stored position still stops a descendant read. The queue is not retargeted (its
  `id` hashes `filePath`), so `getFilePath()` keeps answering with the pre-rename name until
  the next `play()` - which is why the comparison is against `oldPath` and why a repeated
  descendant event matches again and calls `stop()` a second time. That is harmless rather
  than merely tolerated: `Player.stop()` ends in `setState("idle")`, which early-returns on
  an unchanged state, and the module is stateless by design so there is nowhere to dedupe.
  **Write ordering is no longer unresolved.** Every durable write goes through
  `settings/saveQueue.ts`, which `saveSettings()` now enqueues instead of calling `saveData`
  directly: single-flight with coalescing, newest wins, one write in flight and one payload
  pending, a replaced payload never written, a rejection reported exactly once and never
  wedging the queue, and no retry of the failed payload. The reversal is not corrected so
  much as made unexpressible, since the second write is not issued until the first settles.
  In-memory container mutation is deliberately **not** serialised, only the write:
  `savePosition` relies on its synchronous mutation so a Stop has recorded its position
  before returning. The residual is `onunload`, which is synchronous and cannot await
  `drain()`, so an unload mid-flight can lose the newest snapshot - unchanged in kind from
  the pre-existing un-awaited `void this.saveSettings()`. Real-vault event sequencing and
  durable resume are still unverified; nothing here was observed in Obsidian.
- **The viewport follows the sentence, and `highlight.ts` is no longer decoration-only**
  (NRL-72, ADR 0022). `applyHighlightLayers` takes a third optional `scrollTo` offset and
  pushes `EditorView.scrollIntoView` onto the effects array it already dispatches, so the
  scroll rides in the **same transaction** as the two decoration effects. A second dispatch
  would reintroduce exactly the one-frame disagreement ADR 0020 exists to prevent. The
  scroll is per **sentence**, not per word: `main.ts`'s `chunk` handler passes
  `chunk.sourceStart` and the word handler passes nothing, so a manual mid-read scroll is
  overridden at most once a sentence. Neither the three clears nor `applySentenceHighlight`
  takes an offset, so ending a reading and flipping a settings toggle both leave the
  viewport alone. **Corrected by NRL-110:** the call passes `{ y: "center" }`, so the
  chunk's start is brought to the editor's vertical centre rather than merely inside the
  box. "No jump when already visible" was CodeMirror's `y: "nearest"` default and is
  **gone** - the `center` arm of `scrollRectIntoView` assigns a vertical movement
  unconditionally, so a chunk event scrolls even when the sentence is already visible. That
  was traded on measurement: under `"nearest"` on a real Android Obsidian the spoken line's
  top sat at 973px of a 997px editor on every chunk from the eleventh onward, flush with the
  bottom edge. Still no arithmetic of ours - only `y` is passed, `x` stays `"nearest"`, and
  no `yMargin` is passed because the `center` arm never reads one. A `coordsAtPos`
  visibility test is still not added, but only because it needs a DOM the bare-Node suite
  cannot build; it no longer "duplicates what `nearest` does", because on this path
  `nearest` does nothing. See ADR 0022's NRL-110 amendment. What
  survives of the old decoration-only guarantee is the cursor, the text selection, the
  focused element and the undo history. What does not is the user's scroll position, by
  design. **Observed on Android, not on desktop:** NRL-110 measured the fraction pinning at
  0.490 post-fix against 0.976 on the baseline in a real Obsidian on a Pixel 9 Pro XL, so
  the geometry is no longer unverified; what is still unknown is whether Obsidian's own
  **desktop** editor extensions intercept the scroll effect, whether Live Preview's folds
  put `sourceStart` at the screen position a plain-text offset implies (all measurement was
  in source mode), and how recentring every chunk **feels**, which nobody has watched.
- **Segmentation is `Intl.Segmenter` unioned with the old regex, not either alone**
  (NRL-28, ADR 0009). `src/text/segment.ts` owns it, pure and dependency-free, and the
  segmenters arrive through an injected `SegmenterSource` so the no-segmenter path is
  exercised without mutating a global. Four things about it are load-bearing and are
  not simplifications waiting to happen. The **union**: on newline-free English prose
  ICU removes far more boundaries than it adds - measured over 4,000 generated English
  fixtures, it declines 15,523 the regex has (after `e.g.`, after an ellipsis, after
  `U.S.A.`) and supplies 1,803 the regex lacks - so replacing the regex would lengthen
  English chunks. Keep the "newline-free" clause: the ratio inverts on any corpus that
  carries hard line breaks, because ICU ends a sentence at a newline and the regex
  cannot, and a markdown corpus of the same size gives 24,000 ICU-only boundaries
  against 0, every one of them sitting immediately after a newline (ADR 0009 clause 2).
  What makes that harmless here is not the ratio: `splitSentences` is never handed a
  newline at all, since `extractChunks` splits on `\n` and `appendToParagraph` joins
  paragraph lines with a space. It does
  *not* add none; the guard below is what brings those 1,803 down to 0 admitted, and
  that is the argument, not ICU's restraint. The **ASCII guard**: an ICU-only
  boundary counts only when the *terminator* before it is at or above U+0080, because
  ICU splits `[!note] Callout body` after the `!` and that is a real Obsidian callout
  marker. Reaching that terminator takes two walks back, over whitespace *and* over
  `\p{Pf}` / `\p{Pe}`, because the legacy regex already allows a run of closers
  (`["')\]]*`) and that class is ASCII-only: with the whitespace walk alone,
  smart-punctuated `“First.” “Second.” “Third.” Tail text here now.` spoke as four
  runts where the straight-quoted form is one chunk. **Legacy-only merging**:
  `mergeShort` may erase only a
  boundary the regex also found, because ICU's CJK sentences are 6 or 7 characters, all
  below the merge floor (8 characters since ADR 0009's sentence-is-a-section amendment,
  40 before it), so an unguarded merge folds them back into one
  chunk and undoes the whole thing. And **one floor, one measurement**, in
  `splitOversized`: the space branch and the word branch are floored at half the cap,
  and they must also measure the same thing, because the space branch cuts *at* a space
  while ICU puts a word boundary one unit *past* it. Until the NRL-28 repair a space at
  exactly `cursor + 110` was rejected by one branch and re-accepted by the other, so a
  word candidate is now walked back over any space run behind it before the floor is
  applied. Exactly one offset in 220 fires that shape, which is why it survived three
  probes that sampled near the halfway mark instead of sweeping it.
