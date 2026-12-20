# Highlight the spoken sentence and word in Reading view

Status: complete
Work ID: voxvault-reading-view-highlight
Origin: plan-led

## Why / scope

Highlights are CodeMirror decorations (`applyHighlightLayers` in `src/ui/highlight.ts`), so they
exist only in the editor. In Reading view the editor is `display: none` and the reader sees no
highlight. Measured on 2026-12-19 in the owner's partisan vault, with a 298-sentence note in
Reading view: the plugin drew its sentence and word marks into the hidden editor, and the visible
`.markdown-preview-view` held 0 marks. Reading a note aloud in Reading view is a normal way to
use the plugin, so the layers should be drawn there too.

In scope: the sentence and word layers, and the viewport following the read, in Reading view on
desktop and mobile. The colour and layer settings, and their effect, are unchanged.

Out of scope: starting a read from a click or selection in Reading view ("Play from cursor"
keeps needing the editor); Canvas, embeds of other notes (`![[note]]`) and hover previews;
any change to the editor highlight.

## Behavior

Target: `srs.md` R-S03 (Current Segment Highlighting), amended by a new ADR 0044.

### Add: Reading view highlighting

- Given a note open in Reading view and a read in progress with both layers on, when a passage
  plays, then the sentence being spoken is underlined and the word being spoken is filled in the
  rendered note, in the configured colours.
- Given the word layer off (or highlighting off), then only the sentence (or nothing) is drawn,
  exactly as the same settings behave in the editor.
- Given a sentence whose words cannot all be found in the rendered paragraph (for example an
  image embed whose caption is spoken), then the sentence layer marks what it can (the embed
  element for a caption) and the word layer draws nothing for unmatched words. It never marks
  a word in a different paragraph.
- Given the sentence being read is off screen (or not yet rendered: Reading view only builds
  the sections near the viewport), when a new sentence starts, then the view scrolls so it is
  in view and the marks appear once the section is rendered.
- Given the reader scrolls Reading view by hand during a read, then auto-scroll stops for the
  rest of that read and the marks keep advancing (ADR 0030's rule, applied to Reading view).
- Given the reader toggles between Reading view and the editor during a read, then the marks
  move to the mode now shown at the next word or sentence event, and the hidden mode holds none
  that matter.
- Given a reader on a WebView without the CSS Custom Highlight API, then Reading view shows no
  highlight and nothing else changes (the editor highlight still works).

### Preserve

- Editor highlighting, scroll centring, suppression and the NRL-89 leaf rules are unchanged.
- Non-negotiable 1: no note text is traced. A Reading view trace carries counts only (sections,
  matched and unmatched word counts).

## Approach

Facts found while planning (2026-12-19, Obsidian 1.15.1, Chrome 150 in the renderer):

- `CSS.highlights` exists in the desktop renderer. Highlights are drawn with the CSS Custom
  Highlight API: `Range`s over the rendered text nodes, registered as
  `CSS.highlights.set("local-tts-reader-word", new Highlight(range))`. Nothing is inserted
  into Obsidian's rendered DOM, so rendering, selection and other plugins are unaffected.
  `::highlight()` accepts only `color`, `background-color`, `text-decoration` and `text-shadow`:
  the sentence is drawn as a 2px `text-decoration: underline` in the sentence colour, not the
  editor's `border-bottom`. Both read the same CSS variables `highlightColour.ts` sets.
- Alignment measured on the owner's note in Reading view (counts only): of 4,996 spoken words,
  4,888 (97.8%) were found in order in their rendered section (LCS over normalised words). 78 of
  94 sections with spoken words matched every word. At least 11 of the other 16 were image
  embeds whose spoken caption is the image's `alt`, not rendered text. The rest missed 1 or 2
  words each.

Decisions:

1. **Sections come from the public API.** A `registerMarkdownPostProcessor` records each
   rendered section element with `ctx.getSectionInfo(el)` (`lineStart`, `lineEnd`) per
   `sourcePath`. When a read starts in Reading view and the view has no recorded sections (it
   rendered before the plugin loaded), call `previewMode.rerender(true)` once. The private
   `previewMode.renderer.sections` (which carries raw offsets) is not used: it can change in any
   Obsidian release and the community review discourages private API.
2. **Source offset to section by line.** A word's `sourceStart` (mapped through the edit tracker
   with `mapRange`, as today) is turned into a line of the current source; the section is the
   recorded one whose `lineStart..lineEnd` contains it. This is the source-mapping anchor
   R-M11 and non-negotiable 8 require: the paragraph is never found by searching for text.
3. **Word inside the section by alignment, not by search.** Within one section, the spoken words
   of every chunk whose source falls in its lines are aligned in order against the section's
   rendered words (text nodes split on whitespace, NFKD-normalised to letters and digits), with
   an LCS. Each spoken word maps to a rendered word's text-node `Range`, or to nothing. The
   alignment is cached per section element and rebuilt when the post-processor renders that
   element again. This is a deliberate, bounded exception to non-negotiable 8 ("never search
   the editor for spoken strings"), recorded in ADR 0044: the search space is one paragraph
   already chosen by source offset, and order is enforced, so a repeated word cannot jump to
   another paragraph or backwards.
4. **Captions.** A spoken word with no rendered match inside an image embed's section marks the
   embed element with a class for the sentence layer (outline); no word mark.
5. **Follow.** On a chunk event, if the target section is not connected or is outside the
   preview's scroll box, call `previewMode.applyScroll(line)` (public; Reading view scroll is in
   lines), then draw when the post-processor reports that section rendered. Suppression listens
   for `scroll` on the preview's scroller and uses the same read-and-clear arm as
   `registerScrollSuppression`.
6. **Where the code lives.** A pure module `src/ui/readingAlign.ts` (no `obsidian` import, so
   the suite can run it in bare Node): normalisation, the LCS, and offset-to-line. A DOM module
   `src/ui/readingHighlight.ts`: the section registry, building `Range`s, `CSS.highlights`,
   scroll and suppression. `main.ts`'s `chunk` and `word` handlers call it beside the editor
   calls when the active `MarkdownView.getMode()` is `"preview"`; a `layout-change` handler
   redraws the sentence layer on a mode toggle and clears the other mode's marks.

## Tasks

- [x] ADR 0044 (Reading view highlighting, the bounded exception to non-negotiable 8, Custom
      Highlight API, captions), amend R-S03 in `srs.md`, and update non-negotiable 8's wording in
      `AGENTS.md` to name the exception. - check: `adrNumbers` and `docCitations` suites pass.
- [x] `src/ui/readingAlign.ts` with a new `readingAlign` suite (registry, gate line, `srs.md`
      release bullet: 20 suites): exact match, a repeated word stays in its own position, an extra
      rendered word (footnote number) is skipped, a missing rendered word (caption) maps to
      nothing, NFKD and punctuation, offset to line. - check: `npm test`; the suite fails if the
      LCS is replaced by first-occurrence search (repeated-word case).
- [x] `src/ui/readingHighlight.ts` and the post-processor registry; sentence and word layers drawn
      with `CSS.highlights`; CSS in `styles.css` for `::highlight(local-tts-reader-sentence)` and
      `::highlight(local-tts-reader-word)`. - check: typecheck, lint 0 errors, build.
- [x] Wire into `main.ts` (`chunk`, `word`, state idle/finished clear, `layout-change`, read start
      rerender) - check: deploy to partisan; over CDP, a read of a note in Reading view has
      `CSS.highlights.get("local-tts-reader-word")` holding one range inside the section of the
      word being spoken, for at least 20 consecutive words; a screenshot shows the marks.
- [x] Follow and suppression in Reading view - check over CDP: on a long note the section being
      read stays connected and in the scroller's viewport across 10 passages; a synthetic user
      scroll stops following while the marks advance.
- [x] Mode toggle mid-read and an image-caption sentence - check over CDP: marks appear in the
      shown mode after a toggle; a caption sentence outlines the embed.
- [x] Mobile - check on a device if one is reachable; otherwise record "not verified on mobile"
      in the ADR and README.
- [x] README changelog line.

## Evidence

Planning observations (2026-12-19, partisan vault, Obsidian 1.15.1 over CDP, counts only): note
in `preview` mode, source view `display: none`, 0 marks in the preview; `CSS.highlights` is an
object; 4,888 of 4,996 spoken words aligned; 99 sections, of which those near the viewport are
attached to the DOM.

Gates to run at each code task: `npm test`, `npm run typecheck`, `npm run lint`, `npm run build`.
Known environment failure: `extract`'s ICU ZWNJ check on this Mac's Node.

Implementation (2026-12-19):
- ADR 0044, R-S03 amendment, non-negotiable 8 exception, CONTEXT.md, README written.
- `readingAlign` suite: 21 checks pass; registry now 20 suites. `npm test` 19/20 (extract ICU
  env failure only); typecheck ok; lint 0 errors, 30 warnings (+1: the panel button's
  sentence-case, same rule as the existing panel name).
- Wired in `main.ts`; `Player.getChunks()` added. Deployed to partisan.
- Live attempt with Obsidian hidden: muted audio is paused by Chromium in a hidden window
  ("video-only background media"), so test reads use volume 0.0001. With audio playing, 24 word
  events produced no marks because no sections were recorded: `previewMode.rerender(true)`
  and post-processors do not run while the window is hidden (a probe post-processor saw 0
  calls). Not a code defect as far as observed; needs the window visible to verify.

Live verification (2026-12-20, Obsidian visible, owner approved bringing it forward): see ADR
0044's Verification section. Found and fixed on the way: a jump to an unattached section left the
sentence 531px above the middle (Reading view reattaches built sections without the
post-processor); fixed with settle passes in `follow`, then 4 of 4 jumps centred. Mobile: not
verified, no device reachable; recorded in ADR 0044. Final gates: `npm test` 19/20 (extract ICU
env failure), typecheck ok, lint 0 errors / 30 warnings, build ok, `main.js` requires only
obsidian and @codemirror/{state,view}.
