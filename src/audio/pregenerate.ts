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

export async function pregenerate(
	keeper: PassageKeeper,
	chunks: readonly SpeechChunk[],
	groupChars: number,
	signal: AbortSignal,
	onProgress: (progress: PregenerateProgress) => void,
): Promise<PregenerateProgress> {
	const units = planUnits(chunks, groupChars);
	const progress: PregenerateProgress = { done: 0, total: units.length, alreadyKept: 0 };
	onProgress({ ...progress });
	for (const unit of units) {
		for (let attempt = 0; ; attempt++) {
			if (signal.aborted) throw new DOMException("Aborted", "AbortError");
			try {
				const outcome = await keeper.generate(unit.chunk, signal);
				if (outcome === "kept") progress.alreadyKept += 1;
				break;
			} catch (err) {
				const foreignCancel = err instanceof Error && err.name === "AbortError" && !signal.aborted;
				if (!foreignCancel || attempt >= RETRIES_AFTER_FOREIGN_CANCEL) throw err;
			}
		}
		progress.done += 1;
		onProgress({ ...progress });
	}
	return progress;
}
