import { parseWav } from "./wav";
import { sha256Hex } from "./sha256";
import { allocateWordTimings } from "./words";
import type {
	EngineAvailability,
	EngineId,
	SpeechChunk,
	SpeechEngine,
	SynthRequest,
	SynthResult,
	VoiceInfo,
} from "./types";

/**
 * Kept audio: the WAV of every passage that has been synthesised, so the same
 * text read again with the same voice and model plays at once.
 *
 * A passage is keyed by a hash of its spoken text plus the voice and model, not
 * by note or position. That is what makes "has the note changed?" answer
 * itself: an edited passage has a new key and is synthesised again, every
 * untouched passage is still found, and a passage moved elsewhere in the note
 * keeps its audio. Only the audio is kept. Word timings and the raw-markdown
 * offsets that highlighting needs are rebuilt from the chunk being read now
 * (`timedResult`), so a passage whose text survived but whose position in the
 * note moved still highlights the right words (non-negotiable 8).
 *
 * No obsidian import, so the suite can drive it with an in-memory store.
 */

/** Where kept passages live. One file per passage, named `<key>.wav`. */
export interface AudioStore {
	read(name: string): Promise<ArrayBuffer | null>;
	write(name: string, data: ArrayBuffer): Promise<void>;
	remove(name: string): Promise<void>;
	/** Every kept file with its size in bytes and modification time in ms. */
	list(): Promise<Array<{ name: string; size: number; mtime: number }>>;
}

/** The parts of Obsidian's `DataAdapter` the vault store needs. */
export interface VaultAdapterLike {
	exists(path: string): Promise<boolean>;
	mkdir(path: string): Promise<void>;
	readBinary(path: string): Promise<ArrayBuffer>;
	writeBinary(path: string, data: ArrayBuffer): Promise<void>;
	remove(path: string): Promise<void>;
	list(path: string): Promise<{ files: string[]; folders: string[] }>;
	stat(path: string): Promise<{ size: number; mtime: number } | null>;
}

/** An `AudioStore` in a vault folder, through the adapter so it works on mobile too. */
export function vaultAudioStore(adapter: VaultAdapterLike, dir: () => string): AudioStore {
	const path = (name: string): string => `${dir()}/${name}`;
	const ensureDir = async (): Promise<void> => {
		const parts = dir().split("/");
		for (let i = 1; i <= parts.length; i++) {
			const folder = parts.slice(0, i).join("/");
			if (!(await adapter.exists(folder))) await adapter.mkdir(folder);
		}
	};
	return {
		async read(name) {
			if (!(await adapter.exists(path(name)))) return null;
			return await adapter.readBinary(path(name));
		},
		async write(name, data) {
			await ensureDir();
			await adapter.writeBinary(path(name), data);
		},
		async remove(name) {
			if (await adapter.exists(path(name))) await adapter.remove(path(name));
		},
		async list() {
			if (!(await adapter.exists(dir()))) return [];
			const listing = await adapter.list(dir());
			const out: Array<{ name: string; size: number; mtime: number }> = [];
			for (const file of listing.files) {
				const name = file.slice(file.lastIndexOf("/") + 1);
				if (!name.endsWith(".wav")) continue;
				const stat = await adapter.stat(file);
				if (stat) out.push({ name, size: stat.size, mtime: stat.mtime });
			}
			return out;
		},
	};
}

/** SHA-256 of the voice-and-model identity and the passage text, as hex. */
export function audioKey(identity: string, text: string): string {
	return sha256Hex(`v1\n${identity}\n${text}`);
}

interface Entry {
	size: number;
	usedAt: number;
}

export interface AudioCacheUsage {
	bytes: number;
	passages: number;
}

export class AudioCache {
	/** What is on disk, read once on first use and kept in step by every write and removal. */
	private index: Map<string, Entry> | null = null;
	private indexing: Promise<Map<string, Entry>> | null = null;
	/** Written but maybe not on disk yet, so a read straight after a put still finds it. */
	private writing = new Map<string, ArrayBuffer>();
	/** Evictions run one at a time, so two puts cannot both remove the same files. */
	private evicting: Promise<void> = Promise.resolve();

	constructor(
		private readonly store: AudioStore,
		private readonly maxBytes: () => number,
		private readonly now: () => number = () => Date.now(),
	) {}

	private async entries(): Promise<Map<string, Entry>> {
		if (this.index) return this.index;
		this.indexing ??= this.store.list().then((files) => {
			const index = new Map<string, Entry>();
			for (const f of files) index.set(f.name.replace(/\.wav$/, ""), { size: f.size, usedAt: f.mtime });
			this.index = index;
			return index;
		});
		try {
			return await this.indexing;
		} catch (err) {
			this.indexing = null;
			throw err;
		}
	}

	async has(key: string): Promise<boolean> {
		return this.writing.has(key) || (await this.entries()).has(key);
	}

	/** The kept WAV for `key`, or null. A file removed behind our back is a miss, not an error. */
	async get(key: string): Promise<ArrayBuffer | null> {
		const pending = this.writing.get(key);
		if (pending) return pending;
		const entries = await this.entries();
		const entry = entries.get(key);
		if (!entry) return null;
		const data = await this.store.read(`${key}.wav`).catch(() => null);
		if (!data) {
			entries.delete(key);
			return null;
		}
		entry.usedAt = this.now();
		return data;
	}

	async put(key: string, wav: ArrayBuffer): Promise<void> {
		// Before the first await, so `has` and `get` see it from the moment
		// the caller has handed it over.
		this.writing.set(key, wav);
		try {
			const entries = await this.entries();
			await this.store.write(`${key}.wav`, wav);
			entries.set(key, { size: wav.byteLength, usedAt: this.now() });
		} finally {
			this.writing.delete(key);
		}
		await this.evict(key);
	}

	/** Drop the least recently used passages until the total fits; never the one just written. */
	private evict(keep: string): Promise<void> {
		this.evicting = this.evicting.then(async () => {
			const entries = await this.entries();
			let total = 0;
			for (const e of entries.values()) total += e.size;
			const max = this.maxBytes();
			if (total <= max) return;
			const oldest = [...entries.entries()].filter(([k]) => k !== keep).sort((a, b) => a[1].usedAt - b[1].usedAt);
			for (const [key, entry] of oldest) {
				if (total <= max) break;
				await this.store.remove(`${key}.wav`).catch(() => undefined);
				entries.delete(key);
				total -= entry.size;
			}
		});
		return this.evicting;
	}

	async usage(): Promise<AudioCacheUsage> {
		const entries = await this.entries();
		let bytes = 0;
		for (const e of entries.values()) bytes += e.size;
		return { bytes, passages: entries.size };
	}

	async clear(): Promise<void> {
		const entries = await this.entries();
		for (const key of [...entries.keys()]) {
			await this.store.remove(`${key}.wav`).catch(() => undefined);
			entries.delete(key);
		}
	}
}

/**
 * A result for `chunk` from WAV bytes: the duration from the header, and the
 * word timeline rebuilt from the chunk being read now, so its raw-markdown
 * offsets are the note's current ones.
 */
export function timedResult(chunk: SpeechChunk, audio: ArrayBuffer): SynthResult {
	const info = parseWav(audio);
	return {
		audio,
		sampleRate: info.sampleRate,
		durationMs: info.durationMs,
		words: allocateWordTimings(chunk, info.durationMs),
	};
}

function isAbort(err: unknown): boolean {
	return err instanceof Error && err.name === "AbortError";
}

function aborted(): Error {
	return new DOMException("Aborted", "AbortError");
}

export interface CachedEngineOptions {
	/** Voice and model, so a passage kept for one voice is never played for another. */
	identity: () => string;
	/** Whether passages synthesised for reading are kept. Generated ones always are. */
	keepReads: () => boolean;
	/** A failed write of kept audio; reading goes on regardless. */
	onWriteError?: (err: unknown) => void;
}

/**
 * The engine, answering from kept audio before it runs the model.
 *
 * Everything but synthesis is passed straight through. Two requests for the
 * same passage at once (a read catching up with "Generate audio", or prefetch
 * overlapping a replay) share one synthesis instead of running the model
 * twice.
 */
export class CachedEngine implements SpeechEngine {
	readonly id: EngineId;
	readonly label: string;
	private inflight = new Map<string, Promise<SynthResult>>();

	constructor(
		private readonly inner: SpeechEngine,
		private readonly cache: AudioCache,
		private readonly options: CachedEngineOptions,
	) {
		this.id = inner.id;
		this.label = inner.label;
	}

	isAvailable(): Promise<EngineAvailability> {
		return this.inner.isAvailable();
	}
	listVoices(): Promise<VoiceInfo[]> {
		return this.inner.listVoices();
	}
	selectVoice(voice: VoiceInfo): Promise<void> {
		return this.inner.selectVoice(voice);
	}
	dispose(): Promise<void> {
		return this.inner.dispose();
	}
	prepare(): Promise<void> {
		return this.inner.prepare?.() ?? Promise.resolve();
	}
	isPrepared(): boolean {
		return this.inner.isPrepared?.() ?? true;
	}
	cancelPending(): void {
		this.inner.cancelPending?.();
	}
	resolveVoiceId(storedId: string, voices: VoiceInfo[]): VoiceInfo | undefined {
		return this.inner.resolveVoiceId?.(storedId, voices);
	}
	runtimeInfo(): string | null {
		return this.inner.runtimeInfo?.() ?? null;
	}

	async hasAudioFor(chunk: SpeechChunk): Promise<boolean> {
		return await this.cache.has(audioKey(this.options.identity(), chunk.text));
	}

	synthesize(req: SynthRequest, signal: AbortSignal): Promise<SynthResult> {
		return this.resolve(req.chunk, signal, this.options.keepReads());
	}

	/**
	 * Make sure a passage is kept, synthesising it if it is not. For
	 * "Generate audio": it keeps whatever it makes, whether reads are kept or
	 * not, since keeping is the whole point of asking.
	 *
	 * `via` synthesises on another engine of the same model and voice (a
	 * second worker generating in parallel), still through this cache and its
	 * in-flight table, so a read asking for the same passage shares it.
	 */
	async generate(chunk: SpeechChunk, signal: AbortSignal, via: SpeechEngine = this.inner): Promise<"kept" | "generated"> {
		if (await this.hasAudioFor(chunk)) return "kept";
		await this.resolve(chunk, signal, true, via);
		return "generated";
	}

	private async resolve(
		chunk: SpeechChunk,
		signal: AbortSignal,
		keep: boolean,
		via: SpeechEngine = this.inner,
	): Promise<SynthResult> {
		const key = audioKey(this.options.identity(), chunk.text);
		for (;;) {
			if (signal.aborted) throw aborted();
			const kept = await this.cache.get(key).catch(() => null);
			if (kept) return timedResult(chunk, kept);

			const running = this.inflight.get(key);
			if (running) {
				try {
					const shared = await raceAbort(running, signal);
					return timedResult(chunk, shared.audio);
				} catch (err) {
					// The synthesis belonged to another caller who gave up on it.
					// This caller did not, so it asks again rather than ending its
					// read on someone else's Stop.
					if (isAbort(err) && !signal.aborted) continue;
					throw err;
				}
			}

			const work = via.synthesize({ chunk }, signal).then((result) => {
				// Not awaited: playback should not wait on the disk. The cache
				// answers from memory until the write lands.
				if (keep) void this.cache.put(key, result.audio).catch((err: unknown) => this.options.onWriteError?.(err));
				return result;
			});
			this.inflight.set(key, work);
			const forget = (): void => {
				if (this.inflight.get(key) === work) this.inflight.delete(key);
			};
			work.then(forget, forget);
			return await work;
		}
	}
}

/** `promise`, or an AbortError as soon as `signal` aborts, whichever is first. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const onAbort = (): void => reject(aborted());
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(err: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(err instanceof Error ? err : new Error(String(err)));
			},
		);
	});
}
