/**
 * Where to cut a passage Kokoro refused as too long. No imports, so the
 * suite can drive it without the worker.
 *
 * Kokoro's text encoder takes at most 512 tokens, one per phoneme plus two,
 * and the worker refuses longer passages before the model runs
 * (`guardInputLength`). Characters are a poor proxy for phonemes: a number is
 * read out in words, so a passage within `GROUP_CHARS` can still be over. Measured on a
 * real note: a 441-character passage failed on both the GPU and the CPU, and
 * worked with its 6 digits replaced by letters.
 */

/**
 * Two halves of `text`, cut at the boundary nearest its middle: a sentence
 * end first, then a comma, colon or semicolon, then any space. Null when
 * there is nowhere to cut (a single word), so the caller gives up rather than
 * cutting inside a word, which Kokoro would mispronounce.
 */
export function splitPassage(text: string): [string, string] | null {
	const middle = text.length / 2;
	for (const boundary of [/[.!?…]["'’”)\]]*\s+/g, /[,;:]\s+/g, /\s+/g]) {
		let best: { at: number; end: number } | null = null;
		for (const match of text.matchAll(boundary)) {
			const at = match.index + match[0].trimEnd().length;
			const end = match.index + match[0].length;
			// Not at either edge: a half with no words gains nothing.
			if (at === 0 || end >= text.length) continue;
			if (!best || Math.abs(at - middle) < Math.abs(best.at - middle)) best = { at, end };
		}
		if (best) {
			const first = text.slice(0, best.at).trim();
			const second = text.slice(best.end).trim();
			if (first && second) return [first, second];
		}
	}
	return null;
}
