import { alignWords, lineOf, lineStarts, normalizeWord, renderedWords, spokenWords } from "../src/ui/readingAlign.ts";
import type { SpeechChunk } from "../src/audio/types.ts";

/**
 * Reading view highlighting's pure half (ADR 0044): which rendered word a
 * spoken word is, and which line an offset is on.
 */

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
	console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` ${detail}`}`);
	if (!ok) failed += 1;
}

const words = (text: string): string[] => text.split(/\s+/).map(normalizeWord).filter(Boolean);

console.log("normalising");
check("case and punctuation go", normalizeWord("“Horses,”") === "horses");
check("accents go", normalizeWord("Café") === "cafe");
check("digits stay", normalizeWord("12th") === "12th");
check("a dash is nothing", normalizeWord("—") === "");

console.log("aligning in order");
{
	const same = alignWords(words("the horse and the rider"), words("the horse and the rider"));
	check("identical text maps word for word", same.join() === "0,1,2,3,4", same.join());

	// A first-match search puts the second "the" on index 0.
	const repeated = alignWords(words("the rider saw the horse"), words("the rider saw the horse"));
	check("a repeated word keeps its own position", repeated[3] === 3, repeated.join());

	const footnote = alignWords(words("wore out quickly"), words("wore out 1 quickly"));
	check("an extra rendered word is skipped", footnote.join() === "0,1,3", footnote.join());

	const caption = alignWords(words("a grey horse in snow the end"), words("the end"));
	check("spoken words with no rendered match map to nothing", caption.join() === "-1,-1,-1,-1,-1,0,1", caption.join());

	const empty = alignWords(words("spoken"), []);
	check("nothing rendered maps nothing", empty.join() === "-1");

	// Past the exact table's size the window fallback still keeps order.
	const many = Array.from({ length: 2500 }, (_, i) => `w${i % 7}`);
	const big = alignWords(many, many);
	check("a very long section still aligns in order", big.every((v, i) => v === i), big.slice(0, 10).join());
}

console.log("rendered words");
{
	const split = renderedWords([
		{ text: "a bo", block: 0 },
		{ text: "ld word", block: 0 },
	]);
	check("a word spanning two text nodes is one word", split.map((w) => w.norm).join() === "a,bold,word", split.map((w) => w.norm).join());
	const bold = split[1]!;
	check(
		"and its range runs from the first node to the second",
		bold.startSegment === 0 && bold.startOffset === 2 && bold.endSegment === 1 && bold.endOffset === 2,
		JSON.stringify(bold),
	);

	const cells = renderedWords([
		{ text: "left", block: 0 },
		{ text: "right", block: 1 },
	]);
	check("adjacent blocks never glue their words", cells.map((w) => w.norm).join() === "left,right", cells.map((w) => w.norm).join());
}

console.log("lines");
{
	const starts = lineStarts("one\ntwo\n\nfour");
	check("line starts", starts.join() === "0,4,8,9", starts.join());
	check("offset 0 is line 0", lineOf(starts, 0) === 0);
	check("a newline belongs to its line", lineOf(starts, 3) === 0);
	check("the first character of a line", lineOf(starts, 4) === 1);
	check("an empty line", lineOf(starts, 8) === 2);
	check("past the end is the last line", lineOf(starts, 99) === 3);
}

console.log("spoken words");
{
	const chunk: SpeechChunk = {
		id: "c",
		sequence: 0,
		blockType: "paragraph",
		filePath: "n.md",
		// Spoken from "The **bold** — word" at offset 10: the stars are dropped.
		text: "The bold — word",
		sourceIndex: [10, 11, 12, 13, 16, 17, 18, 19, 22, 23, 24, 25, 26, 27, 28],
		sourceStart: 10,
		sourceEnd: 29,
	};
	const spoken = spokenWords([chunk]);
	check("the dash is left out", spoken.map((w) => w.norm).join() === "the,bold,word", spoken.map((w) => w.norm).join());
	check("offsets are raw markdown offsets", spoken.map((w) => w.sourceStart).join() === "10,16,25", spoken.map((w) => w.sourceStart).join());
}

if (failed) {
	console.log(`${failed} reading-view alignment checks failed`);
	process.exitCode = 1;
}
