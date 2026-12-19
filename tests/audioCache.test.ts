/**
 * Kept audio: the cache itself, the engine wrapper that answers from it, and
 * "Generate audio", against an in-memory store and a fake engine.
 *
 * What these establish is the bookkeeping: which passages are synthesised,
 * which are found, and that a kept passage is highlighted from the chunk being
 * read now. They do not establish that the vault adapter writes or reads a
 * file on a real device; that needs the plugin running in Obsidian.
 */

import { AudioCache, CachedEngine, audioKey, timedResult, type AudioStore } from "../src/audio/audioCache.ts";
import { pregenerate } from "../src/audio/pregenerate.ts";
import { planUnits } from "../src/audio/player.ts";
import { pcmToWav } from "../src/audio/wav.ts";
import { allocateWordTimings } from "../src/audio/words.ts";
import { extractChunks } from "../src/text/extract.ts";
import type { SpeechChunk, SpeechEngine, SynthRequest, SynthResult } from "../src/audio/types.ts";

let failures = 0;
function check(name: string, cond: boolean, detail = ""): void {
	if (cond) console.log(`  ok   ${name}`);
	else {
		failures += 1;
		console.log(`  FAIL ${name} ${detail}`);
	}
}

const settle = async (): Promise<void> => {
	for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

function memoryStore(): AudioStore & { files: Map<string, { data: ArrayBuffer; mtime: number }>; writes: number } {
	const files = new Map<string, { data: ArrayBuffer; mtime: number }>();
	let clock = 0;
	return {
		files,
		writes: 0,
		async read(name) {
			return files.get(name)?.data ?? null;
		},
		async write(name, data) {
			this.writes += 1;
			files.set(name, { data, mtime: ++clock });
		},
		async remove(name) {
			files.delete(name);
		},
		async list() {
			return [...files.entries()].map(([name, f]) => ({ name, size: f.data.byteLength, mtime: f.mtime }));
		},
	};
}

/** A WAV of `ms` milliseconds at 24 kHz. */
function wavOf(ms: number): ArrayBuffer {
	return pcmToWav(new Int16Array(Math.round(24 * ms)).buffer, 24000);
}

function fakeEngine(opts: { ms?: number; hold?: boolean } = {}): {
	engine: SpeechEngine;
	calls: string[];
	release: () => void;
} {
	const calls: string[] = [];
	let releaseAll: Array<() => void> = [];
	const engine: SpeechEngine = {
		id: "kokoro",
		label: "fake",
		async isAvailable() {
			return { available: true };
		},
		async listVoices() {
			return [];
		},
		async selectVoice() {},
		async dispose() {},
		async synthesize(req: SynthRequest, signal: AbortSignal): Promise<SynthResult> {
			calls.push(req.chunk.text);
			if (opts.hold) {
				await new Promise<void>((resolve, reject) => {
					releaseAll.push(resolve);
					signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
				});
			}
			const ms = opts.ms ?? 1000;
			return { audio: wavOf(ms), sampleRate: 24000, durationMs: ms, words: allocateWordTimings(req.chunk, ms) };
		},
	};
	return {
		engine,
		calls,
		release: () => {
			const all = releaseAll;
			releaseAll = [];
			for (const r of all) r();
		},
	};
}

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

function chunksOf(src: string): SpeechChunk[] {
	return extractChunks(src, OPTS, undefined, "Notes/a.md");
}

const NOTE = Array.from({ length: 12 }, (_, i) => `Sentence number ${i} says a few words about the topic at hand.`).join(" ");

console.log("audioKey: same text and identity agree, anything else differs");
{
	const { sha256Hex } = await import("../src/audio/sha256.ts");
	check("sha256 of 'abc' is the FIPS 180-2 vector", sha256Hex("abc") === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
	check("sha256 of '' is the known empty digest", sha256Hex("") === "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
	check(
		"sha256 of a 56-byte message (two blocks of padding) is the FIPS vector",
		sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq") === "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
	);
		// Digest from node:crypto over the same string.
	check("sha256 hashes UTF-8, not UTF-16", sha256Hex("é") === "4a99557e4033c3539de2eb65472017cad5f9557f7a0625a09f1c3f6e2ba69c4c", sha256Hex("é"));
	const a = audioKey("voice-a|fast", "Hello there.");
	check("a key is 64 hex characters", /^[0-9a-f]{64}$/.test(a), a);
	check("the same input gives the same key", a === audioKey("voice-a|fast", "Hello there."));
	check("another voice gives another key", a !== audioKey("voice-b|fast", "Hello there."));
	check("other text gives another key", a !== audioKey("voice-a|fast", "Hello there!"));
}

console.log("AudioCache: put, has, get, usage, clear");
{
	const store = memoryStore();
	const cache = new AudioCache(store, () => 1_000_000);
	check("an empty cache has nothing", !(await cache.has("k1")) && (await cache.get("k1")) === null);
	await cache.put("k1", wavOf(100));
	check("a put passage is there", await cache.has("k1"));
	check("and comes back byte for byte", (await cache.get("k1"))?.byteLength === wavOf(100).byteLength);
	check("one file was written, named by its key", store.files.has("k1.wav") && store.writes === 1);
	const usage = await cache.usage();
	check("usage counts it", usage.passages === 1 && usage.bytes === wavOf(100).byteLength, JSON.stringify(usage));

	// A cache built later over the same folder finds what is on disk.
	const reopened = new AudioCache(store, () => 1_000_000);
	check("a new session finds the kept passage", await reopened.has("k1"));

	store.files.delete("k1.wav");
	check("a file removed behind its back is a miss, not an error", (await reopened.get("k1")) === null);
	check("and is forgotten", !(await reopened.has("k1")));

	await cache.put("k2", wavOf(100));
	await cache.clear();
	check("clear empties the folder", store.files.size === 0 && (await cache.usage()).passages === 0);
}

console.log("AudioCache: a full cache drops the passages used longest ago, never the newest");
{
	const store = memoryStore();
	const size = wavOf(100).byteLength;
	let now = 0;
	const cache = new AudioCache(store, () => size * 3, () => ++now);
	await cache.put("a", wavOf(100));
	await cache.put("b", wavOf(100));
	await cache.put("c", wavOf(100));
	await cache.get("a"); // a is now the most recently used
	await cache.put("d", wavOf(100));
	check("b, used longest ago, is gone", !(await cache.has("b")) && !store.files.has("b.wav"));
	check("a, read again, survives", await cache.has("a"));
	check("the new passage is kept", await cache.has("d"));
	check("the total fits the budget", (await cache.usage()).bytes <= size * 3, String((await cache.usage()).bytes));

	const tiny = new AudioCache(memoryStore(), () => 10);
	await tiny.put("big", wavOf(100));
	check("a passage bigger than the whole budget is still kept until the next one", await tiny.has("big"));
}

console.log("CachedEngine: the first read synthesises, the second plays kept audio");
{
	const store = memoryStore();
	const cache = new AudioCache(store, () => 100_000_000);
	const { engine, calls } = fakeEngine();
	let voice = "kokoro:af_heart";
	let keepReads = true;
	const cached = new CachedEngine(engine, cache, { identity: () => voice, keepReads: () => keepReads });
	const [chunk] = chunksOf("Read me twice, please.");
	const signal = new AbortController().signal;

	await cached.synthesize({ chunk: chunk! }, signal);
	await settle();
	check("a miss runs the model once", calls.length === 1);
	check("and keeps what it made", await cached.hasAudioFor(chunk!));
	const again = await cached.synthesize({ chunk: chunk! }, signal);
	check("a hit does not run the model", calls.length === 1, String(calls.length));
	check("a hit carries a word timeline", again.words.length === 4, JSON.stringify(again.words.map((w) => w.start)));
	check("and the WAV's own duration", Math.abs(again.durationMs - 1000) < 1, String(again.durationMs));

	voice = "kokoro:bm_george";
	check("another voice does not find it", !(await cached.hasAudioFor(chunk!)));
	await cached.synthesize({ chunk: chunk! }, signal);
	check("so the model runs for the new voice", calls.length === 2);

	keepReads = false;
	const [other] = chunksOf("Not kept, because reads are not kept.");
	await cached.synthesize({ chunk: other! }, signal);
	await settle();
	check("with keeping off a read is not kept", !(await cached.hasAudioFor(other!)));
	check("but generate keeps it anyway", (await cached.generate(other!, signal)) === "generated" && (await cached.hasAudioFor(other!)));
	check("and a second generate finds it", (await cached.generate(other!, signal)) === "kept");
}

console.log("CachedEngine: kept audio is highlighted from the note as it is now (non-negotiable 8)");
{
	const cache = new AudioCache(memoryStore(), () => 100_000_000);
	const { engine } = fakeEngine();
	const cached = new CachedEngine(engine, cache, { identity: () => "v", keepReads: () => true });
	const signal = new AbortController().signal;
	const before = chunksOf("A **bold** claim about words.")[0]!;
	await cached.synthesize({ chunk: before }, signal);
	await settle();
	// The same spoken text, now further down the note and with other markup:
	// the text is unchanged, so the kept audio is found, but every raw offset moved.
	const after = chunksOf("New first line.\n\nA *bold* claim about words.").find((c) => c.text === before.text)!;
	check("the edited note still has the passage", after !== undefined && after.sourceStart > before.sourceStart);
	const kept = await cached.synthesize({ chunk: after }, signal);
	const expected = allocateWordTimings(after, kept.durationMs);
	check(
		"word offsets come from the current chunk's sourceIndex, not the old one",
		JSON.stringify(kept.words) === JSON.stringify(expected),
		JSON.stringify(kept.words.map((w) => [w.sourceStart, w.sourceEnd])),
	);
	const bold = kept.words.find((w) => after.text.slice(w.start, w.end) === "bold")!;
	check("and point at the word in the edited note", bold.sourceStart === after.sourceIndex[bold.start], JSON.stringify(bold));
	check("timedResult is what a hit returns", JSON.stringify(timedResult(after, kept.audio).words) === JSON.stringify(kept.words));
}

console.log("CachedEngine: two requests for one passage share one synthesis");
{
	const cache = new AudioCache(memoryStore(), () => 100_000_000);
	const fake = fakeEngine({ hold: true });
	const cached = new CachedEngine(fake.engine, cache, { identity: () => "v", keepReads: () => true });
	const [chunk] = chunksOf("Shared between a read and a generate.");
	const first = new AbortController();
	const second = new AbortController();
	const a = cached.synthesize({ chunk: chunk! }, first.signal);
	await settle();
	const b = cached.synthesize({ chunk: chunk! }, second.signal);
	await settle();
	check("only one synthesis is started", fake.calls.length === 1, String(fake.calls.length));
	fake.release();
	await Promise.all([a, b]);
	check("both get audio", fake.calls.length === 1);

	// The first caller gives up: the one waiting with it asks again rather
	// than ending its own read on someone else's Stop.
	const [next] = chunksOf("Abandoned by the first caller only.");
	const owner = new AbortController();
	const joiner = new AbortController();
	const owned = cached.synthesize({ chunk: next! }, owner.signal).catch((e: Error) => e.name);
	await settle();
	const joined = cached.synthesize({ chunk: next! }, joiner.signal);
	await settle();
	owner.abort();
	await settle();
	check("the owner's request is aborted", (await owned) === "AbortError");
	check("the joiner started its own synthesis", fake.calls.length === 3, String(fake.calls.length));
	fake.release();
	const result = await joined;
	check("and got audio", result.audio.byteLength > 44);
}

console.log("pregenerate: every planned passage is kept once, in reading order");
{
	const cache = new AudioCache(memoryStore(), () => 100_000_000);
	const { engine, calls } = fakeEngine();
	const cached = new CachedEngine(engine, cache, { identity: () => "v", keepReads: () => false });
	const chunks = chunksOf(NOTE);
	const units = planUnits(chunks, 200);
	check("the note plans into several passages", units.length > 2, String(units.length));
	const seen: number[] = [];
	const done = await pregenerate(cached, chunks, 200, new AbortController().signal, (p) => seen.push(p.done));
	await settle();
	check("one synthesis per passage", calls.length === units.length, `${calls.length} vs ${units.length}`);
	check("the passages synthesised are the planned ones", JSON.stringify(calls) === JSON.stringify(units.map((u) => u.chunk.text)));
	check("progress counts up to the total", JSON.stringify(seen) === JSON.stringify(Array.from({ length: units.length + 1 }, (_, i) => i)));
	check("all are kept", (await Promise.all(units.map((u) => cached.hasAudioFor(u.chunk)))).every(Boolean));
	check("the result says none were kept before", done.done === units.length && done.alreadyKept === 0, JSON.stringify(done));

	// Edit one sentence: only its passage is made again.
	const edited = chunksOf(NOTE.replace("Sentence number 5 says", "Sentence number five says"));
	const before = calls.length;
	const again = await pregenerate(cached, edited, 200, new AbortController().signal, () => undefined);
	check("after an edit only the changed passage is synthesised", calls.length - before === 1, String(calls.length - before));
	check("and the rest are reported as already kept", again.alreadyKept === units.length - 1, JSON.stringify(again));
}

console.log("pregenerate: a Stop ends it; someone else's Stop does not");
{
	const cache = new AudioCache(memoryStore(), () => 100_000_000);
	const fake = fakeEngine({ hold: true });
	const cached = new CachedEngine(fake.engine, cache, { identity: () => "v", keepReads: () => true });
	const chunks = chunksOf(NOTE);
	const stop = new AbortController();
	const run = pregenerate(cached, chunks, 200, stop.signal, () => undefined).catch((e: Error) => e.name);
	await settle();
	stop.abort();
	check("its own Stop rejects with AbortError", (await run) === "AbortError");

	// The engine drops its whole queue on a read's Stop, which rejects this
	// run's passage without this run having been stopped.
	let rejectNext = 1;
	const flaky: typeof cached = Object.assign(Object.create(Object.getPrototypeOf(cached) as object) as typeof cached, cached);
	flaky.generate = async (chunk, signal) => {
		if (rejectNext-- > 0) throw new DOMException("Aborted", "AbortError");
		return await cached.generate(chunk, signal);
	};
	const ok = pregenerate(flaky, chunks.slice(0, 2), 200, new AbortController().signal, () => undefined);
	await settle();
	fake.release();
	await settle();
	fake.release();
	const result = await ok;
	check("a foreign cancel is retried and the run completes", result.done === result.total, JSON.stringify(result));
}

console.log("pregenerate: two workers share the passages, each made once, and keep them in one cache");
{
	const cache = new AudioCache(memoryStore(), () => 100_000_000);
	const main = fakeEngine();
	const second = fakeEngine();
	const cached = new CachedEngine(main.engine, cache, { identity: () => "v", keepReads: () => false });
	const chunks = chunksOf(NOTE);
	const units = planUnits(chunks, 200);
	const viaSecond = { generate: (chunk: SpeechChunk, signal: AbortSignal) => cached.generate(chunk, signal, second.engine) };
	const seen: number[] = [];
	const done = await pregenerate([cached, viaSecond], chunks, 200, new AbortController().signal, (p) => seen.push(p.done));
	await settle();
	const all = [...main.calls, ...second.calls];
	check("every passage synthesised exactly once across both", all.length === units.length && new Set(all).size === units.length, `${main.calls.length} + ${second.calls.length} vs ${units.length}`);
	check("both workers took passages", main.calls.length > 0 && second.calls.length > 0, `${main.calls.length} / ${second.calls.length}`);
	check("the first two passages went out first", JSON.stringify([main.calls[0], second.calls[0]].sort()) === JSON.stringify([units[0]!.chunk.text, units[1]!.chunk.text].sort()));
	check("all are kept in the shared cache", (await Promise.all(units.map((u) => cached.hasAudioFor(u.chunk)))).every(Boolean));
	check("progress counts up to the total", seen[seen.length - 1] === units.length && done.done === units.length, JSON.stringify(seen));
}

console.log("pregenerate: one worker's failure ends the run with that failure");
{
	const cache = new AudioCache(memoryStore(), () => 100_000_000);
	const main = fakeEngine({ hold: true });
	const cached = new CachedEngine(main.engine, cache, { identity: () => "v", keepReads: () => true });
	const broken = {
		generate: async (): Promise<"kept" | "generated"> => {
			throw new Error("worker crashed");
		},
	};
	const result = await pregenerate([cached, broken], chunksOf(NOTE), 200, new AbortController().signal, () => undefined).then(
		() => "resolved",
		(e: Error) => e.message,
	);
	check("rejects with the real error, not the AbortError it caused", result === "worker crashed", result);
	// The fake holds every synthesis until released and is never released here,
	// so settling at all means the other worker was aborted, not awaited.
	check("the other worker stopped without being waited on", main.calls.length <= 1, String(main.calls.length));
}

console.log("");
if (failures > 0) {
	console.log(`${failures} FAILURE(S)`);
	process.exit(1);
}
console.log("all audioCache tests passed");
