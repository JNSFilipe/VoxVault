import type {
	EngineAvailability,
	EngineId,
	SpeechEngine,
	SynthRequest,
	SynthResult,
	VoiceInfo,
} from "../../audio/types";
import { allocateWordTimings } from "../../audio/words";
import { pcmToWav } from "../../audio/wav";
import { readBundledRuntime, RUNTIME_FILES } from "./runtime";
import type { DeviceRequest, FromWorker, ModelFile, ToWorker } from "./kokoro.worker";

/**
 * Kokoro, run locally in a Web Worker.
 *
 * Android system TTS is unreachable from an ordinary Obsidian Community Plugin, confirmed
 * on real hardware rather than assumed (SPIKE-ANDROID-001, docs/spikes/SPIKE-ANDROID-001.md):
 * Obsidian exposes no TTS facility of its own, its Capacitor bridge has no TextToSpeech
 * plugin compiled in, and the Android WebView does not implement `window.speechSynthesis`
 * at all. Running the model in the WebView is therefore the only route to good on-device
 * speech on Android without a cloud service.
 *
 * Model files live in the vault rather than in the plugin folder, so they
 * survive plugin updates. The onnxruntime WASM is packed into main.js
 * (ADR 0028).
 */

const KOKORO_MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
const SAMPLE_RATE = 24000;

/**
 * What the user is told when recycling the worker did not help (NRL-101).
 *
 * Exported so a test can name it without keeping a second copy of the words.
 * There is deliberately no new Notice machinery behind it: `reportError` in
 * main.ts already puts `err.message` into a Notice for ten seconds and traces
 * it, so a distinct message IS the distinct notice, and a second Notice call
 * for one failure would be worse than one.
 *
 * It names no note text, no chunk text and no worker message (non-negotiable
 * 1); the real engine message is what the FIRST failure already reported.
 */
export const KOKORO_RELOAD_REQUIRED =
	"The local speech engine stopped working and restarting it did not help. " +
	"Reload Obsidian, or disable and re-enable Local TTS Reader, to use Kokoro again.";

/**
 * Model card fields for the settings page (NRL-33, R-C02).
 *
 * `license` is read directly off kokoro-js@1.2.1's own package.json
 * (`"license": "Apache-2.0"`), matching Kokoro's published license rather
 * than being guessed. `language` is deliberately narrow rather than a
 * generic "multilingual" claim: kokoro-js@1.2.1 freezes its voice map at 28
 * English (20 en-us, 8 en-gb) voices and throws outside it, and its
 * phonemizer hardcodes en-us/en with no third branch, so English (US, UK) is
 * the whole of what this build can ever speak.
 */
export const KOKORO_MODEL_METADATA = {
	name: KOKORO_MODEL_ID,
	language: "English (US, UK)",
	license: "Apache-2.0",
};

/** Files that must be present for the engine to run. */
const REQUIRED_FILES = ["config.json", "tokenizer.json"];

export type KokoroDtype = "fp32" | "fp16" | "q8" | "q4" | "q4f16" | "uint8";

export interface WeightsVariant {
	path: string;
	dtype: KokoroDtype;
	/** Download size, for a settings page that has to justify itself. */
	sizeMb: number;
	label: string;
	description: string;
}

/**
 * The two weight files worth downloading, and why.
 *
 * Quantisation is not a straight size-for-quality trade here, and the trade
 * depends on the CPU. onnxruntime's WASM backend runs the int8 build through
 * dynamic quantisation ops: on a desktop CPU with four threads that measured
 * about 2.5x slower than real time against roughly 1x for q4f16, but on an
 * Apple M2, whose int8 dot products are fast, q8 matched q4f16 (1.07x against
 * 1.1x) and never produced q4f16's NaN passages. So q8 is the default on
 * phones and ARM desktops and q4f16 elsewhere (`resolveWeights`).
 */
/** The builds a user can pick, in the order the settings table lists them. */
export const WEIGHTS_KEYS = ["gpu", "fp16", "fast", "small", "q4", "uint8"] as const;
export type WeightsKey = (typeof WEIGHTS_KEYS)[number];

/** The builds the GPU path can load; every other build runs on the CPU. */
export const GPU_CAPABLE_WEIGHTS: readonly WeightsKey[] = ["gpu", "fp16"];

export const KOKORO_WEIGHTS: Record<WeightsKey, WeightsVariant> = {
	gpu: {
		path: "onnx/model.onnx",
		dtype: "fp32",
		sizeMb: 326,
		label: "GPU full precision (fp32)",
		description:
			"Highest quality and the most reliable GPU build: 1.55x real time on an Apple M2, with no silent passages, and unaffected when Obsidian is in the background. Requires WebGPU.",
	},
	fp16: {
		path: "onnx/model_fp16.onnx",
		dtype: "fp16",
		sizeMb: 163,
		label: "GPU half precision (fp16)",
		description:
			"Half the size of fp32 and faster when it works (about 2x real time on an Apple M2), but about 1 passage in 8 came out as silence there and was remade on the CPU. Needs half-precision shader support.",
	},
	fast: {
		path: "onnx/model_q4f16.onnx",
		dtype: "q4f16",
		sizeMb: 155,
		label: "CPU Fast (q4f16)",
		description:
			"Moderate quality, about real-time synthesis on a desktop CPU. Some passages come out as silence on the CPU and are made again with Small, which then costs twice the time.",
	},
	small: {
		path: "onnx/model_quantized.onnx",
		dtype: "q8",
		sizeMb: 92,
		label: "CPU Small (q8)",
		description:
			"Smallest download. As fast as Fast on Apple Silicon and phones, with no silent passages; slower than Fast on other desktop CPUs.",
	},
	q4: {
		path: "onnx/model_q4.onnx",
		dtype: "q4",
		sizeMb: 305,
		label: "CPU 4-bit (q4)",
		description:
			"4-bit weights with full-precision activations: larger than Fast with no known advantage.",
	},
	uint8: {
		path: "onnx/model_uint8.onnx",
		dtype: "uint8",
		sizeMb: 177,
		label: "CPU 8-bit unsigned (uint8)",
		description: "8-bit unsigned integer weights.",
	},
};

/** Which weights to reach for first. Resolved from settings and hardware. */
export type WeightsPreference = WeightsKey;

const ALL_WEIGHTS: Array<{ path: string; dtype: KokoroDtype }> = WEIGHTS_KEYS.map((k) => KOKORO_WEIGHTS[k]);

/**
 * What this machine's GPU can actually do.
 *
 * Three different answers hide behind "does WebGPU work": the API can be
 * missing, it can be present with no adapter behind it, and an adapter can
 * exist without the half-precision support that the smaller float builds
 * need. They lead to different weights, so they are probed rather than
 * assumed. Measured case in point: Chromium on Linux with an NVIDIA card
 * exposes `navigator.gpu`, returns no adapter unless the browser was started
 * with the Vulkan backend enabled, and even then reports no `shader-f16`.
 */
export interface GpuReport {
	/** An adapter was handed over, so WebGPU can really be used. */
	usable: boolean;
	/** Adapter supports `shader-f16`, so half-precision weights will load. */
	f16: boolean;
	/** Human-readable adapter description, or why there is none. */
	detail: string;
}

export async function probeGpu(): Promise<GpuReport> {
	const gpu = (
		navigator as Navigator & {
			gpu?: {
				requestAdapter(): Promise<{
					features?: { has(name: string): boolean };
					info?: { vendor?: string; architecture?: string };
					isFallbackAdapter?: boolean;
				} | null>;
			};
		}
	).gpu;
	if (!gpu) {
		return { usable: false, f16: false, detail: "This build has no WebGPU support." };
	}
	try {
		const adapter = await gpu.requestAdapter();
		if (!adapter) {
			return {
				usable: false,
				f16: false,
				detail:
					"WebGPU is present but no adapter was offered. On Linux, Obsidian has to be " +
					"started with --enable-features=Vulkan for the GPU to be visible.",
			};
		}
		const name = [adapter.info?.vendor, adapter.info?.architecture]
			.filter(Boolean)
			.join(" ");

		// A software adapter is a trap, not a GPU. Chromium hands one over
		// when WebGPU is forced on without a working Vulkan backend, and
		// rasterising a neural net on SwiftShader is slower than the threaded
		// WASM build we would otherwise have used, so this counts as "no GPU".
		const software =
			adapter.isFallbackAdapter === true ||
			/swiftshader|llvmpipe|lavapipe|software/i.test(name);
		if (software) {
			return {
				usable: false,
				f16: false,
				detail: `Only a software renderer is available (${name || "unknown"}), which is slower than the CPU build.`,
			};
		}

		const f16 = adapter.features?.has("shader-f16") ?? false;
		return {
			usable: true,
			f16,
			detail: name ? `${name}${f16 ? "" : ", no shader-f16"}` : "GPU adapter available",
		};
	} catch (err) {
		return {
			usable: false,
			f16: false,
			detail: err instanceof Error ? err.message : String(err),
		};
	}
}

/**
 * Weights to try, best first, for a given backend.
 *
 * Whatever is already on disk wins over what we would have picked: a user who
 * downloaded one build should not be told the engine is unavailable because a
 * different one is missing. The GPU list is short on purpose. Integer builds
 * fall back to the CPU there, and without `shader-f16` the half-precision
 * files will not load at all, so a GPU with no float32 build on disk is
 * better served by dropping back to the CPU entirely.
 */
function weightsOrder(device: "wasm" | "webgpu", preference: WeightsPreference, f16 = false) {
	// On the CPU the chosen build goes first (the fp32 build prefers Fast, which
	// is what runs it well there), then Fast and Small as the fallbacks.
	const cpuFirst = [
		...new Set<string>([
			KOKORO_WEIGHTS[preference === "gpu" ? "fast" : preference].path,
			KOKORO_WEIGHTS.fast.path,
			KOKORO_WEIGHTS.small.path,
		]),
	];
	// On the GPU fp32 goes first unless fp16 was chosen by name. On an Apple
	// M2 fp16 turned 3 of 24 real passages to NaN (each then remade on the
	// CPU) while fp32 made all 24 cleanly at 1.55x real time (ADR 0043).
	const gpuFirst = f16
		? preference === "fp16"
			? [KOKORO_WEIGHTS.fp16.path, KOKORO_WEIGHTS.gpu.path]
			: [KOKORO_WEIGHTS.gpu.path, KOKORO_WEIGHTS.fp16.path]
		: [KOKORO_WEIGHTS.gpu.path];
	const first: string[] = device === "webgpu" ? gpuFirst : cpuFirst;

	if (device === "webgpu") {
		// Only GPU-loadable builds, so a missing one means "use the CPU"
		// rather than "load something the GPU will refuse".
		return ALL_WEIGHTS.filter((w) => first.includes(w.path)).sort(
			(a, b) => first.indexOf(a.path) - first.indexOf(b.path),
		);
	}

	return [...ALL_WEIGHTS].sort((a, b) => {
		const ai = first.indexOf(a.path);
		const bi = first.indexOf(b.path);
		return (ai === -1 ? first.length : ai) - (bi === -1 ? first.length : bi);
	});
}

/** Every weights file name, for install checks. */
export const KOKORO_WEIGHT_PATHS = ALL_WEIGHTS.map((w) => w.path);

export interface KokoroOptions {
	/** Which backend to ask for. The worker falls back if it cannot be had. */
	device: DeviceRequest;
	/** Upper bound on WASM threads; the worker drops to 1 if they fail. */
	threads: number;
	/** Which weights build to prefer when more than one is on disk. */
	weights: WeightsPreference;
	/**
	 * Whether the GPU may be used at all. False when the user picked a build
	 * the GPU cannot load (Fast, Small and the others): with such a build
	 * chosen, a GPU-capable file that merely happens to be on disk must not
	 * quietly take over. Unset means eligible.
	 */
	gpuEligible?: boolean;
}

const DEFAULT_OPTIONS: KokoroOptions = { device: "auto", threads: 4, weights: "fast" };

/**
 * The smallest module using a SIMD instruction (`v128.const` plus an
 * `i8x16.popcnt`-class op), the same probe wasm-feature-detect uses.
 * `WebAssembly.validate` compiles nothing and fetches nothing.
 */
const SIMD_PROBE = new Uint8Array([
	0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
]);

/**
 * Whether this runtime can run the bundled ONNX Runtime at all.
 *
 * Every build packed into main.js is a SIMD build, the WebGPU one included
 * (`ort-wasm-simd-threaded.jsep.*`), so without SIMD there is no backend to
 * fall to, and NRL-62 decided against shipping a non-SIMD one. Measured on a
 * Huawei MatePad (VRD-W09, `com.huawei.webview`): this returns false, and
 * before this check `isAvailable()` said yes, the load took about 2.5 s and
 * then failed with "WebAssembly SIMD is not supported in the current
 * environment" on every read.
 */
export function wasmSimdSupported(): boolean {
	try {
		return typeof WebAssembly === "object" && WebAssembly.validate(SIMD_PROBE);
	} catch {
		return false;
	}
}

export const KOKORO_NO_SIMD =
	"This device's web view has no WebAssembly SIMD support, which Kokoro needs, so Kokoro cannot run here. " +
	"On Android, Read Me Offline's bridge uses the device's own voices instead.";

/**
 * Vault-relative path of the style vector for a voice id like `kokoro:af_heart`.
 *
 * Null when the id is empty or carries another engine's prefix
 * (`speechd:English (America)`). Switching the engine dropdown to Kokoro leaves
 * the previous engine's voice in `settings.voiceId`, and building a path from
 * it sent a request for `voices/speechd:English (America).bin` to the model
 * host and reported the whole model download as failed (NRL-144). A bare id
 * (`bm_george`) is still accepted, since that is the shape `KOKORO_VOICES`
 * files and older settings use.
 */
export function voiceFilePath(voiceId: string): string | null {
	if (voiceId === "") return null;
	const prefix = /^([^:]+):/.exec(voiceId)?.[1];
	if (prefix !== undefined && prefix !== "kokoro") return null;
	return `voices/${voiceId.replace(/^kokoro:/, "")}.bin`;
}

interface KokoroVoice {
	file: string;
	name: string;
	lang: string;
	gender: "male" | "female" | "neutral";
	/**
	 * The overall quality grade the Kokoro project publishes for the voice, A
	 * (best) to F, copied from kokoro-js's own voice table. It is the project's
	 * rating of how well the voice was trained, not a measurement made here.
	 */
	grade: string;
}

/**
 * Every shipped English voice's style-vector file is exactly this many
 * bytes. Measured directly this session from `node_modules/kokoro-js/voices/
 * *.bin` in a sibling worktree: all 28 files (every entry in `VOICES` below)
 * are 522240 bytes, not assumed from a table.
 */
export const VOICE_FILE_SIZE_BYTES = 522240;

/** The voices shipped with Kokoro. `af`/`am` are en-US, `bf`/`bm` en-GB. */
const VOICES: KokoroVoice[] = [
	{ file: "af_heart", name: "Heart", lang: "en-US", gender: "female", grade: "A" },
	{ file: "af_alloy", name: "Alloy", lang: "en-US", gender: "female", grade: "C" },
	{ file: "af_aoede", name: "Aoede", lang: "en-US", gender: "female", grade: "C+" },
	{ file: "af_bella", name: "Bella", lang: "en-US", gender: "female", grade: "A-" },
	{ file: "af_jessica", name: "Jessica", lang: "en-US", gender: "female", grade: "D" },
	{ file: "af_kore", name: "Kore", lang: "en-US", gender: "female", grade: "C+" },
	{ file: "af_nicole", name: "Nicole", lang: "en-US", gender: "female", grade: "B-" },
	{ file: "af_nova", name: "Nova", lang: "en-US", gender: "female", grade: "C" },
	{ file: "af_river", name: "River", lang: "en-US", gender: "female", grade: "D" },
	{ file: "af_sarah", name: "Sarah", lang: "en-US", gender: "female", grade: "C+" },
	{ file: "af_sky", name: "Sky", lang: "en-US", gender: "female", grade: "C-" },
	{ file: "am_adam", name: "Adam", lang: "en-US", gender: "male", grade: "F+" },
	{ file: "am_echo", name: "Echo", lang: "en-US", gender: "male", grade: "D" },
	{ file: "am_eric", name: "Eric", lang: "en-US", gender: "male", grade: "D" },
	{ file: "am_fenrir", name: "Fenrir", lang: "en-US", gender: "male", grade: "C+" },
	{ file: "am_liam", name: "Liam", lang: "en-US", gender: "male", grade: "D" },
	{ file: "am_michael", name: "Michael", lang: "en-US", gender: "male", grade: "C+" },
	{ file: "am_onyx", name: "Onyx", lang: "en-US", gender: "male", grade: "D" },
	{ file: "am_puck", name: "Puck", lang: "en-US", gender: "male", grade: "C+" },
	{ file: "am_santa", name: "Santa", lang: "en-US", gender: "male", grade: "D-" },
	{ file: "bf_alice", name: "Alice", lang: "en-GB", gender: "female", grade: "D" },
	{ file: "bf_emma", name: "Emma", lang: "en-GB", gender: "female", grade: "B-" },
	{ file: "bf_isabella", name: "Isabella", lang: "en-GB", gender: "female", grade: "C" },
	{ file: "bf_lily", name: "Lily", lang: "en-GB", gender: "female", grade: "D" },
	{ file: "bm_daniel", name: "Daniel", lang: "en-GB", gender: "male", grade: "D" },
	{ file: "bm_fable", name: "Fable", lang: "en-GB", gender: "male", grade: "C" },
	{ file: "bm_george", name: "George", lang: "en-GB", gender: "male", grade: "C" },
	{ file: "bm_lewis", name: "Lewis", lang: "en-GB", gender: "male", grade: "D+" },
];

/** Name and language of a voice by its file name (`af_heart.bin`), or null for a file that is not a known voice. */
export function describeKokoroVoiceFile(
	fileName: string,
): { name: string; lang: string; gender: "male" | "female" | "neutral"; grade: string } | null {
	const base = fileName.replace(/^.*\//, "").replace(/\.bin$/, "");
	const voice = VOICES.find((v) => v.file === base);
	return voice ? { name: voice.name, lang: voice.lang, gender: voice.gender, grade: voice.grade } : null;
}

export interface ModelStore {
	/** Absolute path of the model directory, in Obsidian's filesystem form. */
	dir: string;
	/** Prefix the worker resolves model requests against; never fetched directly. */
	modelBase: string;
	/** Vault path of the bundled worker script. */
	workerPath: string;
	/**
	 * There is deliberately no `ortFile` here. The onnxruntime runtime is
	 * packed inside main.js and unpacked as a blob URL (ADR 0028), so the
	 * engine has no runtime file to resolve. `ModelStorePaths.ortFile` still
	 * exists for disk-usage accounting of a pre-ADR-0028 install; that is a
	 * settings-tab concern and never reaches the engine.
	 */
	/** Read any file the vault adapter knows about, including plugin files. */
	readPluginFile(vaultPath: string): Promise<ArrayBuffer>;
	exists(relativePath: string): Promise<boolean>;
	read(relativePath: string): Promise<ArrayBuffer>;
	/** Bytes for the model weights, or null if not downloaded yet. */
	readOptional(relativePath: string): Promise<ArrayBuffer | null>;
}

interface Pending {
	resolve: (value: { pcm: Float32Array; sampleRate: number }) => void;
	reject: (err: Error) => void;
}

/**
 * A load failure caused by what is or is not on disk, not by the runtime.
 *
 * Thread-pool trouble and a missing voice file both reject load(), and only
 * the first is cured by dropping to one thread. Telling them apart is what
 * stops a missing file from permanently disabling threads for the session.
 */
export class KokoroSetupError extends Error {}

export class KokoroEngine implements SpeechEngine {
	readonly id: EngineId = "kokoro";
	readonly label = "Kokoro (local neural)";

	private worker: Worker | null = null;
	private ready: Promise<void> | null = null;
	private prepared = false;
	private voice: VoiceInfo;
	private pending = new Map<number, Pending>();
	private nextId = 1;
	private infoCb: ((message: string) => void) | null = null;
	private blobs = new Map<string, string>();
	private options: KokoroOptions;
	/** Voice files already handed to the worker, so each is sent once. */
	private sentVoices = new Set<string>();
	/** Backend the worker actually settled on, once it is running. */
	private runtime: { device: string; threads: number } | null = null;
	/**
	 * The worker reported a speak failure, so this onnxruntime session is
	 * suspect (NRL-101).
	 *
	 * A boolean and not the message, on purpose: nothing here must give a
	 * later author a reason to keep worker text on the engine, where it would
	 * be one interpolation away from a log line (non-negotiable 1). The
	 * message the user needs has already been reported by the failing read.
	 */
	private sessionFailed = false;
	/** One recycle already spent, with no successful synthesis since. */
	private recycleSpent = false;
	/**
	 * A threaded load already failed in this plugin session (NRL-102).
	 *
	 * SESSION-SCOPED ON PURPOSE, and nothing durable is written. Plugin data
	 * is `data.json`, which is vault-synced, so a remembered "threads fail
	 * here" would travel to a machine where they work and degrade it
	 * permanently with no way back - a worse defect than the one this fixes
	 * (docs/adr/0034). It lives and dies with this instance, and
	 * `createEngines()` builds a fresh one on every plugin load, so an
	 * Obsidian relaunch or a disable/re-enable clears it. The accepted cost is
	 * ONE wasted threaded attempt per launch or reload.
	 *
	 * It deliberately SURVIVES `dispose()`, which is the opposite lifetime
	 * from the two NRL-101 flags above: a dispose means the next load is cold,
	 * which is exactly when the doomed attempt would be re-paid. See the
	 * comment in `dispose()`.
	 */
	private threadedLoadFailed = false;
	/** Precision of the weights the current worker was started with. */
	private loadedDtype: KokoroDtype | null = null;
	/**
	 * A second engine on the q8 weights, created the first time q4f16 returns
	 * NaN for a passage and used for that passage only.
	 */
	private fallback: KokoroEngine | null = null;
	/**
	 * The last thread count anybody explicitly ASKED for.
	 *
	 * This is the whole mechanism for telling a deliberate thread-count change
	 * from an incidental re-read, and it is why it is kept separately from
	 * `options.threads`: `load()` degrades the effective count on failure, so
	 * comparing against the effective value would read every re-assertion of
	 * the configured count as a fresh request. Only the constructor and
	 * `setOptions` write it; `load()`'s degradation never does.
	 */
	private requestedThreads: number;

	constructor(
		private readonly store: ModelStore,
		options: Partial<KokoroOptions> = {},
		/** Injectable so the suite can stand in for a non-SIMD WebView. */
		private readonly simdSupported: () => boolean = wasmSimdSupported,
	) {
		this.options = { ...DEFAULT_OPTIONS, ...options };
		this.requestedThreads = this.options.threads;
		const first = VOICES[0]!;
		this.voice = {
			id: `kokoro:${first.file}`,
			name: `${first.name} (${first.lang})`,
			lang: first.lang,
			gender: first.gender,
			engineId: "kokoro",
		};
	}

	/** Diagnostic messages from the worker: which backend, why one failed. */
	onInfo(cb: (message: string) => void): void {
		this.infoCb = cb;
	}

	/**
	 * Apply settings that only take effect at load time.
	 *
	 * Changing the backend means a different onnxruntime session, so a running
	 * worker is thrown away rather than reconfigured. Doing nothing when
	 * nothing changed keeps a settings-tab redraw from costing a reload.
	 *
	 * Both main.ts call sites rebuild the WHOLE options object from the saved
	 * settings, so a weights change and a device change each re-assert the
	 * configured thread count. Once a threaded load has failed, that
	 * re-assertion used to write the configured count back over the degraded
	 * one and the next load re-paid the doomed attempt (NRL-102). So the
	 * incoming request is compared against the last REQUESTED count, never
	 * against the degraded effective one: an unchanged request is incidental
	 * and suppressed, a changed one is the user asking again and is honoured,
	 * which also clears the memory so the new count is really attempted.
	 *
	 * Re-asserting the SAME count carries no signal at all - the device
	 * dropdown and the slider call the same function with identical arguments -
	 * so it is treated as incidental, which is the least surprising of the two
	 * (docs/adr/0034). The escape hatches are a real slider move and a plugin
	 * reload.
	 */
	setOptions(next: Partial<KokoroOptions>): void {
		const asked = next.threads ?? this.requestedThreads;
		const deliberate = asked !== this.requestedThreads;
		this.requestedThreads = asked;
		if (deliberate) this.threadedLoadFailed = false;
		const merged = { ...this.options, ...next };
		// Before `changed` is computed, so the phantom 1-to-N "change" stops
		// forcing a dispose, while a real weights or device change still
		// disposes and reloads at the count that actually works.
		if (this.threadedLoadFailed && !deliberate) merged.threads = this.options.threads;
		const changed =
			merged.device !== this.options.device ||
			merged.threads !== this.options.threads ||
			merged.weights !== this.options.weights;
		this.options = merged;
		if (changed && (this.worker || this.ready)) void this.dispose();
	}

	/** The numeric format of the weights now loaded, or null when nothing is. */
	loadedWeights(): KokoroDtype | null {
		return this.loadedDtype;
	}

	runtimeInfo(): string | null {
		if (!this.runtime) return null;
		return this.runtime.device === "webgpu"
			? "GPU (WebGPU)"
			: `CPU (WASM, ${this.runtime.threads} thread${this.runtime.threads === 1 ? "" : "s"})`;
	}

	/**
	 * Is the engine ready to speak without a multi-second load?
	 *
	 * `sessionFailed` makes this false so that main.ts raises its existing
	 * "Loading <engine>..." notice for the read that recycles the worker
	 * (NRL-101). Without it that read spends several seconds re-reading 155 MB
	 * of weights and re-inflating the ORT pack behind a silent UI, which is
	 * the "appears hung" failure the no-auto-retry decision exists to avoid.
	 */
	isPrepared(): boolean {
		return this.prepared && !this.sessionFailed;
	}

	/**
	 * Load the model now rather than on the first sentence.
	 *
	 * The recycle has to happen HERE as well as in `synthesize()`, and that is
	 * measured rather than reasoned (NRL-101). `isPrepared()` returning false
	 * is what makes main.ts wrap this call in the "Loading Kokoro..." notice,
	 * but `load()` alone resolves instantly off the stale `ready` a poisoned
	 * engine still holds, so the notice is dismissed before the reload even
	 * starts: on a Pixel 9 Pro XL the notice was on screen for 88 ms while the
	 * recycle's own load took 9,840 ms, all of it behind a silent UI - the
	 * exact "appears hung" failure the no-auto-retry decision exists to avoid.
	 *
	 * The spent-budget case is deliberately NOT reachable from here: a throw
	 * out of `prepare()` is a candidate LOAD failure, which `playWithFallback`
	 * turns into "no speech engine is available; check settings." and loses
	 * `KOKORO_RELOAD_REQUIRED` entirely. That message must arrive from
	 * `synthesize()`, where the player's error path carries it to
	 * `reportError`. So the guard is on the budget, not just the mark.
	 */
	async prepare(): Promise<void> {
		if (this.sessionFailed && !this.recycleSpent) await this.recycleIfSessionFailed();
		await this.load();
	}

	async isAvailable(): Promise<EngineAvailability> {
		// First, before the file checks: on a device that cannot run Kokoro,
		// "download the model" would send the user after 150 MB that can
		// never be used.
		if (!this.simdSupported()) return { available: false, reason: KOKORO_NO_SIMD };
		try {
			for (const file of REQUIRED_FILES) {
				if (!(await this.store.exists(file))) {
					return {
						available: false,
						reason: "Kokoro's model files have not been downloaded. Download the model from the Local TTS panel.",
					};
				}
			}
			// The weights are the big one; any build we know how to load will do.
			for (const candidate of ALL_WEIGHTS) {
				if (await this.store.exists(candidate.path)) return { available: true };
			}
			// Same wording thrown from loadOnce() (kokoro.ts below): the point
			// of this ticket is that this exact sentence finally reaches the
			// user, not a paraphrase of it.
			return { available: false, reason: "Kokoro weights are missing. Download them from the Local TTS panel." };
		} catch (err) {
			return {
				available: false,
				reason: `Could not check whether Kokoro is installed: ${err instanceof Error ? err.message : String(err)}`,
			};
		}
	}

	/** Which weights build is on disk and would be used, if any. */
	async installedWeights(): Promise<WeightsVariant | { path: string } | null> {
		const plan = await this.planBackend().catch(() => null);
		if (!plan) return null;
		return (
			Object.values(KOKORO_WEIGHTS).find((w) => w.path === plan.weights.path) ??
			plan.weights
		);
	}

	/**
	 * What this engine would load right now, without loading it.
	 *
	 * The answer depends on the GPU and on what has been downloaded, so it
	 * cannot be derived from settings alone, and a settings page that guessed
	 * would be wrong exactly when it matters.
	 */
	async plannedBackend(): Promise<{ device: "wasm" | "webgpu"; path: string } | null> {
		const plan = await this.planBackend().catch(() => null);
		return plan ? { device: plan.device, path: plan.weights.path } : null;
	}

	/**
	 * Decide backend and weights together, from what the hardware offers and
	 * what is actually downloaded.
	 *
	 * The GPU is only worth taking if a build it can load is present: falling
	 * back to the CPU with weights that exist beats failing on a GPU with
	 * weights that do not.
	 */
	private async planBackend(): Promise<{
		device: "wasm" | "webgpu";
		weights: { path: string; dtype: KokoroDtype };
		why: string;
	}> {
		const wantGpu =
			(this.options.device === "webgpu" || this.options.device === "auto") &&
			this.options.gpuEligible !== false;
		if (wantGpu) {
			const gpu = await probeGpu();
			if (gpu.usable) {
				for (const candidate of weightsOrder("webgpu", this.options.weights, gpu.f16)) {
					if (await this.store.exists(candidate.path)) {
						return {
							device: "webgpu",
							weights: candidate,
							why: `GPU (${gpu.detail}) with ${candidate.path}`,
						};
					}
				}
				this.infoCb?.(
					`GPU available (${gpu.detail}) but no GPU-loadable weights are downloaded; using the CPU`,
				);
			} else {
				this.infoCb?.(`no GPU: ${gpu.detail}`);
			}
		}

		const preference = this.options.weights === "gpu" ? "fast" : this.options.weights;
		for (const candidate of weightsOrder("wasm", preference)) {
			if (await this.store.exists(candidate.path)) {
				return { device: "wasm", weights: candidate, why: `CPU with ${candidate.path}` };
			}
		}
		throw new KokoroSetupError("Kokoro weights are missing. Download them from the Local TTS panel.");
	}

	async listVoices(): Promise<VoiceInfo[]> {
		return VOICES.map((v) => ({
			id: `kokoro:${v.file}`,
			name: `${v.name} (${v.lang})`,
			lang: v.lang,
			gender: v.gender,
			engineId: "kokoro" as const,
		}));
	}

	/**
	 * Switch voice without reloading the model.
	 *
	 * A Kokoro voice is a 512KB style vector, not a model, so a running worker
	 * only needs the extra bytes. Reloading for a voice change would cost the
	 * full model load for no reason.
	 */
	async selectVoice(voice: VoiceInfo): Promise<void> {
		this.voice = voice;
		if (!this.worker) return;
		await this.sendVoice(voice);
	}

	private async sendVoice(voice: VoiceInfo): Promise<void> {
		const path = voiceFilePath(voice.id);
		if (path === null) throw new Error(`${voice.id} is not a Kokoro voice. Pick one in the Local TTS panel.`);
		if (this.sentVoices.has(path)) return;
		const bytes = await this.store.readOptional(path);
		if (!bytes) {
			throw new Error(
				`Voice file ${path} is not downloaded. Download it from the voice library in the Local TTS panel.`,
			);
		}
		this.sentVoices.add(path);
		this.worker?.postMessage({ type: "voice", path, bytes } satisfies ToWorker, [bytes]);
	}

	/**
	 * Read a plugin file and expose it as a same-origin blob URL.
	 *
	 * Cache within this engine instance until disposal: the worker imports the
	 * glue module after construction, so its URL must remain valid until then.
	 */
	private async blobFor(vaultPath: string, type: string): Promise<string> {
		const cached = this.blobs.get(vaultPath);
		if (cached) return cached;
		const bytes = await this.store.readPluginFile(vaultPath);
		const url = URL.createObjectURL(new Blob([bytes], { type }));
		this.blobs.set(vaultPath, url);
		return url;
	}

	/**
	 * Expose a bundled runtime asset as a same-origin blob URL.
	 *
	 * Unpacks lazily and caches per instance, so a reader on a system voice
	 * never decompresses the 21 MB WebGPU build at all (ADR 0028). The
	 * verification happens inside `unpackRuntimeFile`; a corrupt pack throws
	 * before any Worker is constructed, which is the visible-failure
	 * direction the project requires rather than a half-booted worker.
	 */
	private async bundledRuntimeBlob(name: string, type: string): Promise<string> {
		const cached = this.blobs.get(name);
		if (cached) return cached;
		let bytes: ArrayBuffer | Uint8Array = await readBundledRuntime(name);
		if (name === RUNTIME_FILES[2]) {
			// onnxruntime spawns its thread-pool workers from this same module
			// URL, and those nested workers never run browser-environment.ts. On
			// Electron they still see Node's `process`, take the Node branch and
			// `import("worker_threads")`, which a browser worker cannot resolve.
			// Hiding the binding first, as the Kokoro worker does for itself,
			// keeps every worker spawned from the glue on the browser path.
			const prelude = new TextEncoder().encode(GLUE_PRELUDE);
			const body = new Uint8Array(bytes);
			const joined = new Uint8Array(prelude.length + body.length);
			joined.set(prelude, 0);
			joined.set(body, prelude.length);
			bytes = joined;
		}
		const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
		this.blobs.set(name, url);
		return url;
	}

	/**
	 * Get the Kokoro worker as a blob URL.
	 *
	 * The worker code is embedded in main.js at build time as a base64 string.
	 * If that is not available (older build or fallback), fetch from the plugin file.
	 */
	private async getWorkerBlobUrl(): Promise<string> {
		// Check if the inlined worker code is available
		const globalWithWorker = window as unknown as Record<string, unknown>;
		const workerCodeBase64 = globalWithWorker.KOKORO_WORKER_CODE as string | undefined;

		if (workerCodeBase64) {
			// Decode the base64 worker code and create a blob URL
			const binaryString = atob(workerCodeBase64);
			const bytes = new Uint8Array(binaryString.length);
			for (let i = 0; i < binaryString.length; i++) {
				bytes[i] = binaryString.charCodeAt(i);
			}
			const url = URL.createObjectURL(new Blob([bytes.buffer], { type: "text/javascript" }));
			this.blobs.set("__worker__", url);
			return url;
		}

		// Fall back to reading from the plugin file
		return await this.blobFor(this.store.workerPath, "text/javascript");
	}

	/**
	 * Load the model, giving up on threads rather than on loading.
	 *
	 * The worker already falls back from a thread pool to a single thread when
	 * onnxruntime refuses to start one. This is the outer net for the case
	 * that fallback cannot catch: a nested worker that fails asynchronously
	 * surfaces as an uncaught error in the worker, not as a rejection from the
	 * load we are awaiting. Reported failures there have no stack worth
	 * reading, so the only honest response is to retry the boring way.
	 */
	async load(): Promise<void> {
		if (this.ready) return await this.ready;
		// Said on every load that skips the attempt, not only the first: a user
		// who configured four threads and is quietly given one deserves to
		// know why, that the memory lasts only this session, and how to clear
		// it. Counts and a remedy only, no worker text (non-negotiable 1).
		if (this.threadedLoadFailed && this.requestedThreads > 1) {
			this.infoCb?.(
				`skipping the ${this.requestedThreads}-thread attempt: it failed earlier in this ` +
					`Obsidian session. Reload Obsidian to try again.`,
			);
		}
		try {
			await this.loadOnce();
		} catch (err) {
			// A missing file is not a thread failure: retrying single-threaded
			// cannot cure it, and flagging it would switch threads off for the
			// rest of the session.
			if (err instanceof KokoroSetupError) throw err;
			if (this.options.threads <= 1) throw err;
			this.infoCb?.(
				`threaded load failed (${err instanceof Error ? err.message : String(err)}); retrying single-threaded`,
			);
			// Remembered for the session so an incidental option re-read cannot
			// resurrect the count that just failed (NRL-102, docs/adr/0034).
			this.threadedLoadFailed = true;
			this.options = { ...this.options, threads: 1 };
			await this.dispose();
			await this.loadOnce();
		}
	}

	private async loadOnce(): Promise<void> {
		if (this.ready) return await this.ready;

		this.ready = (async () => {
			const files: ModelFile[] = [];
			for (const path of ["config.json", "tokenizer.json", "tokenizer_config.json"]) {
				const bytes = await this.store.readOptional(path);
				if (bytes) files.push({ path, bytes });
			}

			// Backend and weights are one decision, not two. The GPU can only
			// load some builds, so choosing it without checking what is on
			// disk would mean loading nothing at all.
			const plan = await this.planBackend();
			this.infoCb?.(`backend choice: ${plan.why}`);

			const weights = await this.store.readOptional(plan.weights.path);
			if (!weights) {
				throw new KokoroSetupError("Kokoro weights are missing. Download them from the Local TTS panel.");
			}
			files.push({ path: plan.weights.path, bytes: weights });
			const dtype = plan.weights.dtype;
			this.loadedDtype = dtype;

			const voicePath = voiceFilePath(this.voice.id);
			if (voicePath === null) {
				throw new KokoroSetupError(`${this.voice.id} is not a Kokoro voice. Pick one in the Local TTS panel.`);
			}
			const voiceBytes = await this.store.readOptional(voicePath);
			if (!voiceBytes) {
				throw new KokoroSetupError(
					`Voice file ${voicePath} is not downloaded. Download it from the voice library in the Local TTS panel.`,
				);
			}
			files.push({ path: voicePath, bytes: voiceBytes });
			this.sentVoices = new Set([voicePath]);

			// The worker script and the onnxruntime binary are turned into blob
			// URLs rather than loaded from a path. A blob URL inherits this
			// document's origin, so the Worker is same-origin, whereas any
			// `app://<vault-hash>` resource URL Obsidian hands out is a
			// different origin and cannot construct a Worker at all.
			const workerBlob = await this.getWorkerBlobUrl();
			const ortBlob = await this.bundledRuntimeBlob(
				RUNTIME_FILES[2],
				"text/javascript",
			);
			const wasmBlob = await this.bundledRuntimeBlob(
				RUNTIME_FILES[3],
				"application/wasm",
			);

			const worker = new Worker(workerBlob, { type: "classic" });
			this.worker = worker;

			const booted = new Promise<void>((resolve, reject) => {
				worker.addEventListener("message", (event: MessageEvent<FromWorker>) => {
					const msg = event.data;
					switch (msg.type) {
						case "info":
							this.infoCb?.(msg.message);
							break;
						case "ready":
							this.runtime = { device: msg.device, threads: msg.threads };
							this.infoCb?.(`kokoro ready on ${this.runtimeInfo()}`);
							resolve();
							break;
						case "audio": {
							const entry = this.pending.get(msg.id);
							if (entry) {
								this.pending.delete(msg.id);
								entry.resolve({ pcm: msg.pcm, sampleRate: msg.sampleRate });
							}
							break;
						}
						case "error": {
							if (msg.id !== undefined) {
								// The worker only posts an id-bearing error when a
								// `speak` threw inside onnxruntime, and one such
								// failure was observed to leave every later
								// synthesis failing in milliseconds until the
								// plugin was reloaded (NRL-101). Mark the session
								// here rather than in a catch around the await:
								// a catch is a wider set that also sees
								// `dispose()`'s own rejection of concurrent
								// prefetched pendings - which the recycle itself
								// produces, so it would re-arm the flag the
								// recycle just consumed - and `sendVoice()`'s
								// missing-file throw, which no reload can fix.
								// Set before the lookup, so an error for an id
								// nobody is waiting on any more still counts.
								this.sessionFailed = true;
								const entry = this.pending.get(msg.id);
								if (entry) {
									this.pending.delete(msg.id);
									entry.reject(new Error(msg.message));
								}
							} else {
								const err = new Error(msg.message);
								if (msg.stack) (err as Error & { workerStack?: string }).workerStack = msg.stack;
								reject(err);
							}
							break;
						}
					}
				});
				worker.addEventListener("error", (event) => {
					reject(new Error(event.message || "Kokoro worker failed to start"));
				});
			});

			const message: ToWorker = {
				type: "init",
				modelId: KOKORO_MODEL_ID,
				modelBase: this.store.modelBase,
				// The runtime is addressed by explicit URLs rather than a
				// directory prefix, because the glue module is loaded with a
				// dynamic import that no fetch shim can intercept. onnxruntime
				// accepts an object here and uses each URL verbatim.
				wasmPaths: { mjs: ortBlob, wasm: wasmBlob },
				files,
				dtype,
				// Already resolved against the adapter and what is downloaded;
				// the worker's own probe is the backstop, not the decision.
				device: plan.device,
				threads: this.options.threads,
			};
			worker.postMessage(
				message,
				files.map((f) => f.bytes),
			);

			await booted;
		})();

		try {
			await this.ready;
			this.prepared = true;
		} catch (err) {
			this.ready = null;
			this.prepared = false;
			this.worker?.terminate();
			this.worker = null;
			this.sentVoices.clear();
			throw err;
		}
	}

	/**
	 * Drop synthesis that nobody is waiting for any more.
	 *
	 * Rejecting the caller's promises is only half of it: without telling the
	 * worker, its queue keeps grinding through abandoned sentences and the
	 * next thing the user actually asked for waits behind all of them.
	 */
	cancelPending(): void {
		for (const entry of this.pending.values()) {
			entry.reject(new DOMException("Aborted", "AbortError"));
		}
		this.pending.clear();
		this.worker?.postMessage({ type: "cancel" } satisfies ToWorker);
		this.fallback?.cancelPending();
	}

	/**
	 * Throw away a worker that reported a synthesis failure, once (NRL-101).
	 *
	 * This fixes the BLAST RADIUS of such a failure, not its trigger. The one
	 * observed `OrtRun ... invalid expand shape` crash is not reproduced
	 * anywhere and nothing here makes it less likely; what is reproduced is
	 * that afterwards the next read got the same worker and the same
	 * onnxruntime session, so every later read failed in milliseconds until
	 * Obsidian was reloaded. `dispose()` is the exact teardown a plugin reload
	 * performs - it is the only caller of `worker.terminate()` - which is the
	 * only recovery anyone has observed to work. It is NOT established that
	 * recycling cures an ORT session that has entered that state.
	 *
	 * There is no retry inside the failing call: a reload costs a full cold
	 * load, and silently spending several seconds inside one `synthesize()`
	 * would read as a hang. The failing read reports the engine's own message
	 * and the NEXT read pays for the reload, with a loading notice.
	 *
	 * The budget is one recycle per successful-synthesis epoch, so a session
	 * that stays broken is not reloaded on every read for the rest of the
	 * session; the second failure after a spent recycle gets
	 * `KOKORO_RELOAD_REQUIRED` immediately instead.
	 */
	private async recycleIfSessionFailed(): Promise<void> {
		if (!this.sessionFailed) return;
		if (this.recycleSpent) throw new Error(KOKORO_RELOAD_REQUIRED);
		this.sessionFailed = false;
		// Nothing on this path fetches, and that is structural rather than
		// careful (non-negotiable 6): `loadOnce()` reads config, tokenizer,
		// weights and voice from the vault store, the worker script from the
		// in-memory base64, and the two runtime files from the pack inside
		// main.js. The cost is real - `dispose()` revokes the blob cache, so
		// the weights are re-read and the pack re-inflated - and is the reason
		// the reload is deferred to the next read rather than retried here.
		await this.dispose();
		// AFTER the dispose, not before: `dispose()` clears `recycleSpent`, so
		// assigning it first would hand the budget straight back. That is also
		// what makes a settings change (`setOptions` -> `dispose`) refill the
		// budget while the recycle's own dispose cannot. Do not hoist this.
		this.recycleSpent = true;
		this.infoCb?.("recycling the Kokoro worker after a reported session failure");
		try {
			await this.load();
		} catch (err) {
			// A failed reload leaves an ordinary cold engine: `loadOnce()`'s
			// catch already nulled `worker` and `ready`. So give the budget
			// back - otherwise the reload notice would fire on a perfectly
			// healthy later retry - and let load()'s own error through
			// unchanged. Its messages ("Kokoro weights are missing...",
			// "Bundled ONNX Runtime is corrupted...") are already actionable,
			// and replacing them with a generic "reload Obsidian" would hide
			// the real cause, which is the opposite of this ticket's purpose.
			this.recycleSpent = false;
			throw err;
		}
	}

	async synthesize(req: SynthRequest, signal: AbortSignal): Promise<SynthResult> {
		if (signal.aborted) throw new DOMException("Aborted", "AbortError");
		await this.recycleIfSessionFailed();
		// Prefetch starts several requests at once. Every caller must await the
		// shared boot promise, not just the caller that started loading.
		await this.load();
		// A voice picked after the model loaded still has to reach the worker.
		await this.sendVoice(this.voice);
		if (signal.aborted) throw new DOMException("Aborted", "AbortError");

		const id = this.nextId++;
		const pcm = await new Promise<{ pcm: Float32Array; sampleRate: number }>(
			(resolve, reject) => {
				const onAbort = (): void => {
					this.pending.delete(id);
					reject(new DOMException("Aborted", "AbortError"));
				};
				signal.addEventListener("abort", onAbort, { once: true });

				this.pending.set(id, {
					resolve: (value) => {
						signal.removeEventListener("abort", onAbort);
						resolve(value);
					},
					reject: (err) => {
						signal.removeEventListener("abort", onAbort);
						reject(err);
					},
				});

				const message: ToWorker = {
					type: "speak",
					id,
					text: req.chunk.text,
					voice: this.voice.id.replace(/^kokoro:/, ""),
				};
				this.worker?.postMessage(message);
			},
		);

		// The only thing that refills the recycle budget without a dispose.
		// Without it, one transient failure would arm the reload notice for the
		// rest of the engine instance's life (NRL-101).
		this.recycleSpent = false;

		const sampleRate = pcm.sampleRate || SAMPLE_RATE;
		let peak = 0;
		let bad = 0;
		for (const v of pcm.pcm) {
			if (Number.isFinite(v)) peak = Math.max(peak, Math.abs(v));
			else bad += 1;
		}
		this.infoCb?.(
			`synthesized ${pcm.pcm.length} samples at ${sampleRate} Hz (peak ${peak.toFixed(3)}, ${bad} non-finite)`,
		);
		if (bad > 0) {
			const alt = await this.fallbackEngine();
			if (alt) {
				this.infoCb?.(`invalid audio from ${this.loadedDtype}; retrying this passage with q8`);
				alt.voice = this.voice;
				return await alt.synthesize(req, signal);
			}
			// NaN samples convert to digital silence, so without this the
			// sentence "plays" as several seconds of nothing. Seen with the
			// q4f16 weights on the WASM CPU path, whose fp16 ops can overflow.
			throw new Error(
				`Kokoro produced invalid audio (${bad} of ${pcm.pcm.length} samples were not numbers). ` +
					`The current weights fail on this passage on this CPU; try the "CPU Small (q8)" weights in the Local TTS panel.`,
			);
		}
		const wav = pcmToWav(float32ToPcm16(pcm.pcm), sampleRate);
		const info = durationOf(wav, sampleRate);
		return {
			audio: wav,
			sampleRate,
			durationMs: info,
			words: allocateWordTimings(req.chunk, info),
		};
	}

	/**
	 * The q8 engine to retry a NaN passage on, or null when there is none.
	 *
	 * q4f16 on the WASM path can divide 0 by 0 inside the vocoder's phase
	 * step and turn a whole passage to NaN, depending on the text. The q8
	 * build does not use that path. It is slower, so it serves only the
	 * passages that fail, never the whole read.
	 */
	private async fallbackEngine(): Promise<KokoroEngine | null> {
		if (this.loadedDtype === "q8" || this.loadedDtype === null) return null;
		if (this.fallback) return this.fallback;
		if (!(await this.store.exists(KOKORO_WEIGHTS.small.path))) return null;
		const alt = new KokoroEngine(
			this.store,
			{ device: "wasm", threads: this.options.threads, weights: "small" },
			this.simdSupported,
		);
		alt.onInfo((m) => this.infoCb?.(`q8 fallback: ${m}`));
		this.fallback = alt;
		return alt;
	}

	async dispose(): Promise<void> {
		const alt = this.fallback;
		this.fallback = null;
		if (alt) await alt.dispose();
		for (const entry of this.pending.values()) {
			entry.reject(new Error("Kokoro engine disposed"));
		}
		this.pending.clear();
		try {
			this.worker?.postMessage({ type: "dispose" } satisfies ToWorker);
		} catch {
			// worker may already be gone
		}
		this.worker?.terminate();
		this.worker = null;
		this.ready = null;
		this.prepared = false;
		this.runtime = null;
		this.loadedDtype = null;
		// A disposed engine has no suspect session left to recycle, and the
		// next load is an ordinary cold one, so both NRL-101 flags reset here.
		// This is deliberately the thing that refills the recycle budget after
		// a settings change (`setOptions` disposes) or a plugin reload, and it
		// is why `recycleIfSessionFailed` assigns `recycleSpent` AFTER awaiting
		// this method rather than before.
		this.sessionFailed = false;
		this.recycleSpent = false;
		// `threadedLoadFailed` is deliberately NOT reset here, and that is the
		// one line a tidy-up is most likely to "finish". A dispose means the
		// next load is cold, which is precisely when the failed threaded
		// attempt would be re-paid, so resetting it here would undo NRL-102
		// entirely - `setOptions` disposes, and a settings change is the path
		// the defect arrived on. It is cleared only by an explicit change to a
		// different thread count, or by the engine instance going away with the
		// plugin (docs/adr/0034).
		this.sentVoices.clear();
		for (const url of this.blobs.values()) URL.revokeObjectURL(url);
		this.blobs.clear();
	}
}

/**
 * Prepended to the onnxruntime glue module so its nested thread-pool workers
 * do not mistake Electron's `process` for a Node host.
 */
export const GLUE_PRELUDE =
	'if("process" in self){Reflect.defineProperty(self,"process",{value:undefined,configurable:true,writable:true});}\n';

/** Kokoro emits float samples; browsers want 16-bit PCM. */
function float32ToPcm16(input: Float32Array): ArrayBuffer {
	const out = new Int16Array(input.length);
	for (let i = 0; i < input.length; i++) {
		const clamped = Math.max(-1, Math.min(1, input[i]!));
		out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
	}
	return out.buffer;
}

function durationOf(wav: ArrayBuffer, sampleRate: number): number {
	// 16-bit mono: bytes per second is sampleRate * 2.
	const payload = wav.byteLength - 44;
	return Math.max(0, (payload / (sampleRate * 2)) * 1000);
}

export { KOKORO_MODEL_ID, VOICES as KOKORO_VOICES };
