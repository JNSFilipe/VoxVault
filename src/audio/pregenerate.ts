import type { SpeechChunk } from "./types";
import { planUnits } from "./player";

/**
 * "Generate audio": synthesise every passage of a note ahead of reading it,
 * so the read that follows plays from kept audio with no wait between
 * passages. No obsidian import, so the suite can drive it.
 *
 * The passages are `planUnits` with the player's own grouping, which is what
 * makes a later read find them: the player plans the same passages from the
 * same chunks, whichever sentence it starts at.
 */

export interface PassageKeeper {
	generate(chunk: SpeechChunk, signal: AbortSignal): Promise<"kept" | "generated">;
}

export interface PregenerateProgress {
	/** Passages finished so far, kept or generated. */
	done: number;
	total: number;
	/** Of `done`, how many were already kept and needed no synthesis. */
	alreadyKept: number;
}

/**
 * How many times a passage is asked for again after its synthesis was
 * cancelled by someone else: a Stop of a read empties the engine's whole
 * queue, including this passage, without this run having been stopped.
 */
const RETRIES_AFTER_FOREIGN_CANCEL = 3;

/**
 * `keepers` are worked in parallel, each taking the next passage in reading
 * order as it finishes its last, so the first passages are ready first. More
 * than one is worth it only on a CPU with cores to spare: one Kokoro worker
 * does not keep a desktop's cores busy (measured on an Apple M2: one worker
 * makes audio at 1.1x real time with 4 or 8 threads, two at 1.66x).
 */
export async function pregenerate(
	keepers: PassageKeeper | readonly PassageKeeper[],
	chunks: readonly SpeechChunk[],
	groupChars: number,
	signal: AbortSignal,
	onProgress: (progress: PregenerateProgress) => void,
): Promise<PregenerateProgress> {
	const workers = ([] as PassageKeeper[]).concat(keepers);
	const units = planUnits(chunks, groupChars);
	const progress: PregenerateProgress = { done: 0, total: units.length, alreadyKept: 0 };
	onProgress({ ...progress });
	// One worker's failure stops the others rather than leaving them running
	// after the run has already reported it.
	const failed = new AbortController();
	const stop = (): void => failed.abort();
	signal.addEventListener("abort", stop, { once: true });
	let next = 0;
	const work = async (keeper: PassageKeeper): Promise<void> => {
		while (next < units.length) {
			const unit = units[next++]!;
			for (let attempt = 0; ; attempt++) {
				if (signal.aborted || failed.signal.aborted) throw new DOMException("Aborted", "AbortError");
				try {
					const outcome = await keeper.generate(unit.chunk, failed.signal);
					if (outcome === "kept") progress.alreadyKept += 1;
					break;
				} catch (err) {
					const foreignCancel = err instanceof Error && err.name === "AbortError" && !failed.signal.aborted;
					if (!foreignCancel || attempt >= RETRIES_AFTER_FOREIGN_CANCEL) throw err;
				}
			}
			progress.done += 1;
			onProgress({ ...progress });
		}
	};
	try {
		const results = await Promise.allSettled(
			workers.map((keeper) =>
				work(keeper).catch((err: unknown) => {
					failed.abort();
					throw err;
				}),
			),
		);
		// The first real failure, not the AbortErrors it caused in the others.
		const errors = results.flatMap((r) => (r.status === "rejected" ? [r.reason as unknown] : []));
		const real = errors.find((e) => !(e instanceof Error && e.name === "AbortError"));
		if (errors.length > 0) throw real ?? errors[0];
	} finally {
		signal.removeEventListener("abort", stop);
	}
	return progress;
}
