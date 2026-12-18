/**
 * Core contracts for speech synthesis.
 *
 * The central idea: a `SpeechEngine` turns a chunk of text into audio plus
 * word-level timings. Timings are what make highlighting possible. Kokoro is
 * the only engine; the interface stays so the player and the audio cache can
 * be driven by fakes in the bare-Node tests.
 */

export type EngineId = "kokoro";

/**
 * The result of `SpeechEngine.isAvailable()`.
 *
 * A discriminated union rather than a bare boolean, so a reason can never be
 * read without first narrowing `available` to `false`, and never disagree
 * with the boolean it accompanies.
 */
export type EngineAvailability = { available: true } | { available: false; reason: string };

export interface VoiceInfo {
	/** Stable within its engine. */
	id: string;
	name: string;
	/** BCP-47 tag, best effort. */
	lang: string;
	gender: "male" | "female" | "neutral";
	engineId: EngineId;
}

/**
 * One word, located in both the spoken text and the original markdown, and
 * placed in time.
 *
 * `start`/`end` index into the chunk's `text`. `sourceStart`/`sourceEnd` index
 * into the raw note, so highlighting survives markdown stripping.
 * `offsetMs` is measured from the start of the chunk's audio.
 */
export interface WordTiming {
	start: number;
	end: number;
	sourceStart: number;
	sourceEnd: number;
	offsetMs: number;
	/** Zero means "until the next word begins". */
	durationMs: number;
}

/**
 * One word located in a chunk's spoken text.
 *
 * `start`/`end` are UTF-16 code-unit indices into `SpeechChunk.text`, the same
 * units as `SpeechChunk.sourceIndex`, so `allocateWordTimings` can read a raw
 * offset straight out of that array (non-negotiable 8).
 *
 * It lives here rather than in words.ts because `SpeechChunk` carries it, and a
 * chunk must not have to import the timing code to describe itself.
 */
export interface WordSpan {
	word: string;
	start: number;
	end: number;
}

export type BlockType = "heading" | "paragraph" | "list" | "quote" | "other";

/** A unit of text handed to an engine as a single utterance. */
export interface SpeechChunk {
	/** Stable unique identifier for this segment. */
	id: string;
	/** Ordinal position in the document's sequence. */
	sequence: number;
	/** Block type from the source markdown. */
	blockType: BlockType;
	/**
	 * Which block of the note (paragraph, heading, list item, quote paragraph)
	 * this sentence came from; sentences of one block share it. Set by the
	 * extractor. Absent on chunks built some other way, where callers fall back
	 * to the gaps in the source.
	 */
	paragraph?: number;
	/** Vault-relative path to the note this chunk came from. */
	filePath: string;
	/** Speakable text, already stripped of markdown. */
	text: string;
	/**
	 * Per-character map back into the raw note. `sourceIndex[i]` is the offset
	 * in the note that produced `text[i]`. Stripping inline syntax shifts
	 * positions, so this cannot be reconstructed from a single start offset.
	 */
	sourceIndex: number[];
	/** Offset of `text` within the note's raw markdown. */
	sourceStart: number;
	/** End offset (exclusive) within the note's raw markdown. */
	sourceEnd: number;
	/**
	 * Word spans already computed with a segmenter. Absent means the regex in
	 * `findWords` is the whole rule for this chunk, which is the case for every
	 * chunk holding no Han, Kana or Hangul and for every chunk at all when the
	 * platform has no `Intl.Segmenter` (ADR 0014).
	 *
	 * Anything that re-slices `text` must re-slice this too or drop it, or the
	 * spans index into text that no longer exists - see `clipWordSpans`.
	 */
	wordSpans?: WordSpan[];
	/**
	 * The edit revision of the note this chunk's offsets were read from, set by
	 * whoever extracted it. While a note is being read it can be edited, so
	 * `sourceStart`, `sourceEnd` and `sourceIndex` describe the note as it was
	 * at this revision; the plugin maps them forward to the note as it is now
	 * before drawing anything. Absent means "the note as it is now".
	 */
	rev?: number;
}


export interface SynthRequest {
	chunk: SpeechChunk;
}

/**
 * Audio for one chunk. The engine renders at natural speed and the player
 * applies the playback rate, so audio stays valid across a speed change and
 * can be cached (non-negotiable 9).
 */
export interface SynthResult {
	/** A 16-bit PCM WAV file. */
	audio: ArrayBuffer;
	sampleRate: number;
	durationMs: number;
	/** Per-word offsets, relative to `chunk.text`. */
	words: WordTiming[];
}

export interface SpeechEngine {
	readonly id: EngineId;
	readonly label: string;

	/** Cheap probe: is the model present? */
	isAvailable(): Promise<EngineAvailability>;
	listVoices(): Promise<VoiceInfo[]>;
	selectVoice(voice: VoiceInfo): Promise<void>;
	synthesize(req: SynthRequest, signal: AbortSignal): Promise<SynthResult>;
	dispose(): Promise<void>;

	/**
	 * Load whatever is expensive to load, ahead of being asked to speak.
	 *
	 * The difference between loading the model on the first click and loading
	 * it in the background is the difference between a plugin that looks
	 * broken and one that does not. Safe to call repeatedly.
	 */
	prepare?(): Promise<void>;
	/** True once `prepare()` has finished, so callers can skip the wait UI. */
	isPrepared?(): boolean;
	/**
	 * Abandon work that was queued but is no longer wanted.
	 *
	 * Aborting the caller's promise is not enough for an engine with a work
	 * queue of its own: the queue keeps grinding through dead requests and
	 * delays whatever the user asked for instead.
	 */
	cancelPending?(): void;
	/**
	 * Whether `synthesize` would answer `chunk` without running the model.
	 * Only the audio cache can say yes; the player asks before starting a read
	 * in the middle of a passage, so it can play the cached passage from that
	 * sentence instead of synthesising a new one.
	 */
	hasAudioFor?(chunk: SpeechChunk): Promise<boolean>;
	/**
	 * Map a stored voice id that no longer matches exactly onto the voice it
	 * meant, when the engine changed its id format. Returns undefined when the
	 * voice is genuinely gone; the caller decides what to substitute.
	 */
	resolveVoiceId?(storedId: string, voices: VoiceInfo[]): VoiceInfo | undefined;
	/** What the engine actually ended up running on, for the settings UI. */
	runtimeInfo?(): string | null;
}
