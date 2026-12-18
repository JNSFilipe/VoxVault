import { App, Modal, Notice } from "obsidian";
import type LocalTtsReaderPlugin from "../main";
import { KOKORO_WEIGHTS, VOICE_FILE_SIZE_BYTES, type WeightsKey } from "../engines/onnx/kokoro";
import { describeModelDownload, downloadModel, downloadVoice, removeModelBuild, removeVoice } from "./modelStore";

/** Radius of the download button's progress ring, in its 20-unit viewBox. */
const RING_RADIUS = 7;

/** "build:<weights key>" or "voice:<voice file without .bin>". */
export type DownloadKey = `build:${WeightsKey}` | `voice:${string}`;

interface Running {
	controller: AbortController;
	/** 0 to 1 once the size is known, null before that. */
	fraction: number | null;
}

/**
 * Every model and voice download, and every removal, in one place.
 *
 * Owned by the plugin rather than by a view, so a download goes on when the
 * panel or the voice library is closed, and whichever of them is open shows
 * its progress. Each starts only from a click (non-negotiable 6).
 */
export class DownloadManager {
	private running = new Map<DownloadKey, Running>();
	/** Buttons currently showing a download, so progress reaches whichever is on screen. */
	private buttons = new Map<DownloadKey, Set<HTMLButtonElement>>();
	private listeners = new Set<() => void>();

	constructor(
		private readonly app: App,
		private readonly plugin: LocalTtsReaderPlugin,
	) {}

	/** Be told when something was downloaded or removed. Returns the function that stops listening. */
	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private changed(): void {
		for (const listener of this.listeners) listener();
	}

	isRunning(key: DownloadKey): boolean {
		return this.running.has(key);
	}

	/**
	 * A button that downloads `key`: "Download", then a progress ring and
	 * "Cancel" while it runs, wherever and however often it is redrawn.
	 */
	button(parent: HTMLElement, key: DownloadKey, label: string): HTMLButtonElement {
		const button = parent.createEl("button", { cls: "mod-cta local-tts-dl-button", attr: { type: "button" } });
		button.dataset.label = label;
		const set = this.buttons.get(key) ?? new Set();
		set.add(button);
		this.buttons.set(key, set);
		this.paint(key);
		button.addEventListener("click", (event) => {
			event.stopPropagation();
			const active = this.running.get(key);
			if (active) active.controller.abort();
			else void this.start(key);
		});
		return button;
	}

	/** Draw every live button for `key` in its current state, and forget the detached ones. */
	private paint(key: DownloadKey): void {
		const set = this.buttons.get(key);
		if (!set) return;
		const active = this.running.get(key);
		for (const button of set) {
			if (!active) {
				button.empty();
				button.removeClass("local-tts-dl-active");
				button.addClass("mod-cta");
				button.setText(button.dataset.label ?? "Download");
				continue;
			}
			let ring = button.querySelector<SVGElement>(".local-tts-dl-ring");
			if (!ring) {
				button.empty();
				button.removeClass("mod-cta");
				button.addClass("local-tts-dl-active");
				ring = button.createSvg("svg", { cls: "local-tts-dl-ring", attr: { viewBox: "0 0 20 20" } });
				ring.createSvg("circle", { cls: "local-tts-dl-track", attr: { cx: "10", cy: "10", r: String(RING_RADIUS) } });
				ring.createSvg("circle", {
					cls: "local-tts-dl-arc",
					attr: { cx: "10", cy: "10", r: String(RING_RADIUS), transform: "rotate(-90 10 10)" },
				});
				button.createSpan({ text: "Cancel" });
			}
			const arc = ring.querySelector(".local-tts-dl-arc");
			const known = active.fraction !== null;
			ring.toggleClass("is-indeterminate", !known);
			const length = 2 * Math.PI * RING_RADIUS;
			const shown = known ? Math.min(1, Math.max(0, active.fraction ?? 0)) * length : length * 0.25;
			arc?.setAttribute("stroke-dasharray", `${shown} ${length}`);
		}
	}

	/** A redraw replaces buttons; drop the ones no longer in the document. */
	private prune(key: DownloadKey): void {
		const set = this.buttons.get(key);
		if (!set) return;
		for (const button of [...set]) if (!button.isConnected) set.delete(button);
		if (set.size === 0) this.buttons.delete(key);
	}

	private progress(key: DownloadKey, fraction: number | null): void {
		const active = this.running.get(key);
		if (!active) return;
		active.fraction = fraction;
		this.prune(key);
		this.paint(key);
	}

	async start(key: DownloadKey): Promise<void> {
		if (this.running.has(key)) return;
		const running: Running = { controller: new AbortController(), fraction: null };
		this.running.set(key, running);
		this.paint(key);
		try {
			if (key.startsWith("build:")) await this.downloadBuild(key.slice(6) as WeightsKey, key, running.controller.signal);
			else await this.downloadVoice(key.slice(6), key, running.controller.signal);
		} finally {
			this.running.delete(key);
			this.prune(key);
			this.paint(key);
			this.changed();
		}
	}

	/** One weights build, together with the voice it needs. */
	private async downloadBuild(weights: WeightsKey, key: DownloadKey, signal: AbortSignal): Promise<void> {
		const build = KOKORO_WEIGHTS[weights];
		const notice = new Notice(`Downloading ${build.label}...`, 0);
		try {
			// A stored voice from a removed engine (or none) is resolved to a
			// Kokoro voice here, at the click (rule 6).
			const choice = await this.plugin.resolveKokoroDownloadVoice();
			const result = await downloadModel(
				this.app,
				this.plugin.kokoroModelPath(),
				build.path,
				choice.file,
				({ file, loaded, total }) => {
					const pct = total > 0 ? ` (${Math.round((loaded / total) * 100)}%)` : "";
					notice.setMessage(`Downloading ${file}${pct}`);
					// The ring follows the weights, which are nearly all of the download.
					if (file === build.path) this.progress(key, total > 0 ? loaded / total : null);
				},
				signal,
			);
			const described = describeModelDownload(result, choice.notice);
			notice.setMessage(described.message);
			// Only once the voice file is on disk, so the stored id never names
			// a voice that is not there.
			if (result.ok && choice.persist) await this.plugin.setVoice(choice.voiceId);
			window.setTimeout(() => notice.hide(), result.ok && !choice.notice ? 3000 : 8000);
			// The engine may be holding an older build open.
			if (described.modelInstalled) await this.plugin.reloadKokoro();
		} catch (err) {
			notice.setMessage(`Download failed: ${errText(err)}`);
		}
	}

	private async downloadVoice(voice: string, key: DownloadKey, signal: AbortSignal): Promise<void> {
		const notice = new Notice(`Downloading voice ${voice} (~${(VOICE_FILE_SIZE_BYTES / 1_000_000).toFixed(1)} MB)...`, 0);
		try {
			const result = await downloadVoice(
				this.app,
				this.plugin.kokoroModelPath(),
				`${voice}.bin`,
				({ loaded, total }) => this.progress(key, total > 0 ? loaded / total : null),
				signal,
			);
			if (result.cancelled) notice.setMessage("Download cancelled.");
			else if (!result.ok) notice.setMessage(`Voice download failed: ${result.error}`);
			else {
				notice.setMessage(`Voice ${voice} downloaded.`);
				// With nothing usable chosen yet, the first voice downloaded is the
				// one wanted; otherwise the choice stays where the user put it.
				const usable = await this.plugin.usableVoices();
				if (!usable.some((v) => v.id === this.plugin.settings.voiceId)) await this.plugin.setVoice(`kokoro:${voice}`);
			}
			window.setTimeout(() => notice.hide(), result.ok ? 3000 : 6000);
		} catch (err) {
			notice.setMessage(`Voice download failed: ${errText(err)}`);
		}
	}

	/** Ask, then delete one weights build. */
	confirmRemoveBuild(weights: WeightsKey): void {
		const build = KOKORO_WEIGHTS[weights];
		new ConfirmModal(
			this.app,
			`Remove ${build.label}?`,
			`This deletes the downloaded ${build.label} model (${build.sizeMb} MB) from this device. You can download it again later.`,
			"Remove",
			() => {
				void (async () => {
					const result = await removeModelBuild(this.app.vault.adapter, this.plugin.kokoroModelPath(), weights);
					new Notice(
						result.ok
							? `Removed ${build.label} (${(result.freedBytes / 1_000_000).toFixed(1)} MB freed).`
							: `Could not remove ${build.label}${result.error ? `: ${result.error}` : "."}`,
					);
					if (result.ok && this.plugin.settings.kokoroWeights === weights) await this.plugin.setKokoroWeights("auto");
					await this.plugin.reloadKokoro();
					this.changed();
				})();
			},
		).open();
	}

	/** Ask, then delete one voice file. */
	confirmRemoveVoice(voice: string, name: string): void {
		const selected = this.plugin.settings.voiceId === `kokoro:${voice}`;
		new ConfirmModal(
			this.app,
			`Remove ${name}?`,
			selected
				? `This is the voice you read with. Removing it leaves no voice chosen until you pick another. You can download it again later.`
				: `This deletes the ${name} voice from this device. You can download it again later.`,
			"Remove",
			() => {
				void (async () => {
					const result = await removeVoice(this.app.vault.adapter, this.plugin.kokoroModelPath(), `${voice}.bin`);
					new Notice(
						result.ok ? `Removed ${name}.` : `Could not remove ${name}${result.error ? `: ${result.error}` : "."}`,
					);
					if (result.ok && selected) await this.plugin.clearVoice();
					await this.plugin.reloadKokoro();
					this.changed();
				})();
			},
		).open();
	}

	/** Stop every download, on unload. */
	cancelAll(): void {
		for (const active of this.running.values()) active.controller.abort();
	}
}

/**
 * A minimal "are you sure" prompt. Cancel, the close button and clicking
 * outside all close with no action; only the confirm button runs `onConfirm`.
 */
export class ConfirmModal extends Modal {
	constructor(
		app: App,
		private readonly modalTitle: string,
		private readonly message: string,
		private readonly confirmText: string,
		private readonly onConfirm: () => void,
	) {
		super(app);
	}

	override onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl("h2", { text: this.modalTitle });
		contentEl.createEl("p", { text: this.message });
		const buttonRow = contentEl.createDiv({ cls: "modal-button-container" });
		buttonRow.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.close());
		const confirmButton = buttonRow.createEl("button", { text: this.confirmText, cls: "mod-warning" });
		confirmButton.addEventListener("click", () => {
			this.close();
			this.onConfirm();
		});
	}

	override onClose(): void {
		this.contentEl.empty();
	}
}

function errText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
