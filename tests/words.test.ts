/**
 * WAV handling, word-timing apportionment and the locale rule a voice is
 * substituted by: the engine-independent parts of turning a chunk into
 * timed audio.
 */

import { parseWav, pcmToWav } from "../src/audio/wav.ts";
import { allocateWordTimings, wordAt } from "../src/audio/words.ts";
import type { SpeechEngine, VoiceInfo } from "../src/audio/types.ts";
import { pickLocaleVoice, resolveStoredVoice } from "../src/audio/voiceChoice.ts";
import { extractChunks } from "../src/text/extract.ts";

let failures = 0;
function check(name: string, cond: boolean, detail = ""): void {
	if (cond) console.log(`  ok   ${name}`);
	else {
		failures += 1;
		console.log(`  FAIL ${name} ${detail}`);
	}
}

console.log("a stored voice resolves, or is substituted by locale with a notice");
{
	const v = (id: string, lang: string): VoiceInfo => ({ id, name: id, lang, gender: "neutral", engineId: "kokoro" });
	const voices = [v("kokoro:af_heart", "en-US"), v("kokoro:bf_alice", "en-GB")];
	const engine = { label: "Kokoro" } as SpeechEngine;

	const same = resolveStoredVoice(engine, "kokoro:bf_alice", voices, undefined, "en");
	check("current id: same voice, no notice", same.id === "kokoro:bf_alice" && same.notice === null);

	const gone = resolveStoredVoice(engine, "kokoro:xx_gone", voices, undefined, "en-GB");
	check("absent id: substitutes by locale, not voices[0]", gone.id === "kokoro:bf_alice", `got ${gone.id}`);
	check("absent id: notice names the missing voice", !!gone.notice?.includes("xx_gone"), `got ${gone.notice}`);
	check("absent id: notice names the substitute", !!gone.notice?.includes("bf_alice"), `got ${gone.notice}`);

	const noteFirst = resolveStoredVoice(engine, "", voices, "en-GB", "en-US");
	check("the note language wins over the app language", noteFirst.id === "kokoro:bf_alice", `got ${noteFirst.id}`);

	const empty = resolveStoredVoice(engine, "", voices, undefined, "fr");
	check("empty id: notice even with no locale match", empty.notice !== null);
	check("empty id: notice says no language match", !!empty.notice?.includes("fr"), `got ${empty.notice}`);
}
{
	const v = (id: string, lang: string): VoiceInfo => ({ id, name: id, lang, gender: "neutral", engineId: "kokoro" });
	const list = [v("a", "af"), v("c", "en-GB"), v("d", "en-US")];
	check("locale: exact tag", pickLocaleVoice(list, "en-US")?.voice.id === "d");
	check("locale: case-insensitive, underscore", pickLocaleVoice(list, "en_gb")?.voice.id === "c");
	check("locale: primary subtag", pickLocaleVoice(list, "en")?.matched === true);
	check("locale: no match reports it", pickLocaleVoice(list, "ja")?.matched === false);

	// Obsidian's default language is plain "en": the deliberate default is the
	// language's most likely region (CLDR likely subtags: en -> US), not the
	// first en-* voice listed.
	const order = [v("car", "en-029"), v("gb", "en-GB"), v("scot", "en-GB-SCOTLAND"), v("us", "en-US"), v("nyc", "en-US-NYC")];
	check("locale: bare en picks en-US, not the first en-* row", pickLocaleVoice(order, "en")?.voice.id === "us", `got ${pickLocaleVoice(order, "en")?.voice.id}`);
	check("locale: bare en prefers a plain en voice when one exists", pickLocaleVoice([...order, v("plain", "en")], "en")?.voice.id === "plain");
	check("locale: bare pt picks pt-BR", pickLocaleVoice([v("pt", "pt-PT"), v("br", "pt-BR")], "pt")?.voice.id === "br");
	check("locale: region with no exact row uses its subtags", pickLocaleVoice(order, "en-US-x-foo")?.voice.id === "us");
	check("locale: explicit region is respected", pickLocaleVoice(order, "en-GB")?.voice.id === "gb");
	check("locale: likely region missing falls back to any primary match", pickLocaleVoice([v("car", "en-029"), v("gb", "en-GB")], "en")?.matched === true);
}

console.log("wav round-trip");
{
	const pcm = new Int16Array(24000).fill(1000);
	const wav = pcmToWav(pcm.buffer, 24000);
	check("is RIFF", Buffer.from(wav).subarray(0, 4).toString() === "RIFF");
	const info = parseWav(wav);
	check("sample rate round-trips", info.sampleRate === 24000, `got ${info.sampleRate}`);
	check("duration is ~1s", Math.abs(info.durationMs - 1000) < 2, `got ${info.durationMs}`);
}

console.log("word timings cover the sentence");
{
	// "a" needs to stand alone for the weight comparison to mean anything;
	// in "lazy" the a is part of a longer word.
	const src = "The quick brown fox jumps over a lazy dog.";
	const EXPECTED_WORDS = 9; // The quick brown fox jumps over a lazy dog.
	const chunks = extractChunks(src, {
		stripTags: true,
		speakUrls: false,
		skipCodeBlocks: true,
		skipInlineCode: true,
		skipTables: true,
		skipHeadings: false,
		skipFrontmatter: true,
		speakImageAlt: true,
		speakEmbeds: false,
		skipPatterns: [],
		locale: "en",
	});
	const chunk = chunks[0]!;
	const words = allocateWordTimings(chunk, 2000);

	check("one timing per word", words.length === EXPECTED_WORDS, `got ${words.length}`);
	check("monotonic offsets", words.every((w, i) => i === 0 || w.offsetMs >= words[i - 1]!.offsetMs));
	check("last ends near duration", Math.abs((words.at(-1)!.offsetMs + words.at(-1)!.durationMs) - 2000) < 60);
	check("no overlap", words.every((w, i) => i === 0 || w.offsetMs >= words[i - 1]!.offsetMs + words[i - 1]!.durationMs - 0.001));

	// Heavier words should get a wider slot than light ones. "quick" has a
	// diphthong; "a" is a single vowel and the shortest word in the sentence.
	const byText = (want: string) =>
		words.find((w) => src.slice(w.sourceStart, w.sourceEnd) === want)!;
	const quick = byText("quick");
	const a = byText("a");
	check("found 'quick'", quick !== undefined);
	check("found 'a'", a !== undefined);
	if (quick && a) {
		check(
			"multi-syllable word outranks single vowel",
			quick.durationMs > a.durationMs,
			`${quick.durationMs} vs ${a.durationMs}`,
		);
	}

	// Every timing must land on real source text.
	const bad = words.filter((w) => {
		const got = src.slice(w.sourceStart, w.sourceEnd);
		return got !== chunk.text.slice(w.start, w.end);
	});
	check("timings land on matching source text", bad.length === 0, `${bad.length} mismatched`);

	check("lookup before first word is -1", wordAt(words, 0) === -1);
	check("lookup mid-sentence finds a word", wordAt(words, 1000) >= 0);
	check("lookup past end holds last word", wordAt(words, 99999) === words.length - 1);
}

/*
 * NRL-47 / ADR 0014, the end-to-end half.
 *
 * P3 is acceptance criterion 3 in its strongest form: the timings a player
 * actually receives must name the same raw-markdown characters they name in
 * the chunk text. P5 is acceptance criterion 2: the scripts that must not move
 * are asserted against durations captured from the code before this change.
 */
console.log("NRL-47 CJK word timings");
{
	const OPTS = {
		stripTags: true,
		speakUrls: false,
		skipCodeBlocks: true,
		skipInlineCode: true,
		skipTables: true,
		skipHeadings: false,
		skipFrontmatter: true,
		speakImageAlt: true,
		speakEmbeds: false,
		skipPatterns: [],
		locale: "en",
	};

	// P3. Every timing lands on matching source text, on the CJK fixtures.
	for (const src of ["这是第一句。这是第二句。第三句结束了。", "日本語のテキストを読み上げます。", "안녕하세요세계반갑습니다."]) {
		const chunks = extractChunks(src, OPTS, undefined, "Notes/cjk.md");
		let bad = 0;
		let total = 0;
		for (const chunk of chunks) {
			for (const w of allocateWordTimings(chunk, 3000, 1)) {
				total += 1;
				if (src.slice(w.sourceStart, w.sourceEnd) !== chunk.text.slice(w.start, w.end)) bad += 1;
			}
		}
		// `total > chunks.length` and not `total > 1`: the Chinese fixture is
		// three chunks, so one timing each already clears a bare `> 1`.
		check(
			`NRL-47 P3 timings land on matching source text ${JSON.stringify(src)}`,
			bad === 0 && total > chunks.length,
			`${bad} bad of ${total} over ${chunks.length} chunks`,
		);

		// Monotonic and non-overlapping still, now that there are many of them.
		for (const chunk of chunks) {
			const t = allocateWordTimings(chunk, 3000, 1);
			check(
				`NRL-47 P3 timings stay ordered ${JSON.stringify(chunk.text)}`,
				t.every((w, i) => i === 0 || w.offsetMs >= t[i - 1]!.offsetMs + t[i - 1]!.durationMs - 0.001),
			);
		}
	}

	/*
	 * P5. Identity sweep. A regex span holding no Han, Kana or Hangul code
	 * point is pushed through subdivision untouched, and `weightOf`'s new CJK
	 * term is zero for these scripts, so both the spans and their weights are
	 * unchanged by construction. The durations below were captured by running
	 * the pre-NRL-47 code, so this is evidence rather than restatement.
	 */
	const SNAPSHOT: Array<[string, string, number, number[]]> = [
		["latin", "The quick brown fox jumps over a lazy dog.", 9, [279, 300, 300, 279, 300, 461, 259, 461, 279]],
		["cyrillic", "Съешь ещё этих мягких французских булок.", 6, [476, 443, 459, 492, 574, 476]],
		["greek", "Ο γρήγορος καφέ αλεπού πηδάει.", 5, [504, 644, 564, 604, 604]],
		["arabic", "نص حكيم له سر قاطع وذو شأن.", 7, [404, 435, 404, 404, 435, 419, 419]],
	];
	for (const [name, src, count, durations] of SNAPSHOT) {
		const chunk = extractChunks(src, OPTS, undefined, `Notes/${name}.md`)[0]!;
		const t = allocateWordTimings(chunk, 3000, 1);
		check(`NRL-47 P5 ${name} span count unchanged`, t.length === count, `got ${t.length}`);
		check(
			`NRL-47 P5 ${name} durations unchanged`,
			t.length === durations.length && t.every((w, i) => Math.round(w.durationMs) === durations[i]),
			JSON.stringify(t.map((w) => Math.round(w.durationMs))),
		);
	}
}


console.log("");
if (failures > 0) {
	console.log(`${failures} FAILURE(S)`);
	process.exit(1);
}
console.log("all words tests passed");
