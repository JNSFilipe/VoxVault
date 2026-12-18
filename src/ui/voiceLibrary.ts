import { App, Modal, Notice, setIcon } from "obsidian";
import type LocalTtsReaderPlugin from "../main";
import { KOKORO_VOICES, VOICE_FILE_SIZE_BYTES } from "../engines/onnx/kokoro";
import { listInstalledVoices } from "./modelStore";

type Voice = (typeof KOKORO_VOICES)[number];

const LANGUAGES: Array<{ tag: string; label: string }> = [
	{ tag: "", label: "All" },
	{ tag: "en-US", label: "American English" },
	{ tag: "en-GB", label: "British English" },
];

/** Best first: the letter, then + before nothing before -. */
function rank(grade: string): number {
	const letter = grade.charCodeAt(0) - 65;
	return letter + (grade.endsWith("+") ? -0.3 : grade.endsWith("-") ? 0.3 : 0);
}

export function languageLabel(tag: string): string {
	return LANGUAGES.find((l) => l.tag === tag)?.label ?? tag;
}

/**
 * Every Kokoro voice in one list: listen to the downloaded ones, download or
 * remove any, and tap a downloaded one to read with it.
 *
 * A modal rather than a table in the panel: the list is long, and on a phone
 * a modal gets the whole screen. Downloads keep going if it is closed; the
 * plugin's `DownloadManager` owns them.
 */
export class VoiceLibraryModal extends Modal {
	private language = "";
	private installed: Set<string> | null = null;
	private off: (() => void) | null = null;
	private listEl: HTMLElement | null = null;
	private listening: string | null = null;

	constructor(
		app: App,
		private readonly plugin: LocalTtsReaderPlugin,
	) {
		super(app);
	}

	override onOpen(): void {
		this.modalEl.addClass("local-tts-voice-library");
		this.setTitle("Voices");
		const { contentEl } = this;
		contentEl.createEl("p", {
			cls: "local-tts-muted",
			text:
				`Each voice is a small download (about ${(VOICE_FILE_SIZE_BYTES / 1_000_000).toFixed(1)} MB). ` +
				"Quality is the Kokoro project's own rating, from A (best) to F. Tap a downloaded voice to read with it.",
		});
		const filters = contentEl.createDiv({ cls: "local-tts-chips" });
		for (const lang of LANGUAGES) {
			const chip = filters.createEl("button", { cls: "local-tts-chip", text: lang.label, attr: { type: "button" } });
			chip.toggleClass("is-active", lang.tag === this.language);
			chip.addEventListener("click", () => {
				this.language = lang.tag;
				filters.querySelectorAll(".local-tts-chip").forEach((el) => el.removeClass("is-active"));
				chip.addClass("is-active");
				this.draw();
			});
		}
		this.listEl = contentEl.createDiv({ cls: "local-tts-list" });
		this.off = this.plugin.downloads.onChange(() => void this.refresh());
		void this.refresh();
	}

	override onClose(): void {
		this.off?.();
		this.off = null;
		this.contentEl.empty();
	}

	private async refresh(): Promise<void> {
		const files = await listInstalledVoices(this.app.vault.adapter, this.plugin.kokoroModelPath());
		this.installed = new Set(files.map((f) => f.file.replace(/\.bin$/, "")));
		this.draw();
	}

	private draw(): void {
		const list = this.listEl;
		if (!list) return;
		list.empty();
		const voices = KOKORO_VOICES.filter((v) => !this.language || v.lang === this.language).sort(
			(a, b) => rank(a.grade) - rank(b.grade) || a.name.localeCompare(b.name),
		);
		for (const voice of voices) this.drawVoice(list, voice);
	}

	private drawVoice(list: HTMLElement, voice: Voice): void {
		const id = `kokoro:${voice.file}`;
		const present = this.installed?.has(voice.file) ?? false;
		const selected = this.plugin.settings.voiceId === id && present;
		const item = list.createDiv({ cls: "local-tts-list-item" });
		item.toggleClass("is-selected", selected);
		item.toggleClass("is-missing", !present);

		const mark = item.createDiv({ cls: "local-tts-list-mark" });
		if (selected) setIcon(mark, "check");

		const main = item.createDiv({ cls: "local-tts-list-main" });
		const title = main.createDiv({ cls: "local-tts-list-title", text: voice.name });
		if (selected) title.createSpan({ cls: "local-tts-badge", text: "In use" });
		main.createDiv({
			cls: "local-tts-list-detail",
			text: `${languageLabel(voice.lang)} · ${voice.gender === "female" ? "Female" : voice.gender === "male" ? "Male" : "Neutral"} · Quality ${voice.grade}`,
		});

		const actions = item.createDiv({ cls: "local-tts-list-actions" });
		if (present) {
			const listen = actions.createEl("button", { cls: "local-tts-icon-button", attr: { type: "button", "aria-label": `Listen to ${voice.name}` } });
			setIcon(listen, this.listening === voice.file ? "loader" : "volume-2");
			listen.addEventListener("click", (event) => {
				event.stopPropagation();
				if (this.listening) return;
				this.listening = voice.file;
				setIcon(listen, "loader");
				listen.addClass("is-busy");
				void this.plugin
					.listenToVoice(id)
					.catch((err: unknown) => new Notice(`Could not play a sample: ${err instanceof Error ? err.message : String(err)}`))
					.finally(() => {
						this.listening = null;
						listen.removeClass("is-busy");
						setIcon(listen, "volume-2");
					});
			});
			const remove = actions.createEl("button", { cls: "local-tts-icon-button", attr: { type: "button", "aria-label": `Remove ${voice.name}` } });
			setIcon(remove, "trash-2");
			remove.addEventListener("click", (event) => {
				event.stopPropagation();
				this.plugin.downloads.confirmRemoveVoice(voice.file, voice.name);
			});
		} else {
			this.plugin.downloads.button(actions, `voice:${voice.file}`, "Download");
		}

		if (present && !selected) {
			item.addClass("is-clickable");
			item.tabIndex = 0;
			const choose = (): void => {
				void this.plugin.setVoice(id).then(() => this.draw());
			};
			item.addEventListener("click", choose);
			item.addEventListener("keydown", (event) => {
				if (event.key !== "Enter" && event.key !== " ") return;
				event.preventDefault();
				choose();
			});
		}
	}
}
