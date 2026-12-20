# 0044. Highlighting in Reading view

- Status: accepted
- Date: 2026-12-19
- Amends: R-S03; non-negotiable 8 (a bounded exception)

## Context

Highlights were CodeMirror decorations, drawn only in the editor. With a note in Reading view
the editor is `display: none`. Measured in the owner's vault on a 298-sentence note in Reading
view: the plugin drew its sentence and word marks into the hidden editor, and the visible
`.markdown-preview-view` held none. The owner reads notes aloud in Reading view.

Reading view shows rendered HTML, not the markdown, so there is no offset-to-position map like
the editor's. Obsidian does tell a post-processor which source lines each rendered section
covers (`MarkdownPostProcessorContext.getSectionInfo`), but not where a character of the
markdown landed inside the section.

Measured on that note (counts only): of 4,996 spoken words, 4,888 (97.8%) were found in order
in their rendered section. 78 of 94 sections with spoken words matched every word. At least 11
of the other 16 were image embeds whose spoken caption is the image's `alt`, and the rest
missed 1 or 2 words each.

## Decision

1. **Sections by source line.** `ReadingHighlighter.postProcessor` records each rendered
   section's element and lines. A word's raw offset, carried across edits by the edit tracker
   as in the editor, gives its line, and the line gives the section. A view rendered before the
   plugin loaded is rendered again once when a read starts (`prepareReadingView`). Obsidian's
   private renderer state, which carries raw offsets, is not used.
2. **Words inside a section by in-order alignment** (`alignWords`, a longest common
   subsequence over normalised words; `src/ui/readingAlign.ts`). This is the bounded
   exception to non-negotiable 8: text is compared only inside the one section the source
   offset chose, and only in order, so a repeated word cannot go to another paragraph or
   backwards. A spoken word with no match gets no mark. Sections too large for the exact table
   fall back to an in-order window match.
3. **CSS Custom Highlight API.** Marks are `Range`s registered in `CSS.highlights`, styled by
   `::highlight(local-tts-reader-sentence)` (a 2px underline: `::highlight` takes no border)
   and `::highlight(local-tts-reader-word)`, in the configured colours. Nothing is inserted
   into the rendered page. Where the API is missing, Reading view shows no highlight.
4. **Captions.** A sentence with no rendered words in an image embed's section outlines the
   embed (`local-tts-reader-embed`).
5. **Follow.** A new sentence is centred in Reading view's scroller. A sentence whose section
   is not attached is reached with `previewMode.applyScroll(line)`. Either way the position is
   looked at again up to 3 times, 150ms apart (`SETTLE_PASSES`): Reading view attaches the
   sections around a new position after the scroll, and a section it built earlier is attached
   again without passing through the post-processor, so nothing else announces it. Measured
   before that pass: after a jump two-thirds into a note the sentence ended 531px above the
   middle, out of view; after it, four jumps (forward, back, near the end, middle) each ended
   centred. A scroll the reader makes stops following for the rest of the read, with the same
   read-and-clear attribution as the editor (ADR 0030).
6. **Mode toggles.** Switching the note between Reading view and the editor mid-read moves the
   marks to the mode now shown (`handleModeChange`).

## Verification

In the owner's Obsidian 1.15.1 on macOS (Chrome 150), over CDP, on a 298-sentence note in
Reading view, window visible, audio at near-zero volume:

- 13 of 13 word events drew a mark whose text equals the spoken word, each inside the visible
  scroller; the sentence was underlined (screenshot).
- A manual scroll mid-read: the view stayed where it was scrolled while the read moved from
  sentence 191 to 192 with the marks drawn. Measured before the settle passes were added; the
  passes check the same suppression flag.
- A toggle to the editor mid-read left no Reading view marks and drew the editor's; back in
  Reading view the marks returned, centred.
- A sentence spoken from an image caption outlined the image.
- Stop cleared every mark.

With the window hidden, Reading view does not render and post-processors do not run, so
nothing can be checked there. Not verified on mobile (no device reachable).

## Consequences

- Obsidian's Android WebView was measured at Chrome/88 (SPIKE-ANDROID-001); the API needs 105,
  so an old Android WebView shows no Reading view highlight. iOS needs Safari 17.2.
- Rendered text the alignment cannot pair (a caption, a footnote number) is skipped, not
  guessed. Word timing is the same estimate as in the editor (`allocateWordTimings`).
- Out of scope: starting a read from Reading view ("Play from cursor" needs the editor), embeds
  of other notes, Canvas and hover previews.
