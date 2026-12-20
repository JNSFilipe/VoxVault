import { findWords } from "../audio/words";
import type { SpeechChunk } from "../audio/types";

/**
 * Where a spoken word is in Reading view, without the DOM (ADR 0044).
 *
 * Reading view shows rendered HTML, not the note's markdown, so the editor's
 * offset-to-position mapping does not exist there. The paragraph is still
 * found by source offset: Obsidian tells us which lines each rendered
 * section covers, and a word's offset gives its line. Only inside that one
 * section are the spoken words matched against the rendered ones, in order,
 * so a repeated word can neither jump to another paragraph nor go backwards.
 *
 * No `obsidian` import and no DOM, so the suite can run all of it in bare Node.
 */

/** A word as compared: case, accents and punctuation removed. Empty for a word with no letter or digit. */
export function normalizeWord(word: string): string {
	return word.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]/gu, "");
}

/** Offsets at which each line of `source` starts. */
export function lineStarts(source: string): number[] {
	const starts = [0];
	for (let i = source.indexOf("\n"); i !== -1; i = source.indexOf("\n", i + 1)) starts.push(i + 1);
	return starts;
}

/** The zero-based line `offset` is on. */
export function lineOf(starts: readonly number[], offset: number): number {
	let lo = 0;
	let hi = starts.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (starts[mid]! <= offset) lo = mid;
		else hi = mid - 1;
	}
	return lo;
}

/** One spoken word: its raw-markdown offset (as read, before edits) and its compared form. */
export interface SpokenWord {
	sourceStart: number;
	norm: string;
}

/**
 * The words the read speaks, in order, split exactly as `allocateWordTimings`
 * splits them, so a word event's `sourceStart` is one of these offsets.
 * Words with nothing to compare (a lone dash) are left out.
 */
export function spokenWords(chunks: readonly SpeechChunk[]): SpokenWord[] {
	const out: SpokenWord[] = [];
	for (const chunk of chunks) {
		for (const span of chunk.wordSpans ?? findWords(chunk.text)) {
			const norm = normalizeWord(span.word);
			if (norm) out.push({ sourceStart: chunk.sourceIndex[span.start] ?? chunk.sourceStart, norm });
		}
	}
	return out;
}

/** A run of rendered text, and the block element it belongs to. */
export interface TextSegment {
	text: string;
	/** Changes between segments from different blocks (list items, table cells). */
	block: number;
}

/** A rendered word, as positions in the segments it spans. */
export interface RenderedWord {
	norm: string;
	startSegment: number;
	startOffset: number;
	endSegment: number;
	endOffset: number;
}

/**
 * Split rendered text into words. A word can span segments (`**bo**ld` renders
 * as two text nodes), but never two blocks: adjacent table cells or list items
 * often have no whitespace between their text nodes, and gluing their words
 * together would lose both.
 */
export function renderedWords(segments: readonly TextSegment[]): RenderedWord[] {
	const out: RenderedWord[] = [];
	let raw = "";
	let start: { segment: number; offset: number } | null = null;
	let end = { segment: 0, offset: 0 };
	const flush = (): void => {
		if (start) {
			const norm = normalizeWord(raw);
			if (norm) out.push({ norm, startSegment: start.segment, startOffset: start.offset, endSegment: end.segment, endOffset: end.offset });
		}
		raw = "";
		start = null;
	};
	segments.forEach((segment, s) => {
		if (s > 0 && segment.block !== segments[s - 1]!.block) flush();
		for (let i = 0; i < segment.text.length; i++) {
			const ch = segment.text[i]!;
			if (/\s/.test(ch)) {
				flush();
				continue;
			}
			start ??= { segment: s, offset: i };
			raw += ch;
			end = { segment: s, offset: i + 1 };
		}
	});
	flush();
	return out;
}

/**
 * Above this many cells the exact alignment's table would cost tens of
 * megabytes, which a single very long list or table section can reach.
 */
const MAX_LCS_CELLS = 4_000_000;
/** How far ahead the fallback looks for the next spoken word. */
const GREEDY_WINDOW = 40;

/**
 * For each spoken word, the index of the rendered word it is, or -1.
 *
 * A longest common subsequence: words must match in order, and a word missing
 * on either side (a footnote number on the page, an image caption spoken from
 * its `alt`) is skipped rather than pulling the rest out of step. A first-match
 * search would put the second "the" of a paragraph on its first one.
 */
export function alignWords(spoken: readonly string[], rendered: readonly string[]): number[] {
	const n = spoken.length;
	const m = rendered.length;
	const result = new Array<number>(n).fill(-1);
	if (n === 0 || m === 0) return result;
	if ((n + 1) * (m + 1) > MAX_LCS_CELLS) return alignGreedy(spoken, rendered);

	const width = m + 1;
	const table = new Uint32Array((n + 1) * width);
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			table[i * width + j] =
				spoken[i] === rendered[j]
					? table[(i + 1) * width + j + 1]! + 1
					: Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
		}
	}
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (spoken[i] === rendered[j]) {
			result[i] = j;
			i += 1;
			j += 1;
		} else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) i += 1;
		else j += 1;
	}
	return result;
}

/** In order, each spoken word taking the next match within a short window. */
function alignGreedy(spoken: readonly string[], rendered: readonly string[]): number[] {
	const result = new Array<number>(spoken.length).fill(-1);
	let j = 0;
	spoken.forEach((word, i) => {
		const limit = Math.min(rendered.length, j + GREEDY_WINDOW);
		for (let k = j; k < limit; k++) {
			if (rendered[k] === word) {
				result[i] = k;
				j = k + 1;
				return;
			}
		}
	});
	return result;
}
