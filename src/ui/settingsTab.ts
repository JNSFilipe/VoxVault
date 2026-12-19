import { App, Notice, Platform, Setting, setIcon, type ColorComponent } from "obsidian";
import type LocalTtsReaderPlugin from "../main";
import type { Settings } from "../settings";
import {
	describeKokoroVoiceFile,
	KOKORO_MODEL_METADATA,
	KOKORO_WEIGHTS,
	WEIGHTS_KEYS,
	GPU_CAPABLE_WEIGHTS,
	type WeightsKey,
	probeGpu,
} from "../engines/onnx/kokoro";
import { RUNTIME_FILES } from "../engines/onnx/runtime";
import { getInstalledSizeMb, getTotalUsage } from "./modelStore";
import { compileSkipPattern } from "../text/skipPatterns";
import { isAcceptableColourInput } from "./highlightColour";
import { ConfirmModal } from "./downloads";
import { VoiceLibraryModal, languageLabel } from "./voiceLibrary";

/**
 * The plugin's panel, drawn into any container (the sidebar view hosts it).
 *
 * One page, top to bottom in the order a person needs it: what is missing
 * before anything can be read (Get started), the note in front and how much
 * of its audio is ready (This note), the voice, then the less-visited groups,
 * collapsed. No tables and no sub-pages: every row is a single-column card or
 * list, so the same layout works in a narrow sidebar and on a phone.
 */
export class SettingsPanel {
	private root: HTMLElement | null = null;
	/** Listeners registered by the current drawing, detached before the next one. */
	private offs: Array<() => void> = [];
	/** Titles of the collapsible groups that are expanded; survives redraws. */
	private openSections = new Set<string>(["Voice"]);
	/** Containers already listening for row clicks, so a redraw does not stack listeners. */
	private wired = new WeakSet<HTMLElement>();
	private redrawTimer: number | null = null;

	constructor(
		private readonly app: App,
		private readonly plugin: LocalTtsReaderPlugin,
	) {}

	mount(containerEl: HTMLElement): void {
		this.root = containerEl;
		this.wireRowToggles(containerEl);
		this.draw();
	}

	/** Detach every listener this panel registered. Safe to call repeatedly. */
	unmount(): void {
		this.detach();
		if (this.redrawTimer !== null) window.clearTimeout(this.redrawTimer);
		this.redrawTimer = null;
		this.root = null;
	}

	private detach(): void {
		for (const off of this.offs) off();
		this.offs = [];
	}

	/** Redraw soon, once, however many changes arrive together. */
	private redraw(): void {
		if (this.redrawTimer !== null) return;
		this.redrawTimer = window.setTimeout(() => {
			this.redrawTimer = null;
			this.draw();
		}, 50);
	}

	private draw(): void {
		const root = this.root;
		if (!root) return;
		const scroller = root.closest<HTMLElement>(".local-tts-settings-scroll");
		const scrollTop = scroller?.scrollTop ?? 0;
		this.detach();
		root.empty();
		root.addClass("local-tts-panel");

		this.renderSetup(root);
		this.renderNote(root);
		this.renderVoice(root);
		this.renderContent(root);
		this.renderHighlight(root);
		this.renderSleepTimer(root);
		this.renderStorage(root);
		this.renderPerformance(root);

		this.offs.push(this.plugin.downloads.onChange(() => this.redraw()));
		if (scroller) scroller.scrollTop = scrollTop;
	}

	/**
	 * Make a click anywhere on a switch row flip its switch, which is also what
	 * makes the switches easy to hit on a phone. One delegated listener per
	 * container, because the rows are rebuilt on every redraw.
	 */
	private wireRowToggles(containerEl: HTMLElement): void {
		if (this.wired.has(containerEl)) return;
		this.wired.add(containerEl);
		containerEl.addEventListener("click", (event) => {
			const target = event.target;
			if (!(target instanceof Element)) return;
			if (target.closest(".checkbox-container, button, a, input, select, textarea, .local-tts-list-item")) return;
			const row = target.closest(".setting-item");
			row?.querySelector<HTMLElement>(".checkbox-container")?.click();
		});
	}

	/**
	 * A collapsible group; returns the element to draw its rows into. Open state
	 * is remembered by title across redraws.
	 */
	private section(parent: HTMLElement, title: string, icon: string): HTMLElement {
		const details = parent.createEl("details", { cls: "local-tts-section" });
		details.open = this.openSections.has(title);
		details.addEventListener("toggle", () => {
			if (details.open) this.openSections.add(title);
			else this.openSections.delete(title);
		});
		const summary = details.createEl("summary");
		setIcon(summary.createSpan({ cls: "local-tts-section-icon" }), icon);
		summary.createSpan({ text: title });
		return details.createDiv({ cls: "local-tts-section-body" });
	}

	private card(parent: HTMLElement, cls = ""): HTMLElement {
		return parent.createDiv({ cls: `local-tts-card ${cls}`.trim() });
	}

	/** Open a collapsed group and bring it into view, for "see more" links. */
	private reveal(title: string): void {
		this.openSections.add(title);
		this.draw();
		const target = [...(this.root?.querySelectorAll("details.local-tts-section") ?? [])].find(
			(d) => d.querySelector("summary")?.textContent === title,
		);
		target?.scrollIntoView({ block: "start", behavior: "smooth" });
	}

	// --- Get started -------------------------------------------------------

	/** What is missing before anything can be read, with the one button that fixes it. */
	private renderSetup(parent: HTMLElement): void {
		const host = parent.createDiv();
		void this.plugin.setupState().then((missing) => {
			if (!host.isConnected || !missing) {
				host.remove();
				return;
			}
			const card = this.card(host, "local-tts-setup");
			const head = card.createDiv({ cls: "local-tts-card-head" });
			setIcon(head.createSpan({ cls: "local-tts-card-icon" }), missing.missing === "device" ? "alert-triangle" : "sparkles");
			if (missing.missing === "device") {
				head.createSpan({ cls: "local-tts-card-title", text: "This device cannot run the voice model" });
				card.createEl("p", { text: missing.reason });
				return;
			}
			if (missing.missing === "model") {
				const weights = this.plugin.resolvedWeights();
				const build = KOKORO_WEIGHTS[weights];
				head.createSpan({ cls: "local-tts-card-title", text: "Get started" });
				card.createEl("p", {
					text:
						"Local TTS reads your notes with Kokoro, a neural voice that runs entirely on this device. " +
						"It needs a one-time download: the voice model and one voice.",
				});
				const actions = card.createDiv({ cls: "local-tts-card-actions" });
				this.plugin.downloads.button(actions, `build:${weights}`, `Download model (${build.sizeMb + 1} MB)`);
				const other = actions.createEl("button", { text: "Other sizes", attr: { type: "button" } });
				other.addEventListener("click", () => this.reveal("Model and storage"));
				card.createEl("p", {
					cls: "local-tts-muted",
					text: `${build.label}, recommended for this device. Downloaded from huggingface.co only when you click; no note text is ever sent.`,
				});
				return;
			}
			head.createSpan({ cls: "local-tts-card-title", text: "Choose a voice" });
			card.createEl("p", { text: "The model is ready. Download a voice to read with; you can add more later." });
			const actions = card.createDiv({ cls: "local-tts-card-actions" });
			const open = actions.createEl("button", { cls: "mod-cta", text: "Browse voices", attr: { type: "button" } });
			open.addEventListener("click", () => this.openVoiceLibrary());
		});
	}

	// --- This note ---------------------------------------------------------

	/**
	 * The note in front: how much of its audio is kept, and the two things to
	 * do with it, read it or generate the rest. Recounted when the note or its
	 * text changes, as reads and "Generate audio" keep passages, and after a
	 * download.
	 */
	private renderNote(parent: HTMLElement): void {
		const card = this.card(parent, "local-tts-note");
		const head = card.createDiv({ cls: "local-tts-card-head" });
		setIcon(head.createSpan({ cls: "local-tts-card-icon" }), "file-audio");
		const title = head.createSpan({ cls: "local-tts-card-title", text: "This note" });
		const bar = card.createDiv({ cls: "local-tts-progress" });
		const fill = bar.createDiv({ cls: "local-tts-progress-fill" });
		const summary = card.createDiv({ cls: "local-tts-note-summary", text: "Checking..." });
		const actions = card.createDiv({ cls: "local-tts-card-actions" });
		const read = actions.createEl("button", { cls: "mod-cta", attr: { type: "button" } });
		setIcon(read.createSpan(), "play");
		read.createSpan({ text: "Read" });
		const generate = actions.createEl("button", { attr: { type: "button" } });
		const status = card.createDiv({ cls: "local-tts-muted local-tts-note-status" });

		read.addEventListener("click", () => {
			// Synchronously inside the click, which is what lets audio start on a
			// phone once synthesis finishes (see Player.unlockAudio).
			void this.plugin.readActiveNote();
		});
		generate.addEventListener("click", () => {
			if (this.plugin.getGeneration()) this.plugin.stopGenerating();
			else if (!this.plugin.generateOpenNote()) new Notice("Open a note first.");
		});

		let latest = 0;
		const update = (): void => {
			const generation = this.plugin.getGeneration();
			generate.empty();
			setIcon(generate.createSpan(), generation ? "square" : "download");
			generate.createSpan({ text: generation ? "Stop generating" : "Generate audio" });

			const engine = this.plugin.getEngine();
			const runtime = engine.runtimeInfo();
			const reading = this.plugin.readStatusLine();
			status.setText(
				[reading, engine.isPrepared() ? `Model loaded${runtime ? ` on ${runtime}` : ""}` : "Model loads when you start reading"]
					.filter(Boolean)
					.join(" · "),
			);

			const mine = ++latest;
			void this.plugin.noteAudioStatus().then((note) => {
				if (mine !== latest || !card.isConnected) return;
				if (!note) {
					title.setText("No note open");
					summary.setText("Open a note to read it or generate its audio.");
					fill.setCssProps({ "--local-tts-progress": "0%" });
					read.disabled = true;
					generate.disabled = !generation;
					return;
				}
				read.disabled = false;
				generate.disabled = false;
				title.setText(note.title);
				const pct = note.passages === 0 ? 0 : Math.round((note.kept / note.passages) * 100);
				fill.setCssProps({ "--local-tts-progress": `${pct}%` });
				card.toggleClass("is-ready", note.passages > 0 && note.kept === note.passages);
				if (note.passages === 0) summary.setText("Nothing to read in this note.");
				else if (note.kept === note.passages) summary.setText(`Audio ready · all ${note.passages} passages play without waiting`);
				else if (generation) {
					summary.setText(`Generating ${generation.label}: ${generation.progress.done} of ${generation.progress.total} passages`);
				} else {
					summary.setText(
						note.kept === 0
							? `${note.passages} passages · none generated yet. Generate audio so it plays without pauses.`
							: `${note.kept} of ${note.passages} passages ready. Generate the rest so it plays without pauses.`,
					);
				}
			});
		};

		let timer: number | null = null;
		const soon = (): void => {
			if (timer !== null) window.clearTimeout(timer);
			timer = window.setTimeout(() => {
				timer = null;
				update();
			}, 250);
		};
		update();
		this.offs.push(
			this.plugin.onNoteChange(soon),
			this.plugin.onReadInfoChange(soon),
			this.plugin.getPlayer().on("state", soon),
			() => {
				if (timer !== null) window.clearTimeout(timer);
			},
		);
	}

	// --- Voice -------------------------------------------------------------

	private openVoiceLibrary(): void {
		const modal = new VoiceLibraryModal(this.app, this.plugin);
		const close = modal.onClose.bind(modal);
		modal.onClose = () => {
			close();
			this.redraw();
		};
		modal.open();
	}

	private renderVoice(parent: HTMLElement): void {
		const body = this.section(parent, "Voice", "mic");

		const voiceRow = new Setting(body).setName("Voice");
		voiceRow.addDropdown(async (dropdown) => {
			dropdown.addOption("", "Loading...");
			const voices = await this.plugin.usableVoices();
			dropdown.selectEl.empty();
			if (voices.length === 0) {
				dropdown.addOption("", "No voice downloaded");
				dropdown.setDisabled(true);
				voiceRow.setDesc("Download one from the voice library.");
				return;
			}
			for (const voice of voices) {
				const known = describeKokoroVoiceFile(voice.id.replace(/^kokoro:/, ""));
				dropdown.addOption(
					voice.id,
					known ? `${known.name} · ${languageLabel(known.lang)} · ${known.grade}` : voice.name,
				);
			}
			const stored = this.plugin.settings.voiceId;
			if (voices.some((v) => v.id === stored)) dropdown.setValue(stored);
			else {
				dropdown.selectEl.insertBefore(createEl("option", { value: "", text: "Choose a voice" }), dropdown.selectEl.firstChild);
				dropdown.setValue("");
			}
			dropdown.onChange(async (value) => {
				if (value) await this.plugin.setVoice(value);
			});
		});
		voiceRow.addExtraButton((button) =>
			button
				.setIcon("volume-2")
				.setTooltip("Listen to this voice")
				.onClick(() => {
					const id = this.plugin.settings.voiceId;
					if (!id) return;
					void this.plugin
						.listenToVoice(id)
						.catch((err: unknown) => new Notice(`Could not play a sample: ${errText(err)}`));
				}),
		);
		new Setting(body)
			.setName("More voices")
			.setDesc("Listen to, download and remove voices.")
			.addButton((button) => button.setButtonText("Voice library").onClick(() => this.openVoiceLibrary()));

		const speed = new Setting(body)
			.setName("Speed")
			.setDesc("Applies at once, also to generated audio.")
			.addSlider((slider) => {
				slider
					.setLimits(0.5, 2, 0.05)
					.setDynamicTooltip()
					.setValue(this.plugin.getPlayer().getRate())
					.onChange(async (value) => {
						await this.plugin.setRate(value);
					});
				// Follow the player, so a nudge on the control bar moves this
				// slider too. The player emits only on change, so a setValue
				// that fires onChange cannot bounce back and forth.
				this.offs.push(
					this.plugin.getPlayer().on("rate", (rate) => {
						if (slider.getValue() !== rate) slider.setValue(rate);
					}),
				);
			});
		speed.settingEl.addClass("local-tts-wide-slider");
	}

	// --- What gets read ----------------------------------------------------

	/**
	 * Every exclusion, each row writing exactly one key, with the polarity of
	 * its stored key (ADR 0001). Changes take effect on the next read
	 * (ADR 0008).
	 */
	private renderContent(parent: HTMLElement): void {
		const body = this.section(parent, "What gets read", "list-checks");
		const settings = this.plugin.settings;

		type ContentKey =
			| "skipFrontmatter"
			| "skipCodeBlocks"
			| "skipInlineCode"
			| "speakUrls"
			| "speakImageAlt"
			| "speakEmbeds"
			| "skipTags"
			| "skipTables"
			| "skipHeadings";

		const rows: Array<[ContentKey, string, string]> = [
			["skipHeadings", "Skip headings", "Leave headings out instead of reading them."],
			["skipFrontmatter", "Skip properties", "Leave out the note's YAML properties block."],
			["skipCodeBlocks", "Skip code blocks", "Leave out fenced and indented code blocks."],
			["skipInlineCode", "Skip inline code", "Leave out `inline code` spans."],
			["skipTables", "Skip tables", "Leave out table rows."],
			["skipTags", "Skip tags", "Leave out #tags."],
			// Positive polarity, matching the stored speakUrls.
			["speakUrls", "Read bare links", "Say the site name of a bare URL (example.com). Link labels are always read."],
			["speakImageAlt", "Read image descriptions", "Read an image's alt text. Its file path is never read."],
			["speakEmbeds", "Read embed names", "Say the name an ![[embed]] points at, not the embedded note."],
		];
		for (const [key, name, desc] of rows) {
			new Setting(body)
				.setName(name)
				.setDesc(desc)
				.addToggle((toggle) =>
					toggle.setValue(settings[key]).onChange(async (value) => {
						settings[key] = value;
						await this.plugin.saveSettings();
					}),
				);
		}
		this.renderSkipPatterns(body);
	}

	/**
	 * The user's own skip patterns (docs/adr/0041). Only the list is redrawn on
	 * add and remove, so focus and scroll survive. An invalid pattern is saved
	 * as typed and flagged in its own row; extraction ignores it.
	 */
	private renderSkipPatterns(containerEl: HTMLElement): void {
		const settings = this.plugin.settings;
		const save = () => this.plugin.saveSettings();

		const header = new Setting(containerEl)
			.setName("Skip patterns")
			.setDesc(
				"Regular expressions for text to leave out, matched against the note's markdown, for example \\[\\d+:\\d+\\] for timestamps. A very complex pattern can freeze Obsidian on a long note.",
			);
		const listEl = containerEl.createDiv();

		const renderList = (): void => {
			listEl.empty();
			settings.skipPatterns.forEach((entry, i) => {
				const row = new Setting(listEl).setName(`Pattern ${i + 1}`);
				const errorEl = row.descEl.createDiv({ cls: "mod-warning" });
				const validate = (): void => {
					const compiled = compileSkipPattern(entry.pattern);
					if ("error" in compiled) {
						errorEl.setText(`${compiled.error}. This pattern is ignored.`);
						errorEl.show();
					} else {
						errorEl.hide();
					}
				};
				validate();
				row.addText((text) =>
					text
						.setPlaceholder("\\{\\{.*?\\}\\}")
						.setValue(entry.pattern)
						.onChange(async (value) => {
							// Not trimmed: a leading or trailing space can be part of it.
							entry.pattern = value;
							validate();
							await save();
						}),
				);
				row.addToggle((toggle) =>
					toggle
						.setTooltip("Use this pattern")
						.setValue(entry.enabled)
						.onChange(async (value) => {
							entry.enabled = value;
							await save();
						}),
				);
				row.addExtraButton((button) =>
					button
						.setIcon("trash-2")
						.setTooltip("Remove this pattern")
						.onClick(async () => {
							settings.skipPatterns = settings.skipPatterns.filter((other) => other !== entry);
							renderList();
							await save();
						}),
				);
			});
		};
		renderList();

		header.addButton((button) =>
			button.setButtonText("Add").onClick(async () => {
				settings.skipPatterns = [...settings.skipPatterns, { pattern: "", enabled: true }];
				renderList();
				await save();
			}),
		);
	}

	// --- Highlighting ------------------------------------------------------

	private renderHighlight(parent: HTMLElement): void {
		const body = this.section(parent, "Highlighting", "highlighter");

		// The master switch greys the rows below in place rather than redrawing,
		// so focus and the open groups are left alone.
		let applyMaster: (enabled: boolean) => void = () => undefined;
		new Setting(body)
			.setName("Follow along while reading")
			.setDesc("Mark what is being read in the note, and keep it in view.")
			.addToggle((toggle) => {
				toggle.setValue(this.plugin.settings.highlight.enabled).onChange(async (value) => {
					this.plugin.settings.highlight.enabled = value;
					applyMaster(value);
					await this.plugin.saveSettings();
				});
			});

		const sentenceSetting = new Setting(body)
			.setName("Underline the sentence")
			.addToggle((toggle) => {
				toggle.setValue(this.plugin.settings.highlight.sentence).onChange(async (value) => {
					this.plugin.settings.highlight.sentence = value;
					await this.plugin.saveSettings();
				});
			});

		const wordSetting = new Setting(body)
			.setName("Highlight the word")
			.addToggle((toggle) => {
				toggle.setValue(this.plugin.settings.highlight.word).onChange(async (value) => {
					this.plugin.settings.highlight.word = value;
					await this.plugin.saveSettings();
				});
			});

		// A free-text field alone would accept "not a colour" and quietly
		// highlight nothing. Invalid input is refused with a visible error and
		// the last valid colour stays in effect. Empty means follow the theme.
		const colourSetting = new Setting(body).setName("Color").setDesc("Leave empty to use the theme's highlight color.");
		const errorEl = colourSetting.descEl.createDiv({ cls: "mod-warning" });
		errorEl.hide();
		let picker: ColorComponent | null = null;
		let textInput: HTMLInputElement | null = null;
		// Set while the text field pushes its value into the picker. The picker
		// holds #rrggbb only, so if setValue echoes through onChange it must not
		// overwrite a #rgb or #rrggbbaa the user typed.
		let syncingPicker = false;

		colourSetting.addText((text) => {
			textInput = text.inputEl;
			text
				.setPlaceholder("Theme default")
				.setValue(this.plugin.settings.highlight.color)
				.onChange(async (raw) => {
					const value = raw.trim();
					if (!isAcceptableColourInput(value)) {
						errorEl.setText("Not a hex color (#rgb, #rgba, #rrggbb or #rrggbbaa). The previous color is still in use.");
						errorEl.show();
						return;
					}
					errorEl.hide();
					await this.plugin.setHighlightColour(value);
					const hex = toPickerHex(value);
					if (hex && picker) {
						syncingPicker = true;
						picker.setValue(hex);
						syncingPicker = false;
					}
				});
		});
		colourSetting.addColorPicker((p) => {
			picker = p;
			// The swatch cannot be empty: with no color set it shows the theme's.
			const initial = toPickerHex(this.plugin.settings.highlight.color) ?? themeHighlightHex(body);
			if (initial) p.setValue(initial);
			p.onChange(async (value) => {
				if (syncingPicker) return;
				errorEl.hide();
				await this.plugin.setHighlightColour(value);
				if (textInput) textInput.value = value;
			});
		});
		colourSetting.addExtraButton((button) =>
			button
				.setIcon("rotate-ccw")
				.setTooltip("Use the theme's highlight color")
				.onClick(async () => {
					await this.plugin.setHighlightColour("");
					errorEl.hide();
					if (textInput) textInput.value = "";
					const themed = themeHighlightHex(body);
					if (themed && picker) {
						syncingPicker = true;
						picker.setValue(themed);
						syncingPicker = false;
					}
				}),
		);

		applyMaster = (enabled: boolean): void => {
			sentenceSetting.setDisabled(!enabled);
			wordSetting.setDisabled(!enabled);
			colourSetting.setDisabled(!enabled);
		};
		applyMaster(this.plugin.settings.highlight.enabled);
	}

	// --- Sleep timer -------------------------------------------------------

	private renderSleepTimer(parent: HTMLElement): void {
		const body = this.section(parent, "Sleep timer", "timer");
		const row = new Setting(body)
			.setName("Stop reading after")
			.addDropdown((dropdown) => {
				dropdown
					.addOption("off", "Off")
					.addOption("5m", "5 minutes")
					.addOption("10m", "10 minutes")
					.addOption("15m", "15 minutes")
					.addOption("30m", "30 minutes")
					.addOption("60m", "60 minutes")
					.setValue(this.plugin.settings.timerPreset)
					.onChange(async (value) => {
						await this.plugin.setTimerPreset(value);
					});
			});
		const show = (remaining: number): void => {
			if (remaining <= 0) row.setDesc("");
			else {
				const minutes = Math.floor(remaining / 60000);
				const seconds = Math.floor((remaining % 60000) / 1000);
				row.setDesc(`${minutes}:${seconds.toString().padStart(2, "0")} left`);
			}
		};
		show(this.plugin.getPlayer().getTimer());
		this.offs.push(
			this.plugin.getPlayer().on("timer", show),
			this.plugin.getPlayer().on("state", (state) => {
				if (state === "idle" || state === "finished") show(0);
			}),
		);
	}

	// --- Model and storage -------------------------------------------------

	private renderStorage(parent: HTMLElement): void {
		const body = this.section(parent, "Model and storage", "hard-drive");

		body.createDiv({ cls: "local-tts-subheading", text: "Voice model" });
		body.createEl("p", {
			cls: "local-tts-muted",
			text:
				`${KOKORO_MODEL_METADATA.name} · ${KOKORO_MODEL_METADATA.language} · ${KOKORO_MODEL_METADATA.license}. ` +
				"Larger builds sound the same or better; the right one depends on whether this device has a usable GPU.",
		});
		this.renderBuilds(body);

		body.createDiv({ cls: "local-tts-subheading", text: "Generated audio" });
		new Setting(body)
			.setName("Keep audio of what is read")
			.setDesc(
				"Reading the same text again plays at once. Edited passages are made again; untouched ones are reused. " +
					"Generate audio always keeps what it makes.",
			)
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.audioCache).onChange(async (value) => {
					this.plugin.settings.audioCache = value;
					await this.plugin.saveSettings();
				}),
			);
		new Setting(body)
			.setName("Space for generated audio")
			.setDesc(
				"In MB, about 2.9 MB per minute of speech. When full, the audio used longest ago is removed. " +
					"Stored in the vault's configuration folder, so a vault synced as a whole folder syncs it too.",
			)
			.addText((text) => {
				text.inputEl.type = "number";
				text.inputEl.inputMode = "numeric";
				text.setValue(String(this.plugin.settings.audioCacheMaxMb));
				text.onChange(async (value) => {
					const mb = Number(value);
					if (!Number.isFinite(mb) || mb < 50) return;
					this.plugin.settings.audioCacheMaxMb = Math.round(mb);
					await this.plugin.saveSettings();
				});
			});
		const usage = new Setting(body).setName("Generated audio on this device").setDesc("Checking...");
		const refresh = (): void => {
			void this.plugin.getAudioCacheUsage().then(
				(u) => {
					if (usage.settingEl.isConnected) usage.setDesc(`${u.passages} passages, ${(u.bytes / 1_000_000).toFixed(1)} MB`);
				},
				(err: unknown) => usage.setDesc(`Could not read it: ${errText(err)}`),
			);
		};
		refresh();
		usage.addButton((button) =>
			button
				.setButtonText("Clear")
				// setDestructive() is 1.13+, and this plugin supports 1.8.7.
				.setWarning()
				.onClick(() => {
					new ConfirmModal(
						this.app,
						"Clear generated audio?",
						"All generated audio is deleted. Notes are synthesised again the next time they are read or generated.",
						"Clear",
						() => {
							void this.plugin.clearAudioCache().then(refresh, (err: unknown) => {
								new Notice(`Could not clear it: ${errText(err)}`);
							});
						},
					).open();
				}),
		);

		const total = new Setting(body).setName("Models and voices on this device").setDesc("Checking...");
		void getTotalUsage(
			this.app.vault.adapter,
			this.plugin.kokoroModelPath(),
			// The full list: an install upgrading from the on-demand runtime layout
			// (ADR 0024) can still hold those files, and they are counted.
			[...RUNTIME_FILES],
		).then((u) => {
			if (total.settingEl.isConnected) total.setDesc(`${Math.round(u.totalBytes / 1_000_000)} MB`);
		});
		total.addButton((button) =>
			button.setButtonText("Model page").onClick(() => {
				// Opens the page in the browser; nothing is fetched by the plugin.
				window.open(`https://huggingface.co/${KOKORO_MODEL_METADATA.name}`, "_blank", "noopener");
			}),
		);
	}

	/**
	 * The weights builds as a list: tap a downloaded one to use it, download or
	 * remove any. Automatic sits first and uses the recommended build.
	 */
	private renderBuilds(parent: HTMLElement): void {
		const list = parent.createDiv({ cls: "local-tts-list" });
		const recommended = this.plugin.resolvedWeights();
		const choice = this.plugin.settings.kokoroWeights;
		const loaded = this.plugin.getKokoro().loadedWeights();

		const item = (
			value: Settings["kokoroWeights"],
			title: string,
			detail: string,
		): { el: HTMLElement; actions: HTMLElement; titleEl: HTMLElement; setPresent: (present: boolean) => void } => {
			const el = list.createDiv({ cls: "local-tts-list-item" });
			const selected = choice === value;
			el.toggleClass("is-selected", selected);
			const mark = el.createDiv({ cls: "local-tts-list-mark" });
			if (selected) setIcon(mark, "check");
			const main = el.createDiv({ cls: "local-tts-list-main" });
			const titleEl = main.createDiv({ cls: "local-tts-list-title", text: title });
			main.createDiv({ cls: "local-tts-list-detail", text: detail });
			const actions = el.createDiv({ cls: "local-tts-list-actions" });
			const setPresent = (present: boolean): void => {
				el.toggleClass("is-missing", !present);
				if (!present || selected) return;
				el.addClass("is-clickable");
				el.tabIndex = 0;
				const choose = (): void => {
					void this.plugin.setKokoroWeights(value).then(() => this.draw());
				};
				el.addEventListener("click", choose);
				el.addEventListener("keydown", (event) => {
					if (event.key !== "Enter" && event.key !== " ") return;
					event.preventDefault();
					choose();
				});
			};
			return { el, actions, titleEl, setPresent };
		};

		const auto = item("auto", "Automatic", `Uses the best downloaded build; ${KOKORO_WEIGHTS[recommended].label} is recommended here.`);
		auto.setPresent(true);

		for (const key of WEIGHTS_KEYS) {
			const build = KOKORO_WEIGHTS[key];
			const row = item(key, build.label, `${build.sizeMb} MB · ${BUILD_NOTES[key]}`);
			row.el.setAttribute("title", build.description);
			if (key === recommended) row.titleEl.createSpan({ cls: "local-tts-badge", text: "Recommended" });
			// Not the automatic choice, since it is a large download, but the one
			// to get on a desktop with a working GPU (ADR 0043).
			if (key === "gpu" && !Platform.isMobile) {
				void probeGpu().then((report) => {
					if (report.usable && row.el.isConnected)
						row.titleEl.createSpan({ cls: "local-tts-badge", text: "Best for this GPU" });
				});
			}
			if (loaded && build.dtype === loaded) row.titleEl.createSpan({ cls: "local-tts-badge is-accent", text: "Loaded" });
			void getInstalledSizeMb(this.app.vault.adapter, this.plugin.kokoroModelPath(), key).then((installedMb) => {
				if (!row.el.isConnected) return;
				const present = installedMb !== null;
				row.setPresent(present);
				if (present) {
					const remove = row.actions.createEl("button", {
						cls: "local-tts-icon-button",
						attr: { type: "button", "aria-label": `Remove ${build.label}` },
					});
					setIcon(remove, "trash-2");
					remove.addEventListener("click", (event) => {
						event.stopPropagation();
						this.plugin.downloads.confirmRemoveBuild(key);
					});
				} else {
					this.plugin.downloads.button(row.actions, `build:${key}`, "Download");
				}
			});
		}
	}

	// --- Performance -------------------------------------------------------

	private renderPerformance(parent: HTMLElement): void {
		const body = this.section(parent, "Performance", "gauge");
		const kokoro = this.plugin.getKokoro();
		const key = this.plugin.resolvedWeights();
		// Automatic prefers whichever installed build runs best, so it keeps the
		// GPU open; an explicit build opens it only if the GPU can load that build.
		const gpuCapable = this.plugin.settings.kokoroWeights === "auto" || GPU_CAPABLE_WEIGHTS.includes(key);

		const runtime = kokoro.runtimeInfo();
		const backend = new Setting(body)
			.setName("Run on")
			.setDesc(`${runtime ? `Now running on ${runtime}. ` : ""}Changing this reloads the model.`);
		if (gpuCapable) {
			backend.addDropdown((dropdown) => {
				dropdown
					.addOption("auto", "Automatic")
					.addOption("webgpu", "GPU (WebGPU)")
					.addOption("wasm", "CPU (WASM)")
					.setValue(this.plugin.settings.kokoroDevice)
					.onChange(async (value) => {
						await this.plugin.setKokoroRuntime(value as Settings["kokoroDevice"], this.plugin.settings.kokoroThreads);
						this.draw();
					});
			});
			// A GPU that is present but unreachable is the most confusing state,
			// because nothing about it is visible from the app.
			const gpuLine = backend.descEl.createDiv({ cls: "local-tts-muted", text: "Checking the GPU..." });
			void probeGpu().then((report) => {
				gpuLine.setText(report.usable ? `GPU available: ${report.detail}.` : `No usable GPU. ${report.detail}`);
			});
		} else {
			backend.descEl.createDiv({ text: `${KOKORO_WEIGHTS[key].label} runs on the CPU only.` });
		}

		// Phones have no SharedArrayBuffer in Obsidian, so the runtime runs one
		// thread whatever this says; offering the slider there would be a lie.
		if (Platform.isMobile) {
			new Setting(body).setName("CPU threads").setDesc("Phones and tablets run the model on one thread; this cannot be changed.");
		} else if (!gpuCapable || this.plugin.settings.kokoroDevice !== "webgpu") {
			const threads = new Setting(body)
				.setName("CPU threads")
				.setDesc("Upper limit. More threads is the main way to make the CPU keep up with playback.")
				.addSlider((slider) =>
					slider
						.setLimits(1, Math.max(2, navigator.hardwareConcurrency || 4), 1)
						.setDynamicTooltip()
						.setValue(this.plugin.settings.kokoroThreads)
						.onChange(async (value) => {
							await this.plugin.setKokoroRuntime(this.plugin.settings.kokoroDevice, value);
						}),
				);
			threads.settingEl.addClass("local-tts-wide-slider");
		}

		const lookAhead = new Setting(body)
			.setName("Prepare ahead")
			.setDesc("Passages made ahead of the one playing. Higher is smoother but works the device harder.")
			.addSlider((slider) =>
				slider
					.setLimits(0, 8, 1)
					.setDynamicTooltip()
					.setValue(this.plugin.settings.bufferAhead)
					// Through the plugin, so a running read widens or narrows its
					// window now instead of on the next load.
					.onChange(async (value) => {
						await this.plugin.setBufferAhead(value);
					}),
			);
		lookAhead.settingEl.addClass("local-tts-wide-slider");

		const memory = new Setting(body).setName("Model in memory");
		const unload = (button: HTMLButtonElement): void => {
			button.disabled = true;
			void this.plugin.unloadKokoro().then(() => this.draw());
		};
		memory.addButton((button) => {
			button.setButtonText("Unload").onClick(() => unload(button.buttonEl));
			const paint = (): void => {
				const loaded = kokoro.runtimeInfo() !== null || kokoro.isPrepared();
				memory.setDesc(loaded ? "Loaded. Unloading frees its memory; it loads again on the next read." : "Not loaded.");
				button.setDisabled(!loaded);
			};
			paint();
			this.offs.push(this.plugin.getPlayer().on("state", paint), this.plugin.onReadInfoChange(paint));
		});
	}
}

/** One line per build for the narrow panel; the full description is the item's tooltip. */
const BUILD_NOTES: Record<WeightsKey, string> = {
	gpu: "best on a GPU: fast, no silent passages",
	fp16: "smaller GPU build; some passages made twice",
	fast: "about real time on a CPU; some passages made twice",
	small: "smallest; best CPU build on Apple Silicon and phones",
	q4: "CPU, larger than Fast with no known advantage",
	uint8: "CPU, 8-bit integer weights",
};

function errText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/**
 * The colour picker only takes #rrggbb. Expand #rgb, drop any alpha, and
 * return null for "" (theme default), leaving the picker as it is.
 */
function toPickerHex(stored: string): string | null {
	const hex = stored.replace(/^#/, "").toLowerCase();
	if (/^[0-9a-f]{3,4}$/.test(hex)) {
		return `#${[...hex.slice(0, 3)].map((c) => c + c).join("")}`;
	}
	if (/^[0-9a-f]{6}(?:[0-9a-f]{2})?$/.test(hex)) return `#${hex.slice(0, 6)}`;
	return null;
}

/** The theme's highlight color as #rrggbb, for showing in the color swatch. */
function themeHighlightHex(near: HTMLElement): string | null {
	const probe = near.createDiv();
	probe.setCssStyles({ backgroundColor: "var(--text-highlight-bg)", display: "none" });
	const rgb = window.getComputedStyle(probe).backgroundColor;
	probe.remove();
	const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(rgb);
	if (!m) return null;
	return "#" + [m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, "0")).join("");
}
