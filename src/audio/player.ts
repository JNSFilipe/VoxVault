import { Emitter } from "./emitter";
import { WAV_MIME, pcmToWav } from "./wav";
import { wordAt } from "./words";
import { startsParagraph } from "./paragraphs";
import type { SpeechEngine, SpeechChunk, SynthResult, WordTiming } from "./types";

/**
 * Playback of a chunk queue.
 *
 * The engine hands back a finished WAV plus a word timeline; the player drives
 * an <audio> element and highlights by polling `audio.currentTime` against
 * that timeline, rather than by playback events. That is what makes word
 * highlighting work the same whether the audio was just synthesised or comes
 * out of the audio cache.
 */

export type PlayerState = "idle" | "preparing" | "playing" | "paused" | "finished";

export interface PlayerEvents extends Record<string, unknown> {
	state: PlayerState;
	/** Active word, or null when nothing is highlighted. */
	word: { chunkIndex: number; wordIndex: number; timing: WordTiming; rev?: number } | null;
	/** Active chunk (sentence) for sentence-level highlighting. */
	chunk: SpeechChunk | null;
	progress: { chunkIndex: number; total: number };
	/**
	 * Whether the player is waiting for audio that is not ready yet, with
	 * nothing audible: at the start of a read, or when synthesis has fallen
	 * behind playback. Emitted only on change.
	 */
	generating: boolean;
	/**
	 * Playback rate, emitted only when it changes. The control bar and the
	 * settings slider both observe this rather than each other (srs.md
	 * R-M16), and emitting only on change is what stops a slider that writes
	 * the value back from looping.
	 */
	rate: number;
	/** Timer countdown in milliseconds remaining, emitted on each tick while running. */
	timer: number;
	/** Timer expired event, emitted when the timer reaches zero. */
	timerExpired: void;
	finished: void;
	error: Error;
}

export interface PlayerOptions {
	/** How many upcoming passages to synthesise ahead of playback. */
	bufferAhead?: number;
	/**
	 * Longest text, in characters, submitted to an engine as one utterance.
	 *
	 * The queue holds sentences, which is what the reader counts, previews and
	 * skips through. Speaking each one as its own utterance pauses after every
	 * sentence, so consecutive sentences of one paragraph are joined into a
	 * single utterance up to this length and the sentence cursor follows the
	 * words as they are spoken. 0 (the default) turns joining off.
	 */
	groupChars?: number;
}

/** An utterance ("passage"): sentences `first`..`last` of the queue, joined. */
export interface Unit {
	first: number;
	last: number;
	chunk: SpeechChunk;
}

/**
 * The first passage of a note is kept short so speech starts quickly: a whole
 * paragraph is many seconds of synthesis before any sound. A read that starts
 * mid-note and finds no kept audio gets the same treatment.
 */
export const FIRST_UNIT_CHARS = 240;

/** How long audio may be missing before the wait is announced; shorter waits are not worth a flicker. */
const GENERATING_SHOW_MS = 150;

/**
 * How far before the first word of a sentence playback starts, when a read
 * begins inside a kept passage. Word times are apportioned by syllable, not
 * measured, so starting exactly on the estimate can clip the first sound.
 */
const SEEK_PREROLL_MS = 150;

const BUFFER_AHEAD_MIN = 0;
const BUFFER_AHEAD_MAX = 8;
const BUFFER_AHEAD_DEFAULT = 2;

/**
 * An integer look-ahead in range, or the default.
 *
 * Deliberately the same rule `normaliseSettings` applies to the stored value,
 * and deliberately not imported from there: the player knows nothing about
 * settings, and a dependency that way round would drag plugin data into the
 * audio layer. If the range moves, it moves in both places.
 */
function normaliseBufferAhead(value: unknown): number {
	const n = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(n)) return BUFFER_AHEAD_DEFAULT;
	return Math.round(Math.max(BUFFER_AHEAD_MIN, Math.min(BUFFER_AHEAD_MAX, n)));
}

/**
 * Split a queue into passages, always from its first sentence.
 *
 * The split depends only on the chunks, never on where a read starts. That is
 * what lets the audio cache work: a passage synthesised during one read, or
 * by "Generate audio", has exactly the same text the next time, so its kept
 * audio is found whichever sentence the next read starts at.
 *
 * Joining stops at a different block, at a gap in the source wider than a
 * space or one line break, at `groupChars`, and for a chunk carrying segmenter
 * word spans, whose offsets would have to be rebased. The first passage is
 * capped at `FIRST_UNIT_CHARS`.
 */
export function planUnits(chunks: readonly SpeechChunk[], groupChars: number): Unit[] {
	const units: Unit[] = [];
	let start = 0;
	while (start < chunks.length) {
		const unit = joinRange(chunks, start, chunks.length - 1, start === 0 ? Math.min(groupChars, FIRST_UNIT_CHARS) : groupChars);
		units.push(unit);
		start = unit.last + 1;
	}
	return units;
}

/** The passage starting at `start`, joined no further than `limit` or `maxChars`. */
function joinRange(chunks: readonly SpeechChunk[], start: number, limit: number, maxChars: number): Unit {
	const first = chunks[start]!;
	let last = start;
	let length = first.text.length;
	const joinable = maxChars > 0 && first.blockType !== "heading" && first.wordSpans === undefined;
	if (joinable) {
		while (last < limit) {
			const next = chunks[last + 1]!;
			if (next.wordSpans !== undefined || startsParagraph(chunks, last + 1)) break;
			if (length + 1 + next.text.length > Math.max(maxChars, first.text.length)) break;
			length += 1 + next.text.length;
			last += 1;
		}
	}
	return {
		first: start,
		last,
		chunk: last === start ? first : joinChunks(chunks.slice(start, last + 1)),
	};
}

let silentUrl: string | null = null;

/** 50 ms of silence as a WAV data URL, built once. */
function silentWavUrl(): string {
	if (silentUrl) return silentUrl;
	const bytes = new Uint8Array(pcmToWav(new Int16Array(1200).buffer, 24000));
	let binary = "";
	for (const b of bytes) binary += String.fromCharCode(b);
	silentUrl = `data:${WAV_MIME};base64,${btoa(binary)}`;
	return silentUrl;
}

/**
 * Let `el` play later, from code that runs after an await.
 *
 * WebKit on iOS, and an Android WebView that requires a gesture for media,
 * only let a media element play once it has been played inside a user
 * gesture. A read reaches `play()` after extraction, a voice check and often a
 * model load, long after the tap. Playing a silent clip here, synchronously in
 * the tap's handler, marks the element as allowed. Harmless where autoplay is
 * already allowed, as on desktop. Returns false if the element was busy.
 */
export function unlockMediaElement(el: HTMLAudioElement): boolean {
	if (el.src && !el.paused) return false;
	const url = silentWavUrl();
	el.src = url;
	const played = el.play() as Promise<void> | undefined;
	void played
		?.then(() => {
			// Only if nothing real has been loaded since.
			if (el.src === url) el.pause();
		})
		.catch(() => undefined);
	return true;
}

function unitKey(unit: Unit): string {
	return `${unit.first}:${unit.last}`;
}

export class Player {
	private readonly emitter = new Emitter<PlayerEvents>();
	private readonly audio: HTMLAudioElement;
	/** Not readonly: the Look ahead slider changes this mid-session (setBufferAhead). */
	private bufferAhead: number;

	private chunks: SpeechChunk[] = [];
	private engine: SpeechEngine | null = null;
	private rate = 1;
	private timerMs: number = 0;
	private timerInterval: number | null = null;
	private timerStartedAt: number = 0;

	private index = 0;
	/** The queue's passages (`planUnits`), built on first use and dropped with the queue. */
	private plan: Unit[] | null = null;
	/** For each sentence, the index into `plan` of the passage holding it. */
	private planIndex: number[] = [];
	/** The passage being prepared or spoken; null when none. */
	private current: Unit | null = null;
	private readonly groupChars: number;
	/**
	 * A fresh extraction of the note that takes over at the next utterance
	 * boundary, set by `queueReplacement`. Only one is kept; a newer one wins.
	 */
	private replacement: { chunks: SpeechChunk[]; resume: (last: SpeechChunk) => number } | null = null;
	/** The utterance playback is waiting on, once the wait is long enough to show. */
	private awaitingAudio: number | null = null;
	/** Audio is sounding from the element right now (false in the gaps between utterances). */
	private audioActive = false;
	/**
	 * The user paused while no audio was sounding (before the first sentence, or
	 * while synthesis was behind). The next utterance is made ready but not
	 * started until resume().
	 */
	private holdStart = false;
	/** Held audio is ready and waiting for resume(). */
	private heldForResume = false;
	private state: PlayerState = "idle";
	/**
	 * Session scope: aborted only by stop(). Synthesis and prefetches hang off
	 * this, so a replay does not throw away audio that is still valid.
	 */
	private controller: AbortController | null = null;
	/**
	 * Scope of the passage currently being played, linked to the session. A
	 * replay aborts only this, which stops the <audio> element.
	 */
	private chunkScope: LinkedScope | null = null;
	private runToken = 0;

	/** Synthesised results, keyed by `unitKey`. */
	private pending = new Map<string, Promise<SynthResult>>();
	/** Object URLs to revoke once their passage is done with. */
	private objectUrls = new Map<string, string>();

	private wordTimings: WordTiming[] = [];
	private currentWord = -1;
	private frame: number | null = null;

	constructor(options: PlayerOptions = {}) {
		this.bufferAhead = normaliseBufferAhead(options.bufferAhead);
		this.groupChars = Math.max(0, Math.floor(options.groupChars ?? 0));
		this.audio = new Audio();
		this.audio.preload = "auto";
	}

	on<K extends keyof PlayerEvents>(event: K, fn: (payload: PlayerEvents[K]) => void): () => void {
		return this.emitter.on(event, fn);
	}

	getState(): PlayerState {
		return this.state;
	}

	/**
	 * Call synchronously from the handler of the tap or click that starts a
	 * read, before anything is awaited (`unlockMediaElement`).
	 */
	unlockAudio(): void {
		if (this.state === "playing") return;
		unlockMediaElement(this.audio);
	}

	getIndex(): number {
		return this.index;
	}

	/**
	 * The note this player is reading, or "" before the first play().
	 *
	 * Every chunk of one extraction carries the same path, so the first is
	 * enough. A caller asks the player rather than the workspace: a read that
	 * outlives the note being in front would otherwise record its progress
	 * against whichever note happens to be active now.
	 *
	 * Deliberately not cleared by stop(): the position throttle's trailing
	 * flush runs on the state change that stop() causes, so the queue has to
	 * still be there when it does (NRL-51).
	 */
	getFilePath(): string {
		return this.chunks[0]?.filePath ?? "";
	}

	/**
	 * One chunk of the queue by index, or undefined if there is none.
	 *
	 * A single chunk rather than the array, so `chunks` stays private the way
	 * getIndex() already implies.
	 */
	getChunk(index: number): SpeechChunk | undefined {
		return this.chunks[index];
	}

	/**
	 * The whole queue, read-only. Reading view highlighting aligns every
	 * spoken word of a section at once, and keys its cache on this array, so
	 * a new read (a new array) is a new alignment.
	 */
	getChunks(): readonly SpeechChunk[] {
		return this.chunks;
	}

	/** How many chunks the queue holds; 0 before the first play(). */
	getChunkCount(): number {
		return this.chunks.length;
	}

	/**
	 * Begin reading `chunks`. Replaces any current playback.
	 *
	 * `startAt` is a source offset, so a caller can resume mid-document.
	 */
	async play(engine: SpeechEngine, chunks: SpeechChunk[], rate: number, startAtSource = -1): Promise<void> {
		this.stop();

		let start = 0;
		if (startAtSource >= 0) {
			// Land on the first chunk that has not already been passed.
			//
			// `sourceEnd >` rather than a containment test is the point: an offset
			// inside a span nothing was spoken from (a skipped code block, a
			// skipped table) belongs to the chunk after it, which is the nearest
			// valid position.
			const found = chunks.findIndex((c) => c.sourceEnd > startAtSource);
			// Past the end is the LAST chunk, not the first. A stored offset from a
			// longer version of the note must resume at the end rather than
			// restart from the top (srs.md, R-M12 Reading Position).
			start = found === -1 ? chunks.length - 1 : found;
		}
		// ORDERING IS LOAD BEARING: for an empty queue `chunks.length - 1` is -1,
		// which is harmless only because this returns before `this.index = start`.
		if (chunks.length === 0) {
			this.setState("finished");
			return;
		}

		this.engine = engine;
		this.chunks = chunks;
		this.resetPlan();
		this.replacement = null;
		this.setRate(rate || 1);
		this.index = start;
		this.currentWord = -1;

		this.controller = new AbortController();
		const token = ++this.runToken;

		this.setState("preparing");
		this.emitter.emit("progress", { chunkIndex: this.index, total: this.chunks.length });

		await this.startRun(token);
	}

	/** Run the queue from `this.index`, turning failures into an error event. */
	private async startRun(token: number): Promise<void> {
		try {
			await this.run(token);
		} catch (err) {
			if (token !== this.runToken) return; // superseded by a newer play() or replay
			if (err instanceof DOMException && err.name === "AbortError") return;
			this.setState("idle");
			this.emitter.emit("error", err instanceof Error ? err : new Error(String(err)));
		}
	}

	private async run(token: number): Promise<void> {
		const engine = this.engine;
		const session = this.controller?.signal;
		if (!engine || !session) return;

		let firstOfRun = true;
		while (this.index < this.chunks.length && token === this.runToken) {
			if (session.aborted) return;

			const index = this.index;
			const unit = firstOfRun ? await this.firstUnitAt(index) : this.unitAt(index);
			if (token !== this.runToken || session.aborted) return;
			firstOfRun = false;
			this.current = unit;
			this.primeBuffer(unit);

			const scope = linkedScope(session);
			this.chunkScope = scope;
			const signal = scope.signal;
			try {
				// Synthesis is shared with prefetch and stays valid across a replay,
				// so it only answers to the session.
				const result = await this.awaitSynthesis(unit, session);
				if (token !== this.runToken || signal.aborted) return;

				this.announcePlaying(index);
				await this.playBuffer(unit, result.audio, result.words, result.durationMs, this.seekFor(unit, index, result.words), signal);
			} finally {
				scope.release();
				if (this.chunkScope === scope) this.chunkScope = null;
			}

			this.clearWordState();
			this.revokeUrl(unit);
			if (token !== this.runToken) return;
			const replacement = this.replacement;
			if (replacement) {
				// The note was edited while this utterance was spoken, and a fresh
				// extraction is waiting. This boundary is the one place the queue
				// can change without cutting speech off: continue from the
				// sentence after the one just finished, in the new queue.
				this.replacement = null;
				const last = this.chunks[unit.last];
				const at = last ? replacement.resume(last) : 0;
				this.chunks = replacement.chunks;
				this.resetPlan();
				this.pending.clear();
				this.index = Math.max(0, Math.min(at, this.chunks.length));
				if (this.index < this.chunks.length) {
					this.emitter.emit("progress", { chunkIndex: this.index, total: this.chunks.length });
				}
			} else {
				// The whole utterance is done, whichever sentence the cursor had
				// reached inside it.
				this.index = unit.last + 1;
			}
		}

		if (token === this.runToken) {
			this.setState("finished");
			this.emitter.emit("finished", undefined);
		}
	}

	private announcePlaying(index: number): void {
		// Not when the user paused before this audio existed: it stays paused.
		if (!this.holdStart) this.setState("playing");
		this.emitter.emit("progress", { chunkIndex: index, total: this.chunks.length });
		const chunk = this.chunks[index] || null;
		this.emitter.emit("chunk", chunk);
	}

	private resetPlan(): void {
		this.plan = null;
		this.planIndex = [];
		this.current = null;
	}

	/** The planned passage holding sentence `index`. */
	private plannedUnit(index: number): Unit {
		if (!this.plan) {
			this.plan = planUnits(this.chunks, this.groupChars);
			this.planIndex = [];
			this.plan.forEach((unit, i) => {
				for (let s = unit.first; s <= unit.last; s++) this.planIndex[s] = i;
			});
		}
		const unit = this.plan[this.planIndex[index] ?? -1];
		if (!unit) throw new Error("Player has nothing to play");
		return unit;
	}

	/**
	 * The passage to speak at `index` in the middle of a run: the planned one
	 * when `index` starts it, otherwise the rest of the planned one from
	 * `index`. Prefetch and playback both come through here, so they agree.
	 */
	private unitAt(index: number): Unit {
		const planned = this.plannedUnit(index);
		if (planned.first === index) return planned;
		return joinRange(this.chunks, index, planned.last, Number.POSITIVE_INFINITY);
	}

	/**
	 * The passage a run starts with.
	 *
	 * When the planned passage holding `index` already has kept audio, it is
	 * played whole and `seekFor` starts it at this sentence: that is a read
	 * resuming mid-passage starting at once instead of waiting for synthesis.
	 * Otherwise a short passage from `index` is synthesised, so speech starts
	 * quickly; the run is back on the plan at the next planned passage.
	 */
	private async firstUnitAt(index: number): Promise<Unit> {
		const planned = this.plannedUnit(index);
		if (planned.first === index && planned.chunk.text.length <= FIRST_UNIT_CHARS) return planned;
		const kept = await this.engine?.hasAudioFor?.(planned.chunk).catch(() => false);
		if (kept) return planned;
		return joinRange(this.chunks, index, planned.last, Math.min(this.groupChars, FIRST_UNIT_CHARS));
	}

	/**
	 * Where in a passage's audio to start, in seconds: at the first word of
	 * sentence `index`, which is later than 0 only when a run started inside a
	 * kept passage.
	 */
	private seekFor(unit: Unit, index: number, words: readonly WordTiming[]): number {
		if (index <= unit.first) return 0;
		const from = this.chunks[index]?.sourceStart ?? 0;
		const word = words.find((w) => w.sourceStart >= from);
		if (!word) return 0;
		return Math.max(0, word.offsetMs - SEEK_PREROLL_MS) / 1000;
	}

	/**
	 * Wait for a passage's audio, telling listeners if the wait is long.
	 *
	 * A prefetched or kept passage is usually ready at once, so "waiting" is
	 * only announced after a short delay; without it the status would flicker
	 * on every sentence.
	 */
	private async awaitSynthesis(unit: Unit, signal: AbortSignal): Promise<SynthResult> {
		const pending = this.synthesize(unit, signal);
		const timer = window.setTimeout(() => {
			this.awaitingAudio = unit.first;
			this.emitGenerating();
		}, GENERATING_SHOW_MS);
		try {
			return await pending;
		} finally {
			window.clearTimeout(timer);
			this.clearGenerating();
		}
	}

	private emitGenerating(): void {
		this.emitter.emit("generating", this.awaitingAudio !== null);
	}

	/** Stop reporting a wait, if one was being reported. */
	private clearGenerating(): void {
		if (this.awaitingAudio === null) return;
		this.awaitingAudio = null;
		this.emitGenerating();
	}

	/** Synthesise a passage, caching the promise so prefetch and playback share it. */
	private synthesize(unit: Unit, signal: AbortSignal): Promise<SynthResult> {
		const key = unitKey(unit);
		const existing = this.pending.get(key);
		if (existing) return existing;

		const engine = this.engine;
		if (!engine) throw new Error("Player has nothing to play");

		// The engine renders at natural speed and the player applies the rate
		// at playback (non-negotiable 9), which keeps a speed change instant and
		// leaves already-synthesised and kept audio valid.
		const promise = engine.synthesize({ chunk: unit.chunk }, signal);
		this.pending.set(key, promise);

		// A failed prefetch should not poison the queue: drop it so the
		// playback path can retry and report the real error.
		promise.catch(() => {
			if (this.pending.get(key) === promise) this.pending.delete(key);
		});

		return promise;
	}

	/** Kick off synthesis for `from` and the next few passages after it. */
	private primeBuffer(from: Unit): void {
		// A replacement is waiting: audio for the old queue would be thrown away.
		if (this.replacement) return;
		let unit: Unit | null = from;
		for (let n = 0; n <= this.bufferAhead && unit; n++) {
			if (!this.pending.has(unitKey(unit))) {
				void this.synthesize(unit, this.controller?.signal ?? new AbortController().signal).catch(
					() => undefined,
				);
			}
			const next: number = unit.last + 1;
			unit = next < this.chunks.length ? this.unitAt(next) : null;
		}
	}

	/**
	 * Move the sentence cursor to the sentence the spoken word is in.
	 *
	 * A passage spans several sentences, so playback does not tell us which one
	 * is being read; the words do. Each carries the note offset it came from,
	 * and the sentence is the last one starting at or before it. Only moves
	 * forward and only inside the current passage.
	 */
	private followWord(sourceStart: number): void {
		const unit = this.current;
		if (!unit || unit.last === unit.first) return;
		let at = Math.max(this.index, unit.first);
		while (at < unit.last && this.chunks[at + 1]!.sourceStart <= sourceStart) at += 1;
		if (at === this.index) return;
		this.index = at;
		this.emitter.emit("progress", { chunkIndex: at, total: this.chunks.length });
		this.emitter.emit("chunk", this.chunks[at] ?? null);
	}

	private async playBuffer(
		unit: Unit,
		audio: ArrayBuffer,
		words: WordTiming[],
		durationMs: number,
		startAt: number,
		signal: AbortSignal,
	): Promise<void> {
		const url = URL.createObjectURL(new Blob([audio], { type: WAV_MIME }));
		this.objectUrls.set(unitKey(unit), url);

		this.wordTimings = words;
		this.currentWord = -1;

		this.audio.src = url;
		this.audio.playbackRate = this.rate;
		if (startAt > 0) this.audio.currentTime = startAt;
		console.debug(
			`[Local TTS Reader] playing passage ${unit.first + 1}-${unit.last + 1}: ${audio.byteLength} bytes, ~${Math.round(durationMs)} ms, rate ${this.rate}`,
		);

		await new Promise<void>((resolve, reject) => {
			const cleanup = (): void => {
				this.audioActive = false;
				this.audio.removeEventListener("ended", onEnded);
				this.audio.removeEventListener("error", onError);
				signal.removeEventListener("abort", onAbort);
				if (this.frame !== null) cancelAnimationFrame(this.frame);
				this.frame = null;
			};
			const onEnded = (): void => {
				cleanup();
				resolve();
			};
			const onError = (): void => {
				cleanup();
				reject(new Error("Audio playback failed"));
			};
			const onAbort = (): void => {
				cleanup();
				this.audio.pause();
				reject(new DOMException("Aborted", "AbortError"));
			};

			this.audio.addEventListener("ended", onEnded, { once: true });
			this.audio.addEventListener("error", onError, { once: true });
			signal.addEventListener("abort", onAbort, { once: true });

			if (this.holdStart) {
				// Paused before this audio was ready: it waits for resume().
				this.heldForResume = true;
			} else {
				this.audioActive = true;
				this.audio.play().catch((err: unknown) => {
					cleanup();
					reject(
						err instanceof Error
							? new Error(`Could not start audio playback: ${err.message}`)
							: new Error("Could not start audio playback"),
					);
				});
			}

			this.tick();
		});
	}

	/** rAF loop: map currentTime to a word and emit on change. */
	private tick = (): void => {
		if (this.state !== "playing") return;

		if (this.wordTimings.length > 0) {
			const active = wordAt(this.wordTimings, this.audio.currentTime * 1000);
			if (active !== this.currentWord) {
				this.currentWord = active;
				if (active !== -1) this.followWord(this.wordTimings[active]!.sourceStart);
				this.emitter.emit(
					"word",
					active === -1
						? null
						: {
								chunkIndex: this.index,
								wordIndex: active,
								timing: this.wordTimings[active]!,
								rev: this.current?.chunk.rev,
							},
				);
			}
		}

		this.frame = window.requestAnimationFrame(this.tick);
	};

	private clearWordState(): void {
		this.wordTimings = [];
		this.currentWord = -1;
		if (this.frame !== null) {
			cancelAnimationFrame(this.frame);
			this.frame = null;
		}
	}

	private revokeUrl(unit: Unit): void {
		const key = unitKey(unit);
		const url = this.objectUrls.get(key);
		if (url) {
			URL.revokeObjectURL(url);
			this.objectUrls.delete(key);
		}
	}

	pause(): void {
		// Nothing is sounding yet (the first passage is still being made, or
		// synthesis has fallen behind): pausing holds the next audio back rather
		// than stopping anything.
		if (!this.audioActive && (this.state === "preparing" || this.state === "playing")) {
			this.holdStart = true;
			this.setState("paused");
			return;
		}
		if (this.state !== "playing") return;
		this.audio.pause();
		this.setState("paused");
	}

	async resume(): Promise<void> {
		if (this.state !== "paused") return;

		if (this.holdStart) {
			this.holdStart = false;
			// Resumed before the audio was ready: back to waiting for it.
			if (!this.heldForResume) {
				this.setState("preparing");
				return;
			}
			// The audio was ready and held: start it below, like any resume.
			this.heldForResume = false;
			this.audioActive = true;
		}

		// A real HTMLAudioElement resolves play() asynchronously, so a stop()
		// or a fresh play() can land before either callback runs. Everything
		// below belongs to the run that was paused: reviving its state is
		// wrong, and priming its buffer is worse, because stop() has already
		// cleared `pending`, called cancelPending() and nulled the controller,
		// so the work would be un-abortable and nobody would ever await it.
		const token = this.runToken;
		void this.audio
			.play()
			.then(() => {
				if (token !== this.runToken) return;
				this.setState("playing");
				// A Look ahead change made while paused was stored but not acted
				// on, because a paused player should not start work it may never
				// need. This is that moment.
				if (this.current) this.primeBuffer(this.current);
				this.tick();
			})
			.catch((err: unknown) => {
				// A rejection that arrives after this run was superseded belongs
				// to nobody, and stop() here would tear down the NEWER playback.
				if (token !== this.runToken) return;
				// Without this the player sat in "paused" forever with an
				// unhandled rejection and no way back.
				this.emitter.emit(
					"error",
					err instanceof Error
						? new Error(`Could not resume audio playback: ${err.message}`)
						: new Error("Could not resume audio playback"),
				);
				this.stop();
			});
	}

	toggle(): void {
		if (this.state === "playing" || this.state === "preparing") this.pause();
		else if (this.state === "paused") void this.resume();
	}

	/**
	 * Change the playback rate immediately, mid-passage if necessary.
	 *
	 * `HTMLAudioElement.playbackRate` applies live, and the word-highlight
	 * timeline needs no adjustment: it is driven by `audio.currentTime`, which
	 * already accounts for the new rate.
	 */
	setRate(rate: number): void {
		this.audio.playbackRate = rate;
		if (rate === this.rate) return;
		this.rate = rate;
		this.emitter.emit("rate", rate);
	}

	getRate(): number {
		return this.rate;
	}

	/**
	 * Set a sleep timer that stops playback after the specified duration.
	 *
	 * When ms > 0, starts a countdown interval. When it reaches 0, calls expireTimer().
	 * When ms === 0, cancels any running timer.
	 */
	setTimer(ms: number): void {
		if (this.timerInterval !== null) {
			window.clearInterval(this.timerInterval);
			this.timerInterval = null;
		}

		if (ms <= 0) {
			this.timerMs = 0;
			this.emitter.emit("timer", 0);
			return;
		}

		this.timerMs = ms;
		this.timerStartedAt = Date.now();
		this.emitter.emit("timer", ms);

		this.timerInterval = window.setInterval(() => {
			const remaining = Math.max(0, this.timerStartedAt + this.timerMs - Date.now());
			this.emitter.emit("timer", remaining);

			if (remaining <= 0) {
				this.expireTimer();
			}
		}, 100);
	}

	getTimer(): number {
		if (this.timerMs <= 0) return 0;
		return Math.max(0, this.timerStartedAt + this.timerMs - Date.now());
	}

	private expireTimer(): void {
		if (this.timerInterval !== null) {
			window.clearInterval(this.timerInterval);
			this.timerInterval = null;
		}
		this.timerMs = 0;
		this.emitter.emit("timer", 0);
		this.emitter.emit("timerExpired", undefined);
		if (this.state === "playing") {
			this.stop();
		}
	}

	/**
	 * Change how many passages are synthesised ahead of the one playing.
	 *
	 * Raising it fills the wider window at once while preparing or playing;
	 * while paused the value is stored and resume() fills it; while idle or
	 * finished the next play() picks it up through run()'s own priming.
	 *
	 * Lowering it is deliberately passive. `primeBuffer` only ever adds, and
	 * skips anything already in `pending`, so a smaller window stops further
	 * excess prefetch without aborting synthesis the session already shares.
	 */
	setBufferAhead(count: number): void {
		this.bufferAhead = normaliseBufferAhead(count);
		if ((this.state === "preparing" || this.state === "playing") && this.current) this.primeBuffer(this.current);
	}

	getBufferAhead(): number {
		return this.bufferAhead;
	}

	/**
	 * Hand the player a fresh extraction of the note being read, to take over
	 * when the passage now playing ends.
	 *
	 * The note was edited, so the queue's text and offsets are stale and new
	 * sentences are missing. Swapping the queue mid-passage would cut speech
	 * off or leave the sentence cursor pointing into the wrong array, so the
	 * swap waits for the boundary. `resume` is asked, with the last sentence of
	 * the passage that just finished, which index of `chunks` to continue
	 * from. Returns false when nothing is being read.
	 */
	queueReplacement(chunks: SpeechChunk[], resume: (last: SpeechChunk) => number): boolean {
		if (this.state === "idle" || this.state === "finished") return false;
		this.replacement = { chunks, resume };
		return true;
	}

	/**
	 * Restart the current sentence from the beginning.
	 *
	 * The queue and the index are left alone, so the position readout does not
	 * move. Only the current passage's scope is aborted: prefetched audio for
	 * later passages is still valid, and the current passage's own audio is
	 * reused rather than synthesised again.
	 */
	async replayCurrent(): Promise<void> {
		if (this.state === "idle" || this.state === "finished") return;
		if (!this.engine || !this.controller) return;
		if (this.index < 0 || this.index >= this.chunks.length) return;
		await this.restartCurrent();
	}

	async next(): Promise<void> {
		if (this.state === "idle" || this.state === "finished") return;
		if (!this.engine || !this.controller) return;
		if (this.index >= this.chunks.length - 1) return;
		this.index += 1;
		await this.restartCurrent();
	}

	/** Jump to the chunk at `index` and speak it from its start. */
	async jumpTo(index: number): Promise<void> {
		if (this.state === "idle" || this.state === "finished") return;
		if (!this.engine || !this.controller) return;
		if (index < 0 || index >= this.chunks.length || index === this.index) return;
		this.index = index;
		await this.restartCurrent();
	}

	async previous(): Promise<void> {
		if (this.state === "idle" || this.state === "finished") return;
		if (!this.engine || !this.controller) return;
		if (this.index <= 0) return;
		this.index -= 1;
		await this.restartCurrent();
	}

	/** Cut the current passage off and speak again from the sentence at the cursor. */
	private async restartCurrent(): Promise<void> {
		if (!this.engine || !this.controller) return;
		const index = this.index;

		this.tearDownCurrentChunk();

		this.setState("preparing");
		this.emitter.emit("progress", { chunkIndex: index, total: this.chunks.length });

		await this.startRun(this.runToken);
	}

	/**
	 * Abandon the passage in flight while keeping the queue and the index.
	 *
	 * Bumping the token is load bearing, not bookkeeping. Without it the
	 * superseded run() iteration comes back from its await and runs
	 * `this.index = unit.last + 1`, so a replay silently eats a sentence.
	 *
	 * The session controller is deliberately untouched, and
	 * `engine.cancelPending()` is not called: stop() discards queued work, a
	 * replay wants it kept.
	 */
	private tearDownCurrentChunk(): void {
		this.runToken += 1;
		this.holdStart = false;
		this.heldForResume = false;
		this.chunkScope?.abort();
		this.chunkScope = null;

		// The superseded run bailed out before revoking, and playBuffer is
		// about to register a fresh URL for this passage.
		if (this.current) this.revokeUrl(this.current);
		this.current = null;
		this.clearWordState();
		this.emitter.emit("word", null);
		this.audio.pause();
	}

	stop(): void {
		this.runToken += 1;
		this.chunkScope?.abort();
		this.chunkScope = null;
		this.controller?.abort();
		this.controller = null;
		this.audio.pause();
		this.audio.removeAttribute("src");
		this.pending.clear();
		this.plan = null;
		this.planIndex = [];
		this.current = null;
		this.replacement = null;
		this.holdStart = false;
		this.heldForResume = false;
		this.audioActive = false;
		this.clearGenerating();
		// Aborting our own promises does not reach an engine that keeps its own
		// work queue. Without this, restarting playback lands behind every
		// passage the user already walked away from.
		this.engine?.cancelPending?.();
		for (const url of this.objectUrls.values()) URL.revokeObjectURL(url);
		this.objectUrls.clear();
		this.clearWordState();
		if (this.timerInterval !== null) {
			window.clearInterval(this.timerInterval);
			this.timerInterval = null;
		}
		this.timerMs = 0;
		this.setState("idle");
	}

	private setState(state: PlayerState): void {
		if (this.state === state) return;
		this.state = state;
		this.emitter.emit("state", state);
	}

	dispose(): void {
		this.stop();
		this.emitter.clear();
	}
}

interface LinkedScope {
	readonly signal: AbortSignal;
	abort(): void;
	/** Detach from the parent once the scope is finished with. */
	release(): void;
}

/**
 * An abort scope that also aborts when `parent` does.
 *
 * Not AbortSignal.any: that is missing from the older mobile WebViews this
 * plugin still runs in. The parent is the session signal, which outlives
 * hundreds of passages, so each scope removes its listener when released
 * rather than piling them up.
 */
function linkedScope(parent: AbortSignal): LinkedScope {
	const controller = new AbortController();
	const onParentAbort = (): void => controller.abort();
	if (parent.aborted) controller.abort();
	else parent.addEventListener("abort", onParentAbort, { once: true });
	const release = (): void => parent.removeEventListener("abort", onParentAbort);
	return {
		signal: controller.signal,
		abort: () => {
			release();
			controller.abort();
		},
		release,
	};
}

/**
 * Join consecutive sentences into one chunk to submit as a single utterance.
 *
 * The offset map gets an entry for the joining space too, or every position
 * after the join would shift by one and word highlights would land mid-word
 * (the same rule `mergeShort` follows in extract.ts).
 */
function joinChunks(parts: SpeechChunk[]): SpeechChunk {
	const first = parts[0]!;
	const last = parts[parts.length - 1]!;
	let text = first.text;
	const sourceIndex = [...first.sourceIndex];
	for (let i = 1; i < parts.length; i++) {
		const prev = parts[i - 1]!;
		const part = parts[i]!;
		const firstOfPart = part.sourceIndex[0] ?? part.sourceStart;
		sourceIndex.push(firstOfPart > 0 ? firstOfPart - 1 : prev.sourceEnd);
		sourceIndex.push(...part.sourceIndex);
		text = `${text} ${part.text}`;
	}
	return { ...first, text, sourceIndex, sourceStart: first.sourceStart, sourceEnd: last.sourceEnd };
}
