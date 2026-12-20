import type { MarkdownPostProcessorContext, MarkdownView } from "obsidian";
import type { SpeechChunk } from "../audio/types";
import { alignWords, lineOf, lineStarts, renderedWords, spokenWords, type SpokenWord, type TextSegment } from "./readingAlign";

/**
 * Sentence and word highlighting in Reading view (ADR 0044).
 *
 * The editor's highlight is CodeMirror decorations, which Reading view does
 * not have. Here the marks are CSS Custom Highlights: `Range`s over the
 * rendered text nodes, registered by name and styled with `::highlight()`.
 * Nothing is inserted into the page Obsidian rendered, so its layout,
 * selection and other plugins' processing are untouched. A WebView without
 * the API (Obsidian's Android WebView was Chrome/88, the API arrived in 105)
 * shows no Reading view highlight; the editor highlight is unaffected.
 *
 * The section a word is in is found by its source line, from what Obsidian
 * reports for each rendered section (`getSectionInfo`). Only inside that
 * section are words matched by text, in order (`alignWords`).
 */

export const READING_SENTENCE_HIGHLIGHT = "local-tts-reader-sentence";
export const READING_WORD_HIGHLIGHT = "local-tts-reader-word";
/** Outlines an image whose caption is the sentence being spoken: it has no text to mark. */
export const READING_EMBED_CLASS = "local-tts-reader-embed";

/** What a draw needs to know about the read and the note as it is now. */
export interface ReadingContext {
	path: string;
	/** The note's current text. */
	source: string;
	/** The read's sentences, offsets as they were read. */
	chunks: readonly SpeechChunk[];
	/** An offset read at `rev`, as it is in the note now. */
	mapOffset(rev: number | undefined, offset: number): number;
}

interface Section {
	el: HTMLElement;
	lineStart: number;
	lineEnd: number;
}

interface Alignment {
	chunks: readonly SpeechChunk[];
	source: string;
	nodes: Text[];
	words: ReturnType<typeof renderedWords>;
	/** Spoken word offset (as read) to the index of its rendered word. */
	byOffset: Map<number, number>;
}

/** Elements that end a run of words: their text never continues into the next one's. */
const BLOCK = "p,li,td,th,h1,h2,h3,h4,h5,h6,pre,blockquote,dt,dd,figcaption,div";
/** Rendered text nobody hears: KaTeX's hidden MathML copy, the copy button, fold arrows. */
const UNSPOKEN = ".katex-mathml,mjx-assistive-mml,.copy-code-button,.collapse-indicator,.frontmatter,.metadata-container,style,script";
/** Extra looks after a follow scroll, while the sections it brought into view settle. */
const SETTLE_PASSES = 3;
const SETTLE_MS = 150;
/** Notes whose sections are remembered; older ones are dropped. */
const MAX_NOTES = 20;

export class ReadingHighlighter {
	private readonly sections = new Map<string, Section[]>();
	private readonly alignments = new WeakMap<HTMLElement, Alignment>();
	private spoken: { chunks: readonly SpeechChunk[]; words: SpokenWord[] } | null = null;
	private starts: { source: string; starts: number[] } | null = null;
	private embeds: HTMLElement[] = [];
	private readonly suppressed = new WeakMap<HTMLElement, boolean>();
	/** Read-and-clear, as `expectingOwnScroll` in highlight.ts: the next scroll event is ours. */
	private readonly expectingOwnScroll = new WeakMap<HTMLElement, boolean>();
	private readonly listening = new WeakSet<HTMLElement>();
	private settleTimer: number | null = null;

	constructor(private readonly onSectionRendered: (path: string) => void) {}

	/** Whether this WebView can draw the marks at all. */
	static supported(): boolean {
		return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";
	}

	/** For `registerMarkdownPostProcessor`: remember which lines each rendered section covers. */
	readonly postProcessor = (el: HTMLElement, ctx: MarkdownPostProcessorContext): void => {
		const info = ctx.getSectionInfo(el);
		if (!info || inEmbed(el)) return;
		const path = ctx.sourcePath;
		// Sections are usually rendered before they are attached, so an embed
		// of another note or a hover preview is only recognisable afterwards.
		// Its lines are not this view's lines, and must not replace them.
		window.setTimeout(() => {
			if (!inEmbed(el)) return;
			const list = this.sections.get(path);
			if (list) this.sections.set(path, list.filter((s) => s.el !== el));
		}, 0);
		// A section rendered again (after an edit, or a full rerender) replaces
		// whatever covered its lines before.
		const kept = (this.sections.get(path) ?? []).filter(
			(s) => s.el !== el && (s.lineEnd < info.lineStart || s.lineStart > info.lineEnd),
		);
		kept.push({ el, lineStart: info.lineStart, lineEnd: info.lineEnd });
		this.sections.delete(path);
		this.sections.set(path, kept);
		if (this.sections.size > MAX_NOTES) this.sections.delete(this.sections.keys().next().value!);
		this.onSectionRendered(path);
	};

	/** Whether any section of `path` has been seen; if not, the view rendered before the plugin loaded. */
	hasSections(path: string): boolean {
		return (this.sections.get(path)?.length ?? 0) > 0;
	}

	/**
	 * The last sentence draw found none of its sections on the page, so it is
	 * waiting for them to render (after a jump, or a scroll to an unbuilt part).
	 */
	get waiting(): boolean {
		return this.missed;
	}

	private missed = false;

	/**
	 * Mark the sentence `chunk` when `mark` is set, and bring it to the middle
	 * of the view when `scroll` is set and the reader has not scrolled by hand
	 * this read. The scroll does not need the mark: with only the word layer
	 * on, the word lands in this sentence a moment later (`scrollTargetForChunk`).
	 */
	drawSentence(view: MarkdownView, ctx: ReadingContext, chunk: SpeechChunk | null, mark: boolean, scroll: boolean): void {
		this.clearSentence();
		this.missed = false;
		if (!chunk || (!mark && !scroll) || !ReadingHighlighter.supported()) return;
		const starts = this.lineStartsOf(ctx.source);
		const first = lineOf(starts, ctx.mapOffset(chunk.rev, chunk.sourceStart));
		const last = lineOf(starts, ctx.mapOffset(chunk.rev, Math.max(chunk.sourceStart, chunk.sourceEnd - 1)));
		const ranges: Range[] = [];
		for (const section of this.sectionsIn(view, ctx.path, first, last)) {
			const alignment = this.alignmentFor(section, ctx);
			let lo = Infinity;
			let hi = -1;
			for (const [offset, index] of alignment.byOffset) {
				if (offset < chunk.sourceStart || offset >= chunk.sourceEnd) continue;
				lo = Math.min(lo, index);
				hi = Math.max(hi, index);
			}
			if (hi >= 0) {
				ranges.push(this.rangeOf(alignment, lo, hi));
				continue;
			}
			const embed = section.el.querySelector<HTMLElement>(".image-embed, img");
			if (embed) {
				embed.addClass(READING_EMBED_CLASS);
				this.embeds.push(embed);
			}
		}
		const target = ranges[0] ?? this.embeds[0] ?? null;
		this.missed = target === null;
		if (!mark) {
			for (const embed of this.embeds) embed.removeClass(READING_EMBED_CLASS);
			this.embeds = [];
		} else if (ranges.length > 0) CSS.highlights.set(READING_SENTENCE_HIGHLIGHT, new Highlight(...ranges));
		if (scroll) this.follow(view, target, first);
	}

	/** Mark one spoken word, given its offset as read. */
	drawWord(view: MarkdownView, ctx: ReadingContext, word: { sourceStart: number; rev?: number } | null): void {
		if (!word || !ReadingHighlighter.supported()) {
			this.clearWord();
			return;
		}
		const line = lineOf(this.lineStartsOf(ctx.source), ctx.mapOffset(word.rev, word.sourceStart));
		const section = this.sectionsIn(view, ctx.path, line, line)[0];
		const index = section ? this.alignmentFor(section, ctx).byOffset.get(word.sourceStart) : undefined;
		if (!section || index === undefined) {
			this.clearWord();
			return;
		}
		const alignment = this.alignmentFor(section, ctx);
		CSS.highlights.set(READING_WORD_HIGHLIGHT, new Highlight(this.rangeOf(alignment, index, index)));
	}

	clearWord(): void {
		if (ReadingHighlighter.supported()) CSS.highlights.delete(READING_WORD_HIGHLIGHT);
	}

	clearSentence(): void {
		if (ReadingHighlighter.supported()) CSS.highlights.delete(READING_SENTENCE_HIGHLIGHT);
		for (const embed of this.embeds) embed.removeClass(READING_EMBED_CLASS);
		this.embeds = [];
	}

	clear(): void {
		this.clearSentence();
		this.clearWord();
		if (this.settleTimer !== null) window.clearTimeout(this.settleTimer);
		this.settleTimer = null;
	}

	/** Watch the view's scroller for scrolls the reader makes (ADR 0030's rule, in Reading view). */
	registerScrollSuppression(view: MarkdownView): void {
		const scroller = scrollerOf(view);
		if (!scroller || this.listening.has(scroller)) return;
		this.listening.add(scroller);
		scroller.addEventListener("scroll", () => {
			if (this.expectingOwnScroll.get(scroller)) {
				this.expectingOwnScroll.delete(scroller);
				return;
			}
			this.suppressed.set(scroller, true);
		});
	}

	/** A read starting: follow again, and forget an arm no scroll event consumed. */
	resetScrollSuppression(view: MarkdownView): void {
		const scroller = scrollerOf(view);
		if (!scroller) return;
		this.suppressed.delete(scroller);
		this.expectingOwnScroll.delete(scroller);
	}

	private follow(view: MarkdownView, target: Range | HTMLElement | null, line: number, pass = 0): void {
		if (pass === 0 && this.settleTimer !== null) {
			window.clearTimeout(this.settleTimer);
			this.settleTimer = null;
		}
		const scroller = scrollerOf(view);
		if (!scroller || this.suppressed.get(scroller)) return;
		if (target && (target instanceof Range ? target.startContainer.isConnected : target.isConnected)) {
			const box = target.getBoundingClientRect();
			const frame = scroller.getBoundingClientRect();
			const delta = box.top + box.height / 2 - (frame.top + frame.height / 2);
			if (Math.abs(delta) >= 1) {
				this.expectingOwnScroll.set(scroller, true);
				scroller.scrollTop += delta;
			} else if (pass > 0) return;
			// Scrolling makes Reading view build the sections around the new
			// position, whose real heights replace its estimates and move the
			// text again. Measured after a jump two-thirds into a note: the
			// sentence ended 531px above the middle, out of view. So look again
			// once that has happened.
			if (pass < SETTLE_PASSES) {
				this.settleTimer = window.setTimeout(() => {
					this.settleTimer = null;
					this.follow(view, target, line, pass + 1);
				}, SETTLE_MS);
			}
			return;
		}
		// Not on the page: Reading view only attaches the sections near the
		// viewport. Its scroll position is in lines, so go to the line, then
		// centre once the section is attached. A section built earlier is
		// attached again without passing through the post-processor, so
		// nothing else would announce it.
		this.expectingOwnScroll.set(scroller, true);
		view.previewMode.applyScroll(line);
		if (target && pass < SETTLE_PASSES) {
			this.settleTimer = window.setTimeout(() => {
				this.settleTimer = null;
				this.follow(view, target, line, pass + 1);
			}, SETTLE_MS);
		}
	}

	/** The sections of `path` covering lines `first..last` that belong to `view` (or are not on the page right now). */
	private sectionsIn(view: MarkdownView, path: string, first: number, last: number): Section[] {
		const container = view.previewMode.containerEl;
		return (this.sections.get(path) ?? [])
			.filter((s) => s.lineEnd >= first && s.lineStart <= last)
			// An embed of another note reports that note's lines under this path.
			.filter((s) => !s.el.isConnected || (container.contains(s.el) && !inEmbed(s.el)))
			.sort((a, b) => a.lineStart - b.lineStart);
	}

	private alignmentFor(section: Section, ctx: ReadingContext): Alignment {
		const cached = this.alignments.get(section.el);
		if (cached && cached.chunks === ctx.chunks && cached.source === ctx.source) return cached;

		const { nodes, segments } = textOf(section.el);
		const words = renderedWords(segments);
		const starts = this.lineStartsOf(ctx.source);
		const rev = ctx.chunks[0]?.rev;
		const spoken = this.spokenOf(ctx.chunks).filter((w) => {
			const line = lineOf(starts, ctx.mapOffset(rev, w.sourceStart));
			return line >= section.lineStart && line <= section.lineEnd;
		});
		const matched = alignWords(
			spoken.map((w) => w.norm),
			words.map((w) => w.norm),
		);
		const byOffset = new Map<number, number>();
		matched.forEach((index, i) => {
			if (index >= 0) byOffset.set(spoken[i]!.sourceStart, index);
		});
		const alignment = { chunks: ctx.chunks, source: ctx.source, nodes, words, byOffset };
		this.alignments.set(section.el, alignment);
		return alignment;
	}

	private rangeOf(alignment: Alignment, from: number, to: number): Range {
		const start = alignment.words[from]!;
		const end = alignment.words[to]!;
		const range = new Range();
		range.setStart(alignment.nodes[start.startSegment]!, start.startOffset);
		range.setEnd(alignment.nodes[end.endSegment]!, end.endOffset);
		return range;
	}

	private spokenOf(chunks: readonly SpeechChunk[]): SpokenWord[] {
		if (this.spoken?.chunks !== chunks) this.spoken = { chunks, words: spokenWords(chunks) };
		return this.spoken.words;
	}

	private lineStartsOf(source: string): number[] {
		if (this.starts?.source !== source) this.starts = { source, starts: lineStarts(source) };
		return this.starts.starts;
	}
}

/** Inside an embed of another note or a hover preview, rather than a note's own Reading view. */
function inEmbed(el: HTMLElement): boolean {
	return el.parentElement?.closest(".markdown-embed, .hover-popover, .popover") != null;
}

/** Reading view's scrolling element. */
function scrollerOf(view: MarkdownView): HTMLElement | null {
	return view.previewMode.containerEl.querySelector<HTMLElement>(".markdown-preview-view");
}

/** The section's text nodes in order, each tagged with the block it is in. */
function textOf(root: HTMLElement): { nodes: Text[]; segments: TextSegment[] } {
	const nodes: Text[] = [];
	const segments: TextSegment[] = [];
	const blocks = new Map<Element, number>();
	const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const parent = node.parentElement;
		if (!parent || parent.closest(UNSPOKEN)) continue;
		const block = parent.closest(BLOCK) ?? root;
		if (!blocks.has(block)) blocks.set(block, blocks.size);
		nodes.push(node as Text);
		segments.push({ text: node.nodeValue ?? "", block: blocks.get(block)! });
	}
	return { nodes, segments };
}
