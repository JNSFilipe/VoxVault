import {
	MarkdownView,
	Notice,
	Platform,
	Plugin,
	TFile,
	TFolder,
	addIcon,
	type TAbstractFile,
	type WorkspaceLeaf,
	getLanguage,
	moment,
} from "obsidian";
import { EditorView } from "@codemirror/view";
import type { ChangeSet } from "@codemirror/state";

import { Player, planUnits, unlockMediaElement } from "./audio/player";
import type { SpeechChunk, VoiceInfo } from "./audio/types";
import { nextParagraphStart, previousParagraphStart } from "./audio/paragraphs";
import { AudioCache, CachedEngine, vaultAudioStore, type AudioCacheUsage } from "./audio/audioCache";
import { pregenerate, type PassageKeeper, type PregenerateProgress } from "./audio/pregenerate";
import { extractChunks, type ExtractOptions } from "./text/extract";
import { platformSegmenters } from "./text/segment";
import { resolveStoredVoice } from "./audio/voiceChoice";
import { applySelectionReadGate, cursorStartOffset, chunksTouchingSelection, clipChunksToSelection, type SelectionReadPort } from "./audio/clip";
import {
	KokoroEngine,
	KOKORO_NO_SIMD,
	GPU_CAPABLE_WEIGHTS,
	voiceFilePath,
	type KokoroOptions,
	type WeightsPreference,
} from "./engines/onnx/kokoro";
import { DEFAULT_SETTINGS, resolveAudioCachePath, resolveKokoroModelPath, type Settings } from "./settings";
import { loadPluginData, serialisePluginData, type PluginData } from "./settings/data";
import { PositionThrottle } from "./settings/positionThrottle";
import { EditTracker } from "./ui/editTracker";
import { SaveQueue } from "./settings/saveQueue";
import { applyVaultDelete, applyVaultRename, type VaultEventPort } from "./settings/vaultEvents";
import {
	applyHighlightLayers,
	applySentenceHighlight,
	applyWordHighlight,
	clearHighlights,
	clearSentenceHighlight,
	clearWordHighlight,
	highlightPlan,
	isScrollSuppressed,
	registerHighlighting,
	trackEdits,
	registerScrollSuppression,
	resetScrollSuppression,
	scrollTargetForChunk,
	shouldHighlightLeaf,
	type HighlightLayers,
} from "./ui/highlight";
import {
	WORD_HIGHLIGHT_VAR,
	SENTENCE_HIGHLIGHT_VAR,
	applyWordHighlightColour,
	applySentenceHighlightColour,
} from "./ui/highlightColour";
import {
	createModelStore,
	listInstalledVoices,
	voiceForModelDownload,
	type ModelDownloadVoice,
	type VaultModelStore,
} from "./ui/modelStore";
import { withLoadingNotice } from "./ui/loadingNotice";
import { reportError, trace } from "./diagnostics";
import { LocalTtsSettingTab, SettingsView, SETTINGS_VIEW_TYPE } from "./ui/settingsView";
import { ControlBar } from "./ui/controlBar";
import { ReadingHighlighter, type ReadingContext } from "./ui/readingHighlight";
import { DownloadManager } from "./ui/downloads";

/**
 * Longest passage, in characters, synthesised as one utterance. The player and
 * "Generate audio" must use the same value, or generated passages would not
 * be the ones a read asks for.
 */
const GROUP_CHARS = 450;

export default class LocalTtsReaderPlugin extends Plugin {
	override settings: Settings = { ...DEFAULT_SETTINGS };
	/**
	 * The loaded data.json container. Held so saveSettings() writes back the
	 * version, positions and any keys this build does not know about, instead
	 * of replacing the whole file with the settings object.
	 */
	private pluginData!: PluginData;

	private kokoro!: KokoroEngine;
	/** Model and voice downloads, owned here so they outlive the panel that started them. */
	downloads!: DownloadManager;
	/** Kokoro behind the kept-audio cache; everything speaks through this. */
	private engine!: CachedEngine;
	private audioCache!: AudioCache;
	/** The "Generate audio" run in progress, if any. */
	private generation: { label: string; progress: PregenerateProgress; controller: AbortController } | null = null;
	private player!: Player;
	private modelStore!: VaultModelStore;
	private activeEditor: EditorView | null = null;
	/** The note view `activeEditor` belongs to, for highlighting it in Reading view (ADR 0044). */
	private highlightView: MarkdownView | null = null;
	private readonly reading = new ReadingHighlighter((path) => this.onReadingSectionRendered(path));
	/** The mode `highlightView` was last drawn in, so a mode toggle mid-read can move the marks. */
	private highlightMode: "source" | "preview" | null = null;
	/**
	 * The current read's cancellation scope (NRL-48).
	 *
	 * Not the Player's: `Player` creates its own controller inside `play()`, so
	 * for the whole time a read is resolving voices and loading an engine model
	 * there is nothing on the Player to abort, and `Player.stop()` during that
	 * window is a no-op. This controller covers exactly that earlier phase, is
	 * aborted by `stopReading()` (and by unload), and is superseded whenever a
	 * new read starts.
	 */
	private readScope: AbortController | null = null;
	private controlBar!: ControlBar;
	/** Copies of the control bar drawn inside the settings pane. */
	private readonly inlineBars = new Set<ControlBar>();
	/**
	 * Edits made to the note being read, since the read started. Every offset
	 * the player hands back is stamped with the revision it was read at, and is
	 * mapped through the edits since before anything is drawn or saved.
	 */
	private tracker: EditTracker | null = null;
	/** The editor the read started in; edits to it are tracked whichever note is in front. */
	private trackedEditor: EditorView | null = null;
	/** Whether edits during a read re-extract the note (not for a selection read). */
	private resyncEnabled = false;
	private resyncTimer: number | null = null;
	private previewCache: { key: string; source: string; chunks: SpeechChunk[] } | null = null;

	/** Edits made while nothing was playing, waiting for typing to pause. */
	private idleEdits: { filePath: string; changes: ChangeSet } | null = null;
	private idleEditTimer: number | null = null;

	/**
	 * Apply the pending idle edits to the note's saved start, so it stays on the
	 * same text, then redraw the section line (the total may have changed).
	 */
	private flushIdleEdits(): void {
		if (this.idleEditTimer !== null) window.clearTimeout(this.idleEditTimer);
		this.idleEditTimer = null;
		const pending = this.idleEdits;
		this.idleEdits = null;
		if (!pending) return;
		// A read began after these edits were typed: it has its own tracking and
		// has already written its own position, which these edits do not apply to.
		const state = this.player.getState();
		if (state === "preparing" || state === "playing" || state === "paused") return;
		const position = this.pluginData.positions?.[pending.filePath];
		if (position) {
			// Bias to the left: typing at the very start of the start section
			// stays inside it instead of skipping past what was just typed.
			position.sourceOffset = pending.changes.mapPos(position.sourceOffset, -1);
			position.updatedAt = Date.now();
			this.scheduleIdleSave();
		}
		this.refreshSectionPreviews();
	}

	/**
	 * Write the shifted position to disk, but not on every typing pause: the
	 * file is synced with the vault, and the value is only needed next time a
	 * read starts.
	 */
	private scheduleIdleSave(): void {
		if (this.idleSaveTimer !== null) window.clearTimeout(this.idleSaveTimer);
		this.idleSaveTimer = window.setTimeout(() => {
			this.idleSaveTimer = null;
			void this.saveSettings();
		}, 10_000);
	}
	private idleSaveTimer: number | null = null;

	/**
	 * Throttled reading-position writes. Its own module because main.ts cannot be
	 * tested at all (obsidian has no runtime) and the window needs a clock the
	 * test owns; see src/settings/positionThrottle.ts.
	 */
	private positionThrottle!: PositionThrottle;
	/**
	 * The single funnel for every durable write. One write in flight, one pending
	 * payload, newest wins; see src/settings/saveQueue.ts for why ordering the
	 * writes is the whole point.
	 */
	private saveQueue!: SaveQueue;
	/**
	 * Everything the vault rename/delete orchestration needs from obsidian. The
	 * orchestration itself lives in src/settings/vaultEvents.ts so it is reachable
	 * from the suite; this object is the only part that cannot be.
	 */
	private vaultEvents!: VaultEventPort;
	override async onload(): Promise<void> {
		trace(this.app, this.manifest.dir!, "plugin loaded");

		this.pluginData = loadPluginData(await this.loadData());
		this.settings = this.pluginData.settings;
		// Immediately after the container and before anything else in onload, not
		// beside the PositionThrottle below: saveSettings() now routes through this
		// and nothing in onload may save before it exists. Nothing between here and
		// there saves today, so this is a guard against a later insertion rather
		// than a fix for a present ordering bug.
		this.saveQueue = new SaveQueue({
			write: (payload) => this.saveData(payload),
			// The same expression saveSettings() computes below, so a retry
			// (NRL-91) reads live settings at the moment it fires and can never
			// resurrect the stale payload that was rejected.
			getCurrentPayload: () => serialisePluginData(this.pluginData, this.settings),
			onAttemptFailed: (err, attempt) => {
				trace(this.app, this.manifest.dir!, `save attempt ${attempt} failed`, err);
			},
			onError: (err) => {
				reportError(this.app, this.manifest.dir!, "save failed", err);
			},
		});
		this.applyHighlightColour();

		this.modelStore = createModelStore(
			this.app,
			this.manifest.dir!,
			this.kokoroModelPath(),
		);

		this.kokoro = new KokoroEngine(this.modelStore, this.kokoroOptions());
		this.downloads = new DownloadManager(this.app, this);
		// Which backend the engine settled on, and why the faster ones were
		// rejected, is the single most useful thing in a performance report.
		this.kokoro.onInfo((message) => trace(this.app, this.manifest.dir!, "kokoro", message));
		this.audioCache = new AudioCache(
			vaultAudioStore(this.app.vault.adapter, () => resolveAudioCachePath(this.app.vault.configDir)),
			() => this.settings.audioCacheMaxMb * 1_000_000,
		);
		this.engine = new CachedEngine(this.kokoro, this.audioCache, {
			identity: () => this.audioIdentity(),
			keepReads: () => this.settings.audioCache,
			onWriteError: (err) => trace(this.app, this.manifest.dir!, "keeping audio failed", err),
		});

		this.player = new Player({ bufferAhead: this.settings.bufferAhead, groupChars: GROUP_CHARS });
		// The player is the one authority on rate (srs.md R-M16). Seed it from
		// settings before anything observes it, so the control bar and the
		// settings slider start from the same value.
		this.player.setRate(this.settings.rate);

		this.positionThrottle = new PositionThrottle({
			save: (chunkIndex) => {
				void this.savePosition(chunkIndex).catch((err: unknown) => {
					reportError(this.app, this.manifest.dir!, "save reading position failed", err);
				});
			},
			currentFilePath: () => this.player.getFilePath(),
			timers: {
				setTimeout: (fn, ms) => window.setTimeout(fn, ms),
				clearTimeout: (handle) => window.clearTimeout(handle as number),
			},
		});

		// After the player, because the port reads the queue's file path off it.
		this.vaultEvents = {
			currentFilePath: () => this.player.getFilePath(),
			stop: () => this.stopReading(),
			positions: () => this.pluginData.positions,
			setPositions: (next) => {
				// The FIELD, never the container: a rebuilt root would take every
				// key this build does not know about with it (non-negotiable 10).
				this.pluginData.positions = next;
			},
			save: () => {
				void this.saveSettings().catch(() => {
					// Deliberately swallowed, and it is not a lost error. The
					// SaveQueue's onError above reports every write that could not
					// be saved (even after retrying, NRL-91) exactly once, so
					// reporting here as well would show the user two notices for
					// one failure; and the trace line the orchestration emits
					// immediately before this names which event it was.
				});
			},
			trace: (step, detail) => trace(this.app, this.manifest.dir!, step, detail),
		};

		// After the loadPluginData() call above and not before: a vault event
		// arriving first would hit a `!`-initialised field. Registered through
		// registerEvent, so both are torn down with the plugin.
		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => this.handleVaultRename(file, oldPath)),
		);
		this.registerEvent(this.app.vault.on("delete", (file) => this.handleVaultDelete(file)));
		// NRL-89: nothing previously watched a leaf change, so switching notes
		// mid-read left the chunk/word handlers' existing `!this.activeEditor`
		// guards pointed at whichever editor `retargetHighlightEditor` last
		// touched - the note the read STARTED on, not the one now in front.
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", (leaf) => this.handleActiveLeafChange(leaf)),
		);
		// Reading view: which lines each rendered section covers, and a mode
		// toggle moving the marks between the editor and the rendered note.
		this.registerMarkdownPostProcessor(this.reading.postProcessor);
		this.registerEvent(this.app.workspace.on("layout-change", () => this.handleModeChange()));

		// Sentence-level highlighting. Ranges come from the chunk's source
		// offsets, never from searching the editor (non-negotiable 8).
		this.player.on("chunk", (chunk) => this.renderChunkHighlight(chunk));

		// Word-level highlighting, drawn over the sentence rather than replacing
		// it. This handler must never clear the sentence layer.
		this.player.on("word", (payload) => {
			// The view can be closed mid-playback; a missing editor just means
			// there is nothing left to highlight.
			if (!this.activeEditor) return;
			const view = this.readingView();
			const context = view ? this.readingContext() : null;
			if (view && context && payload && this.highlightLayers().word) {
				this.reading.drawWord(view, context, { sourceStart: payload.timing.sourceStart, rev: payload.rev });
			} else {
				this.reading.clearWord();
			}
			if (!payload || !this.highlightLayers().word) {
				clearWordHighlight(this.activeEditor);
				return;
			}
			const range = this.mapRange(payload.rev, payload.timing.sourceStart, payload.timing.sourceEnd);
			if (range) applyWordHighlight(this.activeEditor, range);
			else clearWordHighlight(this.activeEditor);
		});

		this.player.on("progress", (progress) => {
			console.debug(`[Local TTS Reader] progress: chunk ${progress.chunkIndex + 1}/${progress.total}`);
			// Track reading position for resume.
			//
			// The path comes from the player, not from the active view. The
			// active view is whatever note happens to be in front, which is the
			// wrong file the moment the user switches notes mid-read - the queue
			// behind is still the note the reading started on. The gate is a
			// non-empty path rather than an active editor, so a read whose note
			// is no longer in front still records where it got to; otherwise
			// closing the view would silently discard the last position.
			//
			// The throttle writes the first event of a window immediately and
			// keeps the newest of the rest for a trailing flush, so a saveData per
			// progress event is avoided without losing the last one before a stop.
			const filePath = this.player.getFilePath();
			if (filePath) this.positionThrottle.note(filePath, progress.chunkIndex);
		});

		this.player.on("generating", (generating) => {
			this.generating = generating;
			for (const listener of this.readInfoListeners) listener();
		});

		this.player.on("state", (state) => {
			console.debug(`[Local TTS Reader] player state: ${state} (chunk ${this.player.getIndex() + 1})`);
			if (state === "finished" || state === "idle") {
				this.clearBothHighlights();
				if (this.readInfo) this.setReadInfo(null);
			}
			// Every state change that ends the user's attention closes the window,
			// which is what makes the final second survive. One place rather than
			// patching stopReading() and the two toggle() call sites: setState is
			// the only route into all of them, and it early-returns on an unchanged
			// state, so a stop from idle cannot re-save a stale queue.
			//
			// "finished" is in the set for a reason that is easy to miss: on
			// natural completion getIndex() is chunks.length, so there is no chunk
			// to read. The flush writes its captured index instead, and that is the
			// last chunk - without this it would be lost whenever its progress
			// event landed inside an open window.
			if (state === "paused" || state === "idle" || state === "finished") {
				this.positionThrottle.flush();
			}
		});

		this.player.on("error", (err) => {
			this.clearBothHighlights();
			reportError(this.app, this.manifest.dir!, "playback failed", err);
		});

		this.player.on("timerExpired", () => {
			new Notice("Sleep timer expired.");
			this.clearBothHighlights();
		});

		// For the playback controls: a play triangle beside an I-beam text cursor.
		addIcon(
			"local-tts-play-ibeam",
			'<g fill="none" stroke="currentColor" stroke-width="8" stroke-linecap="round" stroke-linejoin="round">' +
				'<polygon points="10 18 56 50 10 82"/>' +
				'<path d="M72 18h20M72 82h20M82 18v64"/></g>',
		);
		// Paragraph skips: two arrows with a bar at the end they point to.
		const arrows = (shapes: string): string =>
			'<g fill="none" stroke="currentColor" stroke-width="7" stroke-linecap="round" stroke-linejoin="round">' + shapes + "</g>";
		addIcon("local-tts-para-next", arrows('<polygon points="8 24 40 50 8 76"/><polygon points="42 24 74 50 42 76"/><path d="M88 24v52"/>'));
		addIcon("local-tts-para-prev", arrows('<polygon points="92 24 60 50 92 76"/><polygon points="58 24 26 50 58 76"/><path d="M12 24v52"/>'));
		this.controlBar = new ControlBar(this);

		this.addCommand({
			id: "read-note",
			name: "Read note aloud",
			callback: () => {
				void this.readActiveNote().catch((err: unknown) => {
					reportError(this.app, this.manifest.dir!, "readActiveNote failed", err);
				});
			},
		});

		// Typing with nothing playing: once it pauses, move the saved start along
		// with the edits and redraw "Sentence N of M" for the new text.
		this.registerEditorExtension(
			EditorView.updateListener.of((update) => {
				if (!update.docChanged) return;
				const state = this.player.getState();
				if (state === "preparing" || state === "playing" || state === "paused") return;
				// The editor and file only: this runs on every keystroke, and the
				// note's text is not needed (the changes carry the positions).
				const current = this.activeNote();
				if (!current || current.editor !== update.view) return;
				if (this.idleEdits && this.idleEdits.filePath !== current.filePath) this.flushIdleEdits();
				this.idleEdits = {
					filePath: current.filePath,
					changes: this.idleEdits ? this.idleEdits.changes.compose(update.changes) : update.changes,
				};
				if (this.idleEditTimer !== null) window.clearTimeout(this.idleEditTimer);
				this.idleEditTimer = window.setTimeout(() => this.flushIdleEdits(), 600);
			}),
		);
		this.register(() => {
			if (this.idleEditTimer !== null) window.clearTimeout(this.idleEditTimer);
			if (this.idleSaveTimer !== null) {
				window.clearTimeout(this.idleSaveTimer);
				void this.saveSettings();
			}
		});

		// Ribbon: read the whole note, and play from the cursor or the selection
		// (the same two actions as the editor context menu).
		// Both buttons carry the waveform, with a small badge for what they do.
		const wave =
			'<g transform="translate(-4 -8) scale(4.17)" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
			'<path d="M2 10v3M6 6v11M10 3v18M14 8v7M18 5v13M22 10v3"/></g>';
		const badge = (shape: string): string =>
			'<circle cx="69" cy="69" r="31" style="fill:var(--background-secondary)"/>' +
			'<g transform="translate(41.4 41.4) scale(2.3)" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">' +
			shape +
			"</g>";
		addIcon("local-tts-play-note", wave + badge('<polygon points="6 3 20 12 6 21 6 3" fill="currentColor"/>'));
		addIcon(
			"local-tts-play-cursor",
			wave + badge('<path d="M17 22h-1a4 4 0 0 1-4-4V6a4 4 0 0 1 4-4h1M7 22h1a4 4 0 0 0 4-4v-1M7 2h1a4 4 0 0 1 4 4v1"/>'),
		);
		this.addRibbonIcon("local-tts-play-note", "Read note aloud (Text-to-speech)", () => {
			void this.readActiveNote().catch((err: unknown) => {
				reportError(this.app, this.manifest.dir!, "readActiveNote failed", err);
			});
		});
		this.addRibbonIcon("local-tts-play-cursor", "Play from cursor or selection (Text-to-speech)", () => {
			this.playFromCursorOrSelection();
		});

		this.addCommand({
			id: "read-selection",
			name: "Read selection",
			checkCallback: (checking: boolean) => {
				const editor = this.currentEditor()?.editor;
				if (!editor) return false;
				const hasSelection = !editor.state.selection.main.empty;
				if (!checking && hasSelection) {
					const sel = editor.state.selection.main;
					void this.readSelection(sel.from, sel.to);
				}
				return hasSelection;
			},
		});

		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu, editor) => {
				// With text selected: read from the sentence the selection starts in
				// to the end of the sentence it ends in.
				if (editor.somethingSelected()) {
					menu.addItem((item) =>
						item
							.setTitle("Play selection (Text-to-speech)")
							.setIcon("play")
							.onClick(() => {
								const from = editor.posToOffset(editor.getCursor("from"));
								const to = editor.posToOffset(editor.getCursor("to"));
								void this.readSelection(from, to, true);
							}),
					);
					return;
				}
				menu.addItem((item) =>
					item
						.setTitle("Play from cursor (Text-to-speech)")
						.setIcon("play")
						.onClick(() => {
							void this.readFromCursor(editor.posToOffset(editor.getCursor()));
						}),
				);
			}),
		);

		this.addCommand({
			id: "read-from-cursor",
			name: "Read from cursor",
			checkCallback: (checking: boolean) => {
				const editor = this.currentEditor()?.editor;
				if (!editor) return false;
				if (!checking) {
					const cursorPos = editor.state.selection.main.from;
					void this.readFromCursor(cursorPos);
				}
				return true;
			},
		});

		this.addCommand({
			id: "toggle-playback",
			name: "Pause or resume reading",
			callback: () => this.player.toggle(),
		});

		this.addCommand({
			id: "stop-reading",
			name: "Stop reading",
			callback: () => this.stopReading(),
		});

		this.addCommand({
			id: "replay-sentence",
			name: "Repeat current sentence",
			callback: () => void this.player.replayCurrent(),
		});

		this.addCommand({
			id: "next-sentence",
			name: "Next sentence",
			checkCallback: (checking: boolean) => {
				const isPlaying = this.player.getState() !== "idle" && this.player.getState() !== "finished";
				if (!checking && isPlaying) void this.player.next();
				return isPlaying;
			},
		});

		this.addCommand({
			id: "previous-sentence",
			name: "Previous sentence",
			checkCallback: (checking: boolean) => {
				const isPlaying = this.player.getState() !== "idle" && this.player.getState() !== "finished";
				if (!checking && isPlaying) void this.player.previous();
				return isPlaying;
			},
		});

		this.addCommand({
			id: "generate-note-audio",
			name: "Generate audio for the current note",
			checkCallback: (checking: boolean) => {
				if (checking) return this.openNoteFile() !== null;
				return this.generateOpenNote();
			},
		});

		this.addCommand({
			id: "stop-generating-audio",
			name: "Stop generating audio",
			checkCallback: (checking: boolean) => {
				if (!this.generation) return false;
				if (!checking) this.stopGenerating();
				return true;
			},
		});

		// Right-click a note, or a folder of notes, to generate its audio
		// without opening it.
		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file) => {
				const notes = this.notesIn(file);
				if (notes.length === 0) return;
				menu.addItem((item) =>
					item
						.setTitle(file instanceof TFolder ? "Generate audio for notes in folder (Text-to-speech)" : "Generate audio (Text-to-speech)")
						.setIcon("volume-2")
						.onClick(() => void this.generateAudio(notes, file.name)),
				);
			}),
		);

		this.registerView(SETTINGS_VIEW_TYPE, (leaf) => new SettingsView(leaf, this));
		this.addSettingTab(new LocalTtsSettingTab(this.app, this));
		this.addCommand({
			id: "open-settings-view",
			name: "Open Local TTS panel",
			callback: () => {
				void this.openSettingsView();
			},
		});

		// Loading Kokoro takes seconds, and doing it on the first click is what
		// makes the plugin feel broken rather than slow. Start it now, in the
		// background, so the model is usually hot by the time anyone asks.
		// Failures here are not worth a Notice: nothing was requested yet, and
		// the same failure will surface properly on the first real attempt.
		this.app.workspace.onLayoutReady(() => {
			void this.warmUpEngine();
		});
	}

	/**
	 * Show the settings pane in the left sidebar, creating it on first use.
	 *
	 * An existing pane is revealed rather than duplicated, wherever the user
	 * has dragged it.
	 */
	async openSettingsView(): Promise<void> {
		const { workspace } = this.app;
		let leaf = workspace.getLeavesOfType(SETTINGS_VIEW_TYPE)[0] ?? null;
		if (!leaf) {
			leaf = workspace.getLeftLeaf(false);
			if (!leaf) return;
			await leaf.setViewState({ type: SETTINGS_VIEW_TYPE, active: true });
		}
		await workspace.revealLeaf(leaf);
	}

	/** Load the model ahead of the first request. */
	private async warmUpEngine(): Promise<void> {
		const engine = this.engine;
		try {
			if (!(await engine.isAvailable()).available) return;
			const started = Date.now();
			await engine.prepare();
			trace(this.app, this.manifest.dir!, "engine prewarmed", `${engine.id} in ${Date.now() - started}ms`);
		} catch (err) {
			trace(this.app, this.manifest.dir!, "prewarm failed", err);
		}
	}

	override onunload(): void {
		// This path calls player.dispose() rather than stopReading(), so it has
		// to abort the read scope itself or an in-flight engine load would go on
		// to start speaking through a disposed plugin.
		this.readScope?.abort();
		this.readScope = null;
		this.generation?.controller.abort();
		this.generation = null;
		this.downloads?.cancelAll();
		this.cancelResync();
		// Before the player, and unconditionally: a trailing flush that fired
		// after dispose would call savePosition on an unloaded plugin. Nothing
		// cleared the window handle before this - it leaked on every path.
		this.positionThrottle?.dispose();
		// After the position flush above has had its one synchronous chance to
		// enqueue a final write (which may itself arm a retry if that write
		// later fails): clears only the armed-retry-timer resource NRL-91
		// introduces, a leak this ticket would otherwise add on top of the
		// pre-existing gap. Deliberately does NOT await or drain the in-flight
		// write itself - onunload() is synchronous and Obsidian gives it no
		// hook to wait for one; see docs/adr/0026 for the bound this leaves.
		this.saveQueue?.dispose();
		for (const bar of this.inlineBars) bar.destroy();
		this.inlineBars.clear();
		this.controlBar?.destroy();
		this.player?.dispose();
		// Both, or the sentence property outlives the plugin on document.body.
		// highlightColour.ts's own comment promises "leaves nothing behind on
		// unload", and ADR 0005 says the same.
		document.body.style.removeProperty(WORD_HIGHLIGHT_VAR);
		document.body.style.removeProperty(SENTENCE_HIGHLIGHT_VAR);
		void this.engine?.dispose();
	}

	// --- Reading ------------------------------------------------------------

	/**
	 * The active note, as text plus the CodeMirror view to decorate.
	 *
	 * Obsidian's public `Editor` is a wrapper that has `getValue` and
	 * `transaction`, not `dispatch`, so it cannot be used as a CodeMirror
	 * `EditorView` even though it looks like one. `EditorView.findFromDOM`
	 * walks up from the view's container to the real view, which is the
	 * supported way to get at it. The `cm` property is the fallback for older
	 * builds where the container lookup comes up empty.
	 */
	/** The note in front and its editor, without reading its text. */
	private activeNote(): { editor: EditorView; filePath: string } | null {
		const recent = this.app.workspace.getMostRecentLeaf()?.view;
		const view =
			this.app.workspace.getActiveViewOfType(MarkdownView) ??
			(recent instanceof MarkdownView ? recent : null);
		if (!view) return null;
		const editor =
			EditorView.findFromDOM(view.containerEl) ??
			((view.editor as unknown as { cm?: EditorView }).cm ?? null);
		if (!editor) return null;
		return { editor, filePath: view.file?.path ?? "" };
	}

	private currentEditor(): { editor: EditorView; view: MarkdownView; source: string; filePath: string } | null {
		// The settings pane (or any other non-note view) can be the active leaf
		// while a note is still the one in front; fall back to the most recent
		// note so the pane's own buttons act on it.
		const recent = this.app.workspace.getMostRecentLeaf()?.view;
		const view =
			this.app.workspace.getActiveViewOfType(MarkdownView) ??
			(recent instanceof MarkdownView ? recent : null);
		if (!view) return null;

		const editor =
			EditorView.findFromDOM(view.containerEl) ??
			((view.editor as unknown as { cm?: EditorView }).cm ?? null);
		if (!editor) return null;

		const filePath = view.file?.path ?? "";
		return { editor, view, source: view.editor.getValue(), filePath };
	}

	/** What the read in progress is made of, for the settings pane's Status bubble. */
	private readInfo: { passages: number; engine: string; runtime: string | null } | null = null;
	private readonly readInfoListeners = new Set<() => void>();

	getReadInfo(): { passages: number; engine: string; runtime: string | null } | null {
		return this.readInfo;
	}

	/** Whether playback is waiting on audio that is not ready. */
	private generating = false;

	/**
	 * The first line of the status: what the reader is doing, e.g. "Reading 12
	 * passages". Null when no read is running.
	 */
	readStatusLine(): string | null {
		const state = this.player.getState();
		const info = this.getReadInfo();
		const generation = this.generation;
		const making = generation
			? `Generating audio for ${generation.label}: ${generation.progress.done} of ${generation.progress.total} passages`
			: null;
		if (!info || (state !== "preparing" && state !== "playing" && state !== "paused")) return making;
		// `passages` counts the queue, which holds sentences.
		const what = `${info.passages} sentences`;
		let line = state === "paused" ? `Paused - ${what}` : state === "preparing" ? `Preparing ${what}` : `Reading ${what}`;
		// Nothing audible yet, or synthesis has fallen behind playback.
		if (this.getGenerating()) line += " - Generating...";
		return line;
	}

	getGenerating(): boolean {
		return this.generating;
	}

	/** Be told when the read in progress starts or ends. Returns the function that stops listening. */
	onReadInfoChange(listener: () => void): () => void {
		this.readInfoListeners.add(listener);
		return () => this.readInfoListeners.delete(listener);
	}

	/** Tell the status line what is being read. */
	private announceRead(passages: number): void {
		this.setReadInfo({ passages, engine: this.engine.label, runtime: this.engine.runtimeInfo() });
	}

	private setReadInfo(info: { passages: number; engine: string; runtime: string | null } | null): void {
		this.readInfo = info;
		for (const listener of this.readInfoListeners) listener();
	}

	/**
	 * Start following edits to the note being read. A fresh tracker per read, so
	 * revision numbers mean "edits since this read began".
	 */
	private beginEditTracking(editor: EditorView, resync: boolean): void {
		this.tracker = new EditTracker();
		this.trackedEditor = editor;
		this.resyncEnabled = resync;
		this.cancelResync();
		trackEdits(editor, (changes) => {
			if (editor === this.trackedEditor) this.onSourceEdited(changes);
		});
	}

	private cancelResync(): void {
		if (this.resyncTimer !== null) window.clearTimeout(this.resyncTimer);
		this.resyncTimer = null;
	}

	/** Stamp chunks with the revision they were extracted at, so their offsets can be carried forward. */
	private stampRevision(chunks: SpeechChunk[]): void {
		const rev = this.tracker?.revision ?? 0;
		for (const chunk of chunks) chunk.rev = rev;
	}

	/** A range read at `rev`, as it is in the note now; null when it was deleted. */
	private mapRange(rev: number | undefined, from: number, to: number): { from: number; to: number } | null {
		const tracker = this.tracker;
		if (!tracker || rev === undefined) return { from, to };
		return tracker.mapRange(from, to, rev);
	}

	/** An offset read at `rev`, as it is in the note now. */
	private mapOffset(rev: number | undefined, offset: number): number {
		const tracker = this.tracker;
		if (!tracker || rev === undefined) return offset;
		return tracker.map(offset, rev, 1);
	}

	private onSourceEdited(changes: ChangeSet): void {
		this.tracker?.record(changes);
		if (!this.resyncEnabled) return;
		const state = this.player.getState();
		if (state !== "preparing" && state !== "playing" && state !== "paused") return;
		// Typing is a burst of edits: wait for a pause before re-reading.
		this.cancelResync();
		this.resyncTimer = window.setTimeout(() => {
			this.resyncTimer = null;
			this.resyncQueue();
		}, 600);
	}

	/**
	 * Re-extract the note being read and hand the result to the player, which
	 * takes it up at the next utterance boundary: edited sentences are read as
	 * they now are, and sentences added since the read began are read too.
	 */
	private resyncQueue(): void {
		const tracker = this.tracker;
		const editor = this.trackedEditor;
		if (!tracker || !editor || !this.resyncEnabled) return;
		const filePath = this.player.getFilePath();
		if (!filePath) return;
		const chunks = extractChunks(editor.state.doc.toString(), this.extractOptions(), platformSegmenters, filePath);
		const rev = tracker.revision;
		for (const chunk of chunks) chunk.rev = rev;
		this.player.queueReplacement(chunks, (last) => {
			// Where the sentence that just finished ends in the note as it is
			// now, and the first new sentence reaching past it. Ending at, not
			// starting after: a sentence that was edited where it ended is read
			// again in full rather than losing its new tail.
			const end = tracker.map(last.sourceEnd, last.rev ?? 0, -1, rev);
			const at = chunks.findIndex((c) => c.sourceEnd > end);
			return at === -1 ? chunks.length : at;
		});
	}

	/**
	 * Which section a read of the open note would start with, without reading.
	 *
	 * Mirrors what readActiveNote does before it plays: extract the note and
	 * land on the first chunk not yet passed, from the stored position. The
	 * last extraction is kept so redraws do not re-extract an unchanged note.
	 */
	private previewChunks(): { filePath: string; chunks: SpeechChunk[]; index: number } | null {
		const current = this.currentEditor();
		if (!current) return null;
		const stored = this.pluginData.positions?.[current.filePath]?.sourceOffset ?? -1;
		const key = `${current.filePath}|${JSON.stringify(this.extractOptions())}`;
		let chunks: SpeechChunk[];
		if (this.previewCache && this.previewCache.key === key && this.previewCache.source === current.source) {
			chunks = this.previewCache.chunks;
		} else {
			chunks = extractChunks(current.source, this.extractOptions(), platformSegmenters, current.filePath);
			this.previewCache = { key, source: current.source, chunks };
		}
		if (chunks.length === 0) return null;
		let index = 0;
		if (stored >= 0) {
			const found = chunks.findIndex((c) => c.sourceEnd > stored);
			index = found === -1 ? chunks.length - 1 : found;
		}
		return { filePath: current.filePath, chunks, index };
	}

	previewStart(): { index: number; total: number; text: string } | null {
		const p = this.previewChunks();
		if (!p) return null;
		return { index: p.index, total: p.chunks.length, text: p.chunks[p.index]?.text ?? "" };
	}

	/**
	 * Move where the next read of the open note will start, by whole sections.
	 *
	 * Writes the same position record a read would, so the start survives a
	 * reload and Play picks it up with no extra path. Landing on the first
	 * section clears the record instead, which is what "never read" means.
	 */
	nudgeStart(delta: number): void {
		this.flushIdleEdits();
		const p = this.previewChunks();
		if (!p) return;
		this.moveStartTo(p, Math.min(Math.max(p.index + delta, 0), p.chunks.length - 1));
	}

	/** When the "previous paragraph" button was last pressed. */
	private lastPreviousParagraphAt = 0;

	/** Move the start (idle) or the reading (playing) to the next or previous paragraph. */
	jumpParagraph(direction: 1 | -1): void {
		this.flushIdleEdits();
		// A second "previous" within a few seconds means the paragraph before, not
		// the start of the one the first press landed on (reading may already have
		// moved a sentence into it).
		const now = Date.now();
		const quick = direction === -1 && now - this.lastPreviousParagraphAt < 3000;
		if (direction === -1) this.lastPreviousParagraphAt = now;
		const state = this.player.getState();
		if (state === "preparing" || state === "playing" || state === "paused") {
			const chunks: SpeechChunk[] = [];
			for (let i = 0; i < this.player.getChunkCount(); i += 1) {
				const chunk = this.player.getChunk(i);
				if (chunk) chunks.push(chunk);
			}
			const from = this.player.getIndex();
			const target = direction === 1 ? nextParagraphStart(chunks, from) : previousParagraphStart(chunks, from, !quick);
			if (target !== null) void this.player.jumpTo(target);
			return;
		}
		const p = this.previewChunks();
		if (!p) return;
		const target = direction === 1 ? nextParagraphStart(p.chunks, p.index) : previousParagraphStart(p.chunks, p.index, !quick);
		if (target !== null) this.moveStartTo(p, target);
	}

	private moveStartTo(p: { filePath: string; chunks: SpeechChunk[] }, target: number): void {
		const chunk = p.chunks[target];
		if (!chunk) return;
		if (target === 0) this.clearPosition(p.filePath);
		else this.recordPosition(chunk);
		this.refreshSectionPreviews();
		void this.saveSettings();
	}

	/**
	 * Go back to the top of the open note. Idle, that moves the start; while a
	 * read is running it restarts from the top, since "return to the beginning"
	 * would otherwise do nothing visible.
	 */
	async restartFromBeginning(): Promise<void> {
		this.flushIdleEdits();
		const p = this.previewChunks();
		if (!p) return;
		const state = this.player.getState();
		const inFlight = state === "preparing" || state === "playing" || state === "paused";
		// Stop first: the stop flushes the throttled position write, which
		// would put the old position straight back if the clear came before.
		if (inFlight) this.stopReading();
		this.clearPosition(p.filePath);
		this.refreshSectionPreviews();
		await this.saveSettings();
		if (inFlight) await this.readActiveNote();
	}

	private clearPosition(filePath: string): void {
		if (this.pluginData.positions) delete this.pluginData.positions[filePath];
	}

	/** Ask every inline control copy to redraw its section line. */
	refreshSectionPreviews(): void {
		for (const bar of this.inlineBars) bar.refreshSection();
		for (const listener of this.noteListeners) listener();
	}

	private readonly noteListeners = new Set<() => void>();

	/**
	 * Be told when the note in front changes, or its text settles after typing,
	 * so the panel's "This note" card can recount its kept audio. Returns the
	 * function that stops listening.
	 */
	onNoteChange(listener: () => void): () => void {
		this.noteListeners.add(listener);
		return () => this.noteListeners.delete(listener);
	}

	/**
	 * What is missing before anything can be read: the model (or a device that
	 * can run it), then a voice. Null when ready.
	 */
	async setupState(): Promise<{ missing: "device" | "model" | "voice"; reason: string } | null> {
		const availability = await this.engine.isAvailable();
		if (!availability.available) {
			return { missing: availability.reason === KOKORO_NO_SIMD ? "device" : "model", reason: availability.reason };
		}
		if ((await this.usableVoices()).length === 0) {
			return { missing: "voice", reason: "No voice is downloaded yet." };
		}
		return null;
	}

	/**
	 * True when a read can start. Otherwise says what is missing and opens the
	 * panel, where the Get started card holds the one button that fixes it.
	 */
	private async ensureReady(): Promise<boolean> {
		const missing = await this.setupState();
		if (!missing) return true;
		new Notice(
			missing.missing === "device"
				? `Local TTS Reader: ${missing.reason}`
				: missing.missing === "model"
					? "Local TTS Reader: download the voice model first. It is a one-time download, in the Local TTS panel."
					: "Local TTS Reader: download a voice first, in the Local TTS panel.",
			8000,
		);
		await this.openSettingsView();
		return false;
	}

	/**
	 * How much of the open note's audio is kept: its planned passages, and how
	 * many of them would play without synthesis. Null when no note is open.
	 */
	async noteAudioStatus(): Promise<{ filePath: string; title: string; passages: number; kept: number } | null> {
		const current = this.currentEditor();
		if (!current?.filePath) return null;
		const chunks = extractChunks(current.source, this.extractOptions(), platformSegmenters, current.filePath);
		const units = planUnits(chunks, GROUP_CHARS);
		let kept = 0;
		for (const unit of units) if (await this.engine.hasAudioFor(unit.chunk).catch(() => false)) kept += 1;
		const file = this.app.vault.getAbstractFileByPath(current.filePath);
		return {
			filePath: current.filePath,
			title: file instanceof TFile ? file.basename : current.filePath,
			passages: units.length,
			kept,
		};
	}

	/** Plays voice samples, apart from the reading so neither interrupts the other's element. */
	private sampleAudio: HTMLAudioElement | null = null;

	/**
	 * Speak a short sample in a downloaded voice, without changing the chosen
	 * one. Refused while a read or "Generate audio" runs: the engine has one
	 * voice at a time, and switching it would leak into their passages.
	 * Call from a click handler; the element is unlocked before the first await.
	 */
	async listenToVoice(voiceId: string): Promise<void> {
		const audio = (this.sampleAudio ??= new Audio());
		unlockMediaElement(audio);
		const state = this.player.getState();
		if (state === "preparing" || state === "playing" || state === "paused" || this.generation) {
			new Notice("Stop reading (and generating) to listen to a voice sample.");
			return;
		}
		const voices = await this.kokoro.listVoices();
		const voice = voices.find((v) => v.id === voiceId);
		const chosen = voices.find((v) => v.id === this.settings.voiceId);
		if (!voice) return;
		const text = `Hello, I'm ${voice.name.replace(/\s*\(.*\)$/, "")}. This is how your notes will sound.`;
		const chunk: SpeechChunk = {
			id: "voice-sample",
			sequence: 0,
			blockType: "paragraph",
			filePath: "",
			text,
			sourceIndex: Array.from(text, (_, i) => i),
			sourceStart: 0,
			sourceEnd: text.length,
		};
		try {
			await this.kokoro.prepare();
			await this.kokoro.selectVoice(voice);
			const result = await this.kokoro.synthesize({ chunk }, new AbortController().signal);
			const url = URL.createObjectURL(new Blob([result.audio], { type: "audio/wav" }));
			audio.src = url;
			audio.playbackRate = this.settings.rate;
			audio.addEventListener("ended", () => URL.revokeObjectURL(url), { once: true });
			await audio.play();
		} finally {
			if (chosen && chosen.id !== voice.id) await this.kokoro.selectVoice(chosen).catch(() => undefined);
		}
	}

	async readActiveNote(): Promise<void> {
		// First, while still inside the click or tap that started the read.
		this.player.unlockAudio();
		this.flushIdleEdits();
		const t = (step: string, detail?: unknown) =>
			trace(this.app, this.manifest.dir!, step, detail);
		t("readActiveNote: entered");

		const current = this.currentEditor();
		if (!current) {
			t("no editor found", "getActiveViewOfType(MarkdownView) or CodeMirror view");
			new Notice("Open a note first.");
			return;
		}
		t("editor found", `${current.source.length} chars`);

		// A new read supersedes the previous one, and holds its own local handle
		// so a later read aborting this.readScope cannot be mistaken for a Stop
		// of this read (NRL-48).
		this.readScope?.abort();
		const scope = (this.readScope = new AbortController());

		this.retargetHighlightEditor(current.editor, current.view);
		registerHighlighting(current.editor);
		registerScrollSuppression(current.editor);
		resetScrollSuppression(current.editor);
		this.prepareReadingView(current.view, current.filePath, true);
		this.beginEditTracking(current.editor, true);

		const chunks = extractChunks(
			current.source,
			this.extractOptions(),
			platformSegmenters,
			current.filePath,
		);
		this.stampRevision(chunks);
		t("chunks extracted", `${chunks.length}`);

		if (chunks.length === 0) {
			new Notice("Nothing to read in this note.");
			return;
		}

		// Resume from the stored position for this file, if there is one.
		//
		// The offset is passed through as stored rather than resolved to a chunk
		// here: Player.play matches on `sourceEnd >`, so an offset sitting in a
		// span nothing was spoken from (a skipped code block) still resolves to
		// the chunk after it, and past-the-end resolves to the last chunk
		// (srs.md, R-M12 Reading Position: restore the nearest valid source position).
		const storedPosition = this.pluginData.positions?.[current.filePath];
		const startAtSource = storedPosition ? storedPosition.sourceOffset : -1;
		// The offset only: a trace never carries a note path or text.
		if (storedPosition) t("resume from stored position", `@ ${startAtSource}`);

		await this.speak(chunks, current.filePath, startAtSource, scope.signal);
	}

	/**
	 * The part of every read after its chunks are known: check the model is
	 * installed, pick the voice, load the model, start the player.
	 *
	 * The model load is skipped when the first passage is already kept: kept
	 * audio needs no model, and the load carries on in the background for the
	 * passages that are not.
	 */
	private async speak(chunks: SpeechChunk[], filePath: string, startAtSource: number, signal: AbortSignal): Promise<void> {
		const t = (step: string, detail?: unknown) => trace(this.app, this.manifest.dir!, step, detail);
		const engine = this.engine;
		if (!(await this.ensureReady())) return;

		await this.selectVoiceIfNeeded(await this.usableVoices(), this.extractNoteLanguage(filePath));
		if (signal.aborted) return;

		if (!engine.isPrepared()) {
			// The passage the player will start with, found the way it finds it.
			const at = startAtSource >= 0 ? chunks.findIndex((c) => c.sourceEnd > startAtSource) : 0;
			const start = at === -1 ? chunks.length - 1 : at;
			const passage = planUnits(chunks, GROUP_CHARS).find((u) => u.first <= start && start <= u.last);
			const kept = passage ? await engine.hasAudioFor(passage.chunk).catch(() => false) : false;
			if (kept) {
				void this.warmUpEngine();
			} else {
				// Loading can take seconds. Say so, rather than announcing playback
				// that will not start yet. `signal` dismisses the NOTICE, not the
				// load: a Stop abandons the wait and a finished model is kept for
				// the next read (docs/adr/0013).
				try {
					await withLoadingNotice(
						() => new Notice(`Loading ${engine.label}...`, 0),
						async () => {
							const started = Date.now();
							await engine.prepare();
							t("engine loaded", `${engine.id} in ${Date.now() - started}ms`);
						},
						signal,
					);
				} catch (err) {
					if (signal.aborted) return;
					reportError(this.app, this.manifest.dir!, "loading the model failed", err);
					return;
				}
			}
		}
		// A Stop during the load must not start speaking, or arm a sleep timer
		// (NRL-48).
		if (signal.aborted) return;

		void this.player.play(engine, chunks, this.settings.rate, startAtSource);
		// Shown in the settings pane's Status bubble rather than as a pop-up.
		this.announceRead(chunks.length);
		const timerMs = this.presetToMs(this.settings.timerPreset);
		if (timerMs > 0) this.player.setTimer(timerMs);
		t("playback started", engine.id);
	}

	/** One place, so the three read commands cannot extract with different options. */
	private extractOptions(): ExtractOptions {
		return {
			stripTags: this.settings.skipTags,
			speakUrls: this.settings.speakUrls,
			skipCodeBlocks: this.settings.skipCodeBlocks,
			skipInlineCode: this.settings.skipInlineCode,
			skipTables: this.settings.skipTables,
			skipHeadings: this.settings.skipHeadings,
			skipFrontmatter: this.settings.skipFrontmatter,
			speakImageAlt: this.settings.speakImageAlt,
			speakEmbeds: this.settings.speakEmbeds,
			skipPatterns: this.settings.skipPatterns,
			// Not a setting: the UI language, which is what the segmenters are
			// built with. appLocale() never throws and falls back to "en".
			locale: appLocale(),
		};
	}

	/**
	 * Play the selection if there is one (whole sentences, first to last), else
	 * from the cursor. What the context menu and the ribbon button do.
	 */
	playFromCursorOrSelection(): void {
		const editor = this.currentEditor()?.editor;
		if (!editor) {
			new Notice("Open a note first.");
			return;
		}
		const sel = editor.state.selection.main;
		if (sel.empty) void this.readFromCursor(sel.from);
		else void this.readSelection(sel.from, sel.to, true);
	}

	private async readSelection(from: number, to: number, wholeSentences = false): Promise<void> {
		this.player.unlockAudio();
		const current = this.currentEditor();
		if (!current) {
			new Notice("Open a note first.");
			return;
		}

		const chunks = extractChunks(
			current.source,
			this.extractOptions(),
			platformSegmenters,
			current.filePath,
		);

		// Each chunk's slice is derived from its own sourceIndex, never from
		// raw-offset arithmetic: markdown stripping breaks the
		// one-raw-character-to-one-spoken-character assumption that
		// `from - chunk.sourceStart` needed (non-negotiable 8, NRL-57).
		const selectedChunks = wholeSentences
			? chunksTouchingSelection(chunks, from, to)
			: clipChunksToSelection(chunks, from, to);

		// NRL-92: selectedChunks is computed and checked BEFORE the in-flight
		// read is touched. A selection that turns out to hold nothing
		// speakable - because it held only content extraction excludes, e.g.
		// a %%comment%% or a skipped code span - must leave whatever is
		// currently playing untouched rather than aborting it and showing a
		// Notice in its place. applySelectionReadGate is the one place that
		// ordering is enforced; see src/audio/clip.ts for why the order is
		// the whole point and not an implementation detail.
		const port: SelectionReadPort = {
			abort: () => this.readScope?.abort(),
			retarget: () => {
				this.retargetHighlightEditor(current.editor, current.view);
				registerHighlighting(current.editor);
				registerScrollSuppression(current.editor);
				resetScrollSuppression(current.editor);
				this.prepareReadingView(current.view, current.filePath, true);
				// A selection read follows edits for highlighting only: re-reading
				// the whole note would read past the selection.
				this.beginEditTracking(current.editor, false);
				this.stampRevision(selectedChunks);
			},
			showEmptyNotice: () => new Notice("No text in selection."),
		};
		if (!applySelectionReadGate(port, selectedChunks)) return;

		const scope = (this.readScope = new AbortController());
		await this.speak(selectedChunks, current.filePath, -1, scope.signal);
	}

	private async readFromCursor(position: number): Promise<void> {
		this.player.unlockAudio();
		this.flushIdleEdits();
		const current = this.currentEditor();
		if (!current) {
			new Notice("Open a note first.");
			return;
		}

		this.readScope?.abort();
		const scope = (this.readScope = new AbortController());

		this.retargetHighlightEditor(current.editor, current.view);
		registerHighlighting(current.editor);
		registerScrollSuppression(current.editor);
		resetScrollSuppression(current.editor);
		this.prepareReadingView(current.view, current.filePath, true);
		this.beginEditTracking(current.editor, true);

		const chunks = extractChunks(
			current.source,
			this.extractOptions(),
			platformSegmenters,
			current.filePath,
		);
		this.stampRevision(chunks);

		if (chunks.length === 0) {
			new Notice("Nothing to read in this note.");
			return;
		}
		// A cursor at the end of a line plays that line's last sentence.
		position = cursorStartOffset(chunks, current.source, position);
		await this.speak(chunks, current.filePath, position, scope.signal);
	}

	/**
	 * Record where the reading has reached, under the key the chunk itself owns.
	 *
	 * The path is not a parameter, and that is the point rather than tidiness:
	 * with no path argument there is no call site that *can* write a position
	 * under a key the chunk does not belong to, so the class of defect closes
	 * instead of being fixed at one site. It used to take the path as an argument
	 * and ignore chunk.filePath, which let a caller save the active view's note
	 * against a queue holding another.
	 *
	 * Nothing here reads chunk.text. The record is built from the chunk's id,
	 * sequence and sourceStart, so no note content can reach data.json's
	 * neighbours, a log, or a save error (non-negotiable 1).
	 *
	 * The container is mutated before the await, so a caller that returns
	 * immediately - a Stop, a pause, a rename's handler - has already recorded
	 * the position in memory; only the disk write is outstanding.
	 */
	private recordPosition(chunk: SpeechChunk): void {
		const filePath = chunk.filePath;
		const position = {
			filePath,
			segmentId: chunk.id,
			segmentIndex: chunk.sequence,
			// The note as it is now, not as it was when the chunk was read: the
			// position is matched against a fresh extraction next time.
			sourceOffset: this.mapOffset(chunk.rev, chunk.sourceStart),
			updatedAt: Date.now(),
		};
		// Add to the container; never rebuild it (non-negotiable 10).
		if (!this.pluginData.positions) this.pluginData.positions = {};
		this.pluginData.positions[filePath] = position;
	}

	private async savePosition(chunkIndex: number): Promise<void> {
		if (chunkIndex < 0 || !this.player) return;

		// The player owns the queue, so it answers rather than being cast open.
		const chunk = this.player.getChunk(chunkIndex);
		if (!chunk) return;

		if (!chunk.filePath) return;
		this.recordPosition(chunk);
		await this.saveSettings();
	}

	/**
	 * Unwrap Obsidian's event argument and hand the orchestration two strings.
	 *
	 * TAbstractFile, not TFile, and no branch on the type: a folder event reaches
	 * the same handler, and since NRL-58 one `covers` relation serves both the map
	 * sweep and the playback stop, so a folder needs no special case anywhere.
	 * Everything that decides anything lives in src/settings/vaultEvents.ts,
	 * because main.ts has no runtime in the bare-Node suite and these two bodies
	 * shipped in NRL-51 with no automated coverage at all.
	 */
	private handleVaultRename(file: TAbstractFile, oldPath: string): void {
		applyVaultRename(this.vaultEvents, oldPath, file.path);
	}

	private handleVaultDelete(file: TAbstractFile): void {
		applyVaultDelete(this.vaultEvents, file.path);
	}

	/**
	 * The voices Kokoro can speak with right now: the ones whose file is on
	 * disk. A voice that is not downloaded cannot be chosen, because choosing it
	 * would only fail on the next read.
	 */
	async usableVoices(): Promise<VoiceInfo[]> {
		const voices = await this.engine.listVoices();
		const have = new Set(
			(await listInstalledVoices(this.app.vault.adapter, this.kokoroModelPath())).map((v) => v.file),
		);
		return voices.filter((v) => {
			const path = voiceFilePath(v.id);
			return path !== null && have.has(path.replace(/^voices\//, ""));
		});
	}

	/**
	 * Forget the chosen voice, e.g. because its file was removed. The next read
	 * picks again from what is available, with a notice.
	 */
	async clearVoice(): Promise<void> {
		this.settings.voiceId = "";
		await this.saveSettings();
	}

	/**
	 * Extract the note's language from frontmatter `lang` key, if present.
	 *
	 * Priority order for voice selection: frontmatter lang > app locale.
	 * Returns undefined if the key is not found.
	 */
	private extractNoteLanguage(filePath: string): string | undefined {
		const file = this.app.vault.getAbstractFileByPath(filePath);
		if (!(file instanceof TFile)) return undefined;
		const cache = this.app.metadataCache.getFileCache(file);
		return cache?.frontmatter?.lang as string | undefined;
	}

	/**
	 * Apply the configured voice, or a substitute the user is told about.
	 *
	 * The substitute follows the note language (if marked in frontmatter), then
	 * the app language, and the notice names both voices. It is persisted so
	 * the notice fires once.
	 */
	private async selectVoiceIfNeeded(voices: VoiceInfo[], noteLang?: string): Promise<void> {
		if (voices.length === 0) return;
		const resolved = resolveStoredVoice(this.engine, this.settings.voiceId, voices, noteLang, appLocale());
		await this.engine.selectVoice(resolved.voice);
		if (resolved.id !== this.settings.voiceId) {
			this.settings.voiceId = resolved.id;
			await this.saveSettings();
		}
		if (resolved.notice) new Notice(`Local TTS Reader: ${resolved.notice}`, 8000);
	}

	stopReading(): void {
		// Before player.stop(), and the half that actually does something when a
		// read is still loading its engine: the Player has no run to abort yet at
		// that point (NRL-48). Every other caller of stopReading() - the rename
		// and delete handlers, and the three Kokoro reconfiguration paths - gets
		// this for free.
		this.readScope?.abort();
		this.readScope = null;
		this.cancelResync();
		this.player.stop();
		this.clearBothHighlights();
	}

	/** Which highlight layers the current settings permit. */
	private highlightLayers(): HighlightLayers {
		return highlightPlan(this.settings.highlight);
	}

	/**
	 * Point the highlight layers at a new editor, clearing the old one first.
	 *
	 * The clear cannot be left to the `state` handler. Every read path assigns
	 * `activeEditor` *before* `Player.play()`, and `play()` begins with its own
	 * `stop()`, which drives `state: "idle"` and therefore `clearBothHighlights`
	 * - by which time `activeEditor` already names the new editor, so the old
	 * note keeps its marks for the rest of the session. `Player` holds no
	 * editor of its own (CONTEXT.md, "a chunk-queue player, not a reading
	 * session"), so the only thing that knows which view was drawn into is this
	 * field, and it has to be drained before it is overwritten.
	 */
	private retargetHighlightEditor(editor: EditorView, view: MarkdownView): void {
		if (this.activeEditor && this.activeEditor !== editor) {
			clearHighlights(this.activeEditor);
		}
		this.activeEditor = editor;
		this.highlightView = view;
		this.highlightMode = view.getMode();
	}

	/** Both layers. Used when a reading ends, not when a word advances. */
	private clearBothHighlights(): void {
		if (this.activeEditor) clearHighlights(this.activeEditor);
		this.reading.clear();
	}

	/** The view to highlight in Reading view, when the read's note is shown that way. */
	private readingView(): MarkdownView | null {
		const view = this.highlightView;
		return view && view.getMode() === "preview" ? view : null;
	}

	/** The read and the note as they are now, for Reading view. */
	private readingContext(): ReadingContext | null {
		const view = this.highlightView;
		const path = this.player.getFilePath();
		if (!view || !path || view.file?.path !== path) return null;
		return {
			path,
			source: view.data,
			chunks: this.player.getChunks(),
			mapOffset: (rev, offset) => this.mapOffset(rev, offset),
		};
	}

	/**
	 * Ready a note's Reading view for highlighting. A view rendered before the
	 * plugin loaded never passed through the post-processor, so its sections'
	 * lines are unknown until it renders again.
	 */
	private prepareReadingView(view: MarkdownView, path: string, readStarting: boolean): void {
		if (view.getMode() !== "preview" || !ReadingHighlighter.supported()) return;
		this.reading.registerScrollSuppression(view);
		if (readStarting) this.reading.resetScrollSuppression(view);
		if (path && !this.reading.hasSections(path)) view.previewMode.rerender(true);
	}

	/** A section of a note was rendered: if it is the one being read, draw what it was waiting for. */
	private onReadingSectionRendered(path: string): void {
		if (!this.reading.waiting || path !== this.player.getFilePath()) return;
		if (this.readingRedraw !== null) return;
		// Sections arrive in bursts; one redraw after the burst.
		this.readingRedraw = window.requestAnimationFrame(() => {
			this.readingRedraw = null;
			const chunk = this.player.getChunk(this.player.getIndex());
			if (chunk && this.isReadInFlight()) this.drawReadingSentence(chunk, true);
		});
	}

	private readingRedraw: number | null = null;

	private isReadInFlight(): boolean {
		const state = this.player.getState();
		return state === "preparing" || state === "playing" || state === "paused";
	}

	/** The sentence layer (and the follow scroll) in Reading view; nothing when the note is in the editor. */
	private drawReadingSentence(chunk: SpeechChunk | null, scroll: boolean): void {
		const view = this.readingView();
		const context = view ? this.readingContext() : null;
		if (!view || !context) {
			this.reading.clearSentence();
			return;
		}
		const layers = this.highlightLayers();
		this.reading.drawSentence(view, context, chunk, layers.sentence, scroll && (layers.sentence || layers.word));
	}

	/**
	 * `layout-change` fires for many things; act only when the read's note
	 * switched between Reading view and the editor. The marks move to the
	 * mode now shown, and the sentence comes back into view there.
	 */
	private handleModeChange(): void {
		const view = this.highlightView;
		if (!view || !this.isReadInFlight()) return;
		const mode = view.getMode();
		if (mode === this.highlightMode) return;
		this.highlightMode = mode;
		if (mode === "preview") this.prepareReadingView(view, this.player.getFilePath(), false);
		else this.reading.clear();
		this.renderChunkHighlight(this.player.getChunk(this.player.getIndex()) ?? null);
	}

	/**
	 * NRL-89: leaving the note a read is in flight on. Clears both layers on
	 * the editor they were drawn into (not the one now in front - there may
	 * not even be one, if the user closed the pane) and drops `activeEditor`
	 * so the chunk/word handlers' existing `if (!this.activeEditor) return;`
	 * guards do the suppressing, unchanged, for as long as the mismatch lasts.
	 */
	private suspendHighlightEditor(): void {
		this.clearBothHighlights();
		this.activeEditor = null;
		this.highlightView = null;
	}

	/**
	 * Draw the sentence layer (and the matching scroll) for one chunk, or
	 * clear both layers for `null`.
	 *
	 * Extracted verbatim from the body that used to live inline in the
	 * `player.on("chunk", ...)` registration, so the normal chunk-advance path
	 * and NRL-89's reattach-on-leaf-change path share one implementation and
	 * cannot drift apart. `handleActiveLeafChange`'s match branch calls this
	 * directly with `player.getChunk(player.getIndex())` so criterion 3
	 * ("resumes decorating and scrolling") does not have to wait for the next
	 * chunk event, which could be seconds away.
	 */
	private renderChunkHighlight(chunk: SpeechChunk | null): void {
		// No chunk means playback moved off the note entirely, so both layers
		// go. Every other branch here touches one layer only: clearing both
		// from a per-layer handler is what coupled the two toggles together.
		if (!chunk) {
			this.clearBothHighlights();
			return;
		}
		if (!this.activeEditor) return;
		// One transaction, because both layers change together here: the new
		// sentence has to arrive in the same update that retires the previous
		// sentence's word mark, or a word stays lit inside the wrong sentence
		// until the next word event - which on a slow first synthesis, or on
		// an engine that emits no word events at all, is a long time. The
		// viewport scroll rides in that same transaction for the same
		// reason (NRL-72, docs/adr/0022).
		//
		// The scroll target is `chunk.sourceStart` and NOT the sentence
		// range's `from`: that range is null when the sentence layer is off,
		// and the viewport should still follow playback then, because the
		// word layer may be the only one visible. Which offset to use is
		// decided here; highlight.ts only knows how to build the effect.
		//
		// `scrollTargetForChunk` is the gate, and it returns null when
		// neither layer is drawn OR the editor's auto-scroll is suppressed
		// (NRL-90). It lives in highlight.ts rather than inline here because
		// main.ts has no runtime in the suite, which is exactly how this
		// shipped ungated in the first place: the offset was passed
		// unconditionally, so with highlighting switched off the dispatch
		// below drew zero ranges and still moved the viewport.
		//
		// One `highlightLayers()` call, not two, so the sentence range and
		// the scroll decision cannot be computed from different plans.
		const layers = this.highlightLayers();
		// Offsets are the note as it was when the chunk was read; carry them
		// across the edits made since.
		const sentence = layers.sentence ? this.mapRange(chunk.rev, chunk.sourceStart, chunk.sourceEnd) : null;
		applyHighlightLayers(
			this.activeEditor,
			{ sentence, word: null },
			scrollTargetForChunk(
				layers,
				this.mapOffset(chunk.rev, chunk.sourceStart),
				isScrollSuppressed(this.activeEditor),
			),
		);
		// Reading view, when the note is shown that way: the same new sentence
		// retires the previous sentence's word mark there too.
		this.reading.clearWord();
		this.drawReadingSentence(chunk, true);
	}

	/**
	 * NRL-89: the active-leaf-change handler. Decides, via the pure
	 * `shouldHighlightLeaf`, whether the leaf that just became active is the
	 * note an in-flight read is on - and either resumes decorating/scrolling
	 * it (match) or suspends the layers (no match, read still in flight).
	 *
	 * `activeFilePath` is resolved the same way `currentEditor()` already
	 * does: only a loaded `MarkdownView` has a `file` to read, and decoration
	 * only ever makes sense for a markdown editor, so there is nothing for a
	 * non-MarkdownView leaf to match even if a path were resolved for it. A
	 * leaf that is still a deferred (unloaded) view also narrows to `null`
	 * here, which fails closed - under-highlighting rather than drawing into
	 * a view that has not finished loading.
	 *
	 * `inFlight` is derived from `Player.getState()`, not from `getFilePath()`
	 * alone: `getFilePath()` is deliberately not cleared by `stop()`
	 * (player.ts:147-171), so a finished or stopped read still names its note
	 * by path - `shouldHighlightLeaf`'s own doc comment explains why that
	 * alone would re-arm a dead reading's highlight on a return visit.
	 *
	 * Word-level highlighting is deliberately NOT replayed on reattach:
	 * `Player` holds no queryable "current word" field, and
	 * `refreshHighlightLayers()` already sets this same precedent elsewhere -
	 * redrawing the sentence layer only. The word mark catches up on the next
	 * natural word event, exactly as it does after any settings toggle flip.
	 */
	private handleActiveLeafChange(leaf: WorkspaceLeaf | null): void {
		this.refreshSectionPreviews();
		// A sidebar leaf (this plugin's settings pane, the file explorer) taking
		// focus does not move the note out of view, so it must not suspend the
		// highlight. Before the settings pane lived in a sidebar this could not
		// happen mid-read; now every click on its controls is a leaf change, and
		// the note's highlight used to be torn down and never redrawn.
		if (leaf && leaf.getRoot() !== this.app.workspace.rootSplit) return;
		const state = this.player.getState();
		const inFlight = state === "preparing" || state === "playing" || state === "paused";
		const activeFilePath =
			leaf?.view instanceof MarkdownView ? (leaf.view.file?.path ?? null) : null;

		if (shouldHighlightLeaf(activeFilePath, this.player.getFilePath(), inFlight)) {
			const current = this.currentEditor();
			if (!current) return; // defensive; a MarkdownView match implies currentEditor() succeeds
			this.retargetHighlightEditor(current.editor, current.view);
			registerHighlighting(current.editor);
			this.prepareReadingView(current.view, activeFilePath ?? "", false);
			this.renderChunkHighlight(this.player.getChunk(this.player.getIndex()) ?? null);
			return;
		}

		if (inFlight) this.suspendHighlightEditor();
		// Not in flight and no match: nothing is being read, so activeEditor
		// (if stale from a finished read) is left alone rather than touched on
		// every leaf change with no read in progress.
	}

	/**
	 * Redraw the layers for the settings as they now stand, without waiting for
	 * the next chunk boundary.
	 *
	 * The sentence effect is only dispatched from the `chunk` handler, so a
	 * toggle flipped mid-paragraph would otherwise stay on screen until the next
	 * sentence. On speech-dispatcher that is worse than it sounds: it emits no
	 * word events at all, so nothing else would clear it either.
	 */
	private refreshHighlightLayers(): void {
		if (!this.activeEditor) return;
		const layers = this.highlightLayers();
		if (!layers.sentence) clearSentenceHighlight(this.activeEditor);
		if (!layers.word) clearWordHighlight(this.activeEditor);
		// getIndex() is chunks.length on natural completion, so getChunk() is
		// undefined there and nothing is redrawn. That is the wanted behaviour:
		// a finished read has no current sentence.
		const chunk = this.player.getChunk(this.player.getIndex());
		if (layers.sentence && chunk) {
			const range = this.mapRange(chunk.rev, chunk.sourceStart, chunk.sourceEnd);
			if (range) applySentenceHighlight(this.activeEditor, range);
		}
		if (!layers.word) this.reading.clearWord();
		this.drawReadingSentence(chunk ?? null, false);
	}

	// --- Generating audio ahead of a read ----------------------------------

	/** The markdown notes `file` stands for: itself, or every note under a folder. */
	private notesIn(file: TAbstractFile): TFile[] {
		if (file instanceof TFile) return file.extension === "md" ? [file] : [];
		if (!(file instanceof TFolder)) return [];
		const out: TFile[] = [];
		const walk = (folder: TFolder): void => {
			for (const child of folder.children) {
				if (child instanceof TFolder) walk(child);
				else if (child instanceof TFile && child.extension === "md") out.push(child);
			}
		};
		walk(file);
		return out;
	}

	/** The note in front (or most recently in front), as a file. */
	private openNoteFile(): TFile | null {
		const path = this.activeNote()?.filePath;
		const file = path ? this.app.vault.getAbstractFileByPath(path) : null;
		return file instanceof TFile ? file : null;
	}

	/** Generate audio for the note in front. False when there is none. */
	generateOpenNote(): boolean {
		const file = this.openNoteFile();
		if (!file) return false;
		void this.generateAudio([file], file.basename);
		return true;
	}

	/** The "Generate audio" run in progress, for the settings pane's status. */
	getGeneration(): { label: string; progress: PregenerateProgress } | null {
		return this.generation;
	}

	stopGenerating(): void {
		this.generation?.controller.abort();
	}

	/**
	 * Synthesise and keep every passage of `notes`, so reading them later plays
	 * from kept audio with no wait. Uses the voice, model and content settings
	 * as they are now; a passage already kept is skipped, so running it again
	 * after an edit only synthesises what changed.
	 *
	 * One run at a time: starting another stops the first. Reading meanwhile
	 * is fine, and shares any passage both ask for.
	 */
	async generateAudio(notes: TFile[], label: string): Promise<void> {
		this.generation?.controller.abort();
		const engine = this.engine;
		if (!(await this.ensureReady())) return;

		const controller = new AbortController();
		const run = { label, progress: { done: 0, total: 0, alreadyKept: 0 }, controller };
		this.generation = run;
		const notice = new Notice(`Generating audio for ${label}...`, 0);
		const stop = notice.messageEl.createEl("button", { text: "Stop", cls: "local-tts-notice-stop" });
		stop.addEventListener("click", (event) => {
			event.stopPropagation();
			controller.abort();
		});
		const say = (text: string): void => {
			notice.messageEl.firstChild?.replaceWith(document.createTextNode(text));
		};
		const totals = { done: 0, total: 0, alreadyKept: 0 };
		const started = Date.now();
		let helper: KokoroEngine | null = null;
		try {
			await this.selectVoiceIfNeeded(await this.usableVoices());
			helper = await this.startGenerationHelper();
			const voiceAtStart = this.settings.voiceId;
			const keepers: PassageKeeper[] = [engine];
			// After a voice change mid-run the helper would speak the old voice
			// under the new voice's key, so from then on its share goes back to
			// the main engine.
			if (helper) {
				const second = helper;
				keepers.push({
					generate: (chunk, signal) =>
						engine.generate(chunk, signal, this.settings.voiceId === voiceAtStart ? second : undefined),
				});
			}
			for (const [n, note] of notes.entries()) {
				if (controller.signal.aborted) break;
				const chunks = extractChunks(await this.app.vault.cachedRead(note), this.extractOptions(), platformSegmenters, note.path);
				if (chunks.length === 0) continue;
				const which = notes.length > 1 ? ` (note ${n + 1} of ${notes.length})` : "";
				const result = await pregenerate(keepers, chunks, GROUP_CHARS, controller.signal, (progress) => {
					run.progress = {
						done: totals.done + progress.done,
						total: totals.total + progress.total,
						alreadyKept: totals.alreadyKept + progress.alreadyKept,
					};
					say(`Generating audio for ${label}${which}: ${progress.done} of ${progress.total} passages`);
					for (const listener of this.readInfoListeners) listener();
				});
				totals.done += result.done;
				totals.total += result.total;
				totals.alreadyKept += result.alreadyKept;
			}
			if (controller.signal.aborted) {
				say(`Stopped generating audio for ${label}. Passages already made are kept.`);
			} else {
				const fresh = totals.done - totals.alreadyKept;
				say(
					`Audio ready for ${label}: ${totals.done} passages` +
						(totals.alreadyKept > 0 ? ` (${fresh} new, ${totals.alreadyKept} already kept).` : "."),
				);
			}
			// Counts and a duration only (non-negotiable 1).
			trace(this.app, this.manifest.dir!, "generated audio", `${totals.done - totals.alreadyKept} of ${totals.done} passages in ${Date.now() - started}ms`);
		} catch (err) {
			if (controller.signal.aborted) {
				say(`Stopped generating audio for ${label}. Passages already made are kept.`);
			} else {
				say(`Generating audio failed: ${err instanceof Error ? err.message : String(err)}`);
				trace(this.app, this.manifest.dir!, "generating audio failed", err);
			}
		} finally {
			stop.remove();
			window.setTimeout(() => notice.hide(), 6000);
			void helper?.dispose();
			if (this.generation === run) this.generation = null;
			for (const listener of this.readInfoListeners) listener();
		}
	}

	/**
	 * A second Kokoro worker for "Generate audio", or null when one would not
	 * help. On a desktop CPU one worker leaves cores idle and two make audio
	 * about 1.5x faster (measured on an Apple M2: 1.1x real time alone, 1.66x
	 * together). Not on a phone, whose memory holds one model comfortably, and
	 * not when Kokoro runs on the GPU, which a second worker would only share.
	 * It lives for one run: the model is loaded twice only while generating.
	 */
	private async startGenerationHelper(): Promise<KokoroEngine | null> {
		if (Platform.isMobile) return null;
		await this.kokoro.load();
		if (!this.kokoro.runtimeInfo()?.startsWith("CPU")) return null;
		const helper = new KokoroEngine(this.modelStore, { ...this.kokoroOptions(), device: "wasm", gpuEligible: false });
		helper.onInfo((message) => trace(this.app, this.manifest.dir!, "kokoro", `second worker: ${message}`));
		try {
			const wanted = (await helper.listVoices()).find((v) => v.id === this.settings.voiceId);
			if (wanted) await helper.selectVoice(wanted);
			await helper.load();
			return helper;
		} catch (err) {
			// Generating on one worker is slower, not broken.
			trace(this.app, this.manifest.dir!, "second worker unavailable", err);
			void helper.dispose();
			return null;
		}
	}

	/** How much kept audio there is, for the settings pane. */
	getAudioCacheUsage(): Promise<AudioCacheUsage> {
		return this.audioCache.usage();
	}

	async clearAudioCache(): Promise<void> {
		await this.audioCache.clear();
	}

	// --- Settings plumbing --------------------------------------------------

	getModelStore(): VaultModelStore {
		return this.modelStore;
	}

	/** The engine every read speaks through: Kokoro behind the kept-audio cache. */
	getEngine(): CachedEngine {
		return this.engine;
	}

	getKokoro(): KokoroEngine {
		return this.kokoro;
	}

	/** Draw a copy of the playback controls into `host`; give it back to `releaseInlineControlBar`. */
	createInlineControlBar(host: HTMLElement): ControlBar {
		const bar = new ControlBar(this, host);
		this.inlineBars.add(bar);
		return bar;
	}

	releaseInlineControlBar(bar: ControlBar): void {
		this.inlineBars.delete(bar);
		bar.destroy();
	}

	/** Engine options derived from settings, with `auto` values resolved. */
	private kokoroOptions(): Partial<KokoroOptions> {
		return {
			device: this.settings.kokoroDevice,
			threads: this.settings.kokoroThreads,
			weights: resolveWeights(this.settings.kokoroWeights),
			// Automatic keeps the GPU open (it prefers whatever is installed);
			// a build the GPU cannot load does not.
			gpuEligible:
				this.settings.kokoroWeights === "auto" ||
				GPU_CAPABLE_WEIGHTS.includes(resolveWeights(this.settings.kokoroWeights)),
		};
	}

	/** Vault path of the Kokoro model directory, honouring `Vault#configDir`. */
	kokoroModelPath(): string {
		return resolveKokoroModelPath(this.settings.kokoroModelPath, this.app.vault.configDir);
	}

	/** Which weights build the engine would load, for the settings tab. */
	resolvedWeights(): WeightsPreference {
		return resolveWeights(this.settings.kokoroWeights);
	}

	/**
	 * What kept audio is keyed by besides its text: the model and the voice.
	 * A passage kept for one voice is never played for another. The weights
	 * build is deliberately not part of it (ADR 0043): builds of one model
	 * speak alike, and with it in the key a passage generated on a Mac's GPU
	 * build would never be found by a phone on the q8 build, nor survive a
	 * change of build on the same device.
	 */
	private audioIdentity(): string {
		return `kokoro-82m-v1.0|${this.settings.voiceId}`;
	}

	/**
	 * Shut the Kokoro engine down and free the model's memory, without loading
	 * it again. The next read that uses Kokoro loads it afresh.
	 */
	async unloadKokoro(): Promise<void> {
		this.stopReading();
		await this.kokoro.dispose();
	}

	/** Throw away the loaded model, e.g. after downloading a different build. */
	async reloadKokoro(): Promise<void> {
		this.stopReading();
		await this.kokoro.dispose();
		void this.warmUpEngine();
	}

	async setKokoroWeights(weights: Settings["kokoroWeights"]): Promise<void> {
		this.settings.kokoroWeights = weights;
		await this.saveSettings();
		this.stopReading();
		this.kokoro.setOptions(this.kokoroOptions());
		void this.warmUpEngine();
	}

	/**
	 * Change the Kokoro backend.
	 *
	 * Playback stops first: the engine throws away its worker when the backend
	 * changes, and a queue of half-synthesised sentences pointing at a dead
	 * worker is not something the player should have to reason about.
	 */
	async setKokoroRuntime(device: Settings["kokoroDevice"], threads: number): Promise<void> {
		this.settings.kokoroDevice = device;
		this.settings.kokoroThreads = threads;
		await this.saveSettings();
		this.stopReading();
		this.kokoro.setOptions(this.kokoroOptions());
		void this.warmUpEngine();
	}


	/**
	 * The Kokoro voice the model Download should fetch (NRL-144).
	 *
	 * Called from the Download click only. `setEngine` deliberately does not
	 * reconcile the stored voice, so switching engines never fetches anything
	 * (non-negotiable 6).
	 */
	async resolveKokoroDownloadVoice(): Promise<ModelDownloadVoice> {
		const voices = await this.kokoro.listVoices();
		return voiceForModelDownload(this.kokoro, this.settings.voiceId, voices, appLocale());
	}

	async setVoice(voiceId: string): Promise<void> {
		this.settings.voiceId = voiceId;
		await this.saveSettings();
		const voices = await this.engine.listVoices();
		const wanted = voices.find((v) => v.id === voiceId);
		if (wanted) await this.engine.selectVoice(wanted);
	}

	/**
	 * Change playback speed, live if something is already reading.
	 *
	 * Both the control bar and the settings slider call this. Neither updates
	 * its own display afterwards: the player emits `rate` and each observes
	 * that, so a change from either place shows in both. A running chunk
	 * speeds up or slows down immediately rather than on the next sentence.
	 *
	 * The player is updated before the save is awaited: the control bar
	 * computes each nudge from player.getRate(), so a wheel scroll firing
	 * several ticks inside one saveData would otherwise read a stale rate and
	 * lose all but the first.
	 */
	async setRate(rate: number): Promise<void> {
		this.settings.rate = rate;
		this.player.setRate(rate);
		await this.saveSettings();
	}

	/**
	 * Set the sleep timer preset and apply it to the player.
	 *
	 * Converts preset strings (e.g. "5m" = 5 minutes = 300000ms) to milliseconds
	 * and starts the timer. "off" clears any running timer.
	 */
	async setTimerPreset(preset: string): Promise<void> {
		this.settings.timerPreset = preset as Settings["timerPreset"];
		const presetMs = this.presetToMs(preset);
		this.player.setTimer(presetMs);
		await this.saveSettings();
	}

	/**
	 * Convert a timer preset string to milliseconds.
	 *
	 * "off" returns 0, minute presets return minutes * 60 * 1000.
	 */
	private presetToMs(preset: string): number {
		switch (preset) {
			case "5m":
				return 5 * 60 * 1000;
			case "10m":
				return 10 * 60 * 1000;
			case "15m":
				return 15 * 60 * 1000;
			case "30m":
				return 30 * 60 * 1000;
			case "60m":
				return 60 * 60 * 1000;
			case "off":
			default:
				return 0;
		}
	}

	/**
	 * Store the look-ahead and hand it to the running player.
	 *
	 * The Look ahead slider used to write the setting and save, which left the
	 * player on whatever it read at construction until the next plugin load.
	 *
	 * The player is updated before the save is awaited, for setRate's reason: a
	 * slider dragged across several steps fires repeatedly inside one saveData,
	 * and the runtime must not lag behind. The stored value is read back from
	 * the player rather than taken from the caller, so what is persisted is
	 * exactly the window in use rather than a value that only gets clamped on
	 * the next load.
	 */
	async setBufferAhead(count: number): Promise<void> {
		this.player.setBufferAhead(count);
		this.settings.bufferAhead = this.player.getBufferAhead();
		await this.saveSettings();
	}

	/**
	 * Store a highlight colour and apply it. The caller validates; "" means
	 * follow the theme.
	 */
	async setHighlightColour(color: string): Promise<void> {
		this.settings.highlight.color = color;
		await this.saveSettings();
		this.applyHighlightColour();
	}

	/**
	 * Write the colour to the custom properties styles.css reads. On body
	 * because the highlight is a CodeMirror mark inside whichever editor is
	 * reading, and every one of those sits under body.
	 */
	private applyHighlightColour(): void {
		applySentenceHighlightColour(document.body.style, this.settings.highlight.color);
		applyWordHighlightColour(document.body.style, this.settings.highlight.color);
	}

	async saveSettings(): Promise<void> {
		this.pluginData = serialisePluginData(this.pluginData, this.settings);
		// A highlight toggle flipped mid-read takes effect now rather than at the
		// next sentence boundary. Cheap, and it is the only thing that makes the
		// toggles feel connected on an engine with no word events.
		//
		// BEFORE the await, not after, since NRL-58 put a queue behind the write:
		// after it, a mid-read toggle would wait behind an unrelated queued save
		// before the highlight moved, which is exactly the promise above.
		this.refreshHighlightLayers();
		// The queue, not saveData directly. This is the plugin's only saveData
		// call site, so ordering it here orders every persistence path.
		await this.saveQueue.enqueue(this.pluginData);
	}

	getPlayer(): Player {
		return this.player;
	}
}

/**
 * Turn the `auto` weights setting into a concrete choice.
 *
 * Small (q8) wherever int8 is fast: phones, and ARM desktops such as Apple
 * Silicon, where q8 synthesised exactly as fast as q4f16 (measured on an M2
 * with 4 threads: 1.07x real time against 1.1x) and never produced the NaN
 * passages q4f16 does, each of which costs a second synthesis. On other
 * desktops the older measurement stands, q8 about 2.5x slower than q4f16 on a
 * desktop CPU, so they keep Fast.
 */
function resolveWeights(setting: "auto" | WeightsPreference): WeightsPreference {
	if (setting !== "auto") return setting;
	// Not `gpu`, even on a desktop with a GPU: that build is a 326MB download
	// and the engine falls back to the CPU when it is not there, so choosing
	// it automatically would mean silently recommending a download nobody
	// asked for. The settings tab offers it once a GPU is actually detected.
	return Platform.isMobile || cpuIsArm() ? "small" : "fast";
}

/**
 * Whether this desktop runs on ARM. Obsidian's desktop renderer has Electron's
 * `process` global on `window`; read it there so nothing is required and a
 * host without it (mobile) reads as not ARM.
 */
function cpuIsArm(): boolean {
	const proc = (window as unknown as { process?: { arch?: string } }).process;
	return proc?.arch === "arm64";
}

/**
 * The language Obsidian's UI is in, which is what the user reads in.
 *
 * getLanguage() arrived in Obsidian 1.8.7 and the manifest allows 1.8.0, so
 * it is feature-checked; before it, moment's locale follows the app setting.
 * Not navigator.language, which is the OS locale.
 */
export function appLocale(): string {
	try {
		if (typeof getLanguage === "function") {
			const lang = getLanguage();
			if (lang) return lang;
		}
		const fromMoment = moment.locale();
		if (fromMoment) return fromMoment;
	} catch {
		// fall through
	}
	return "en";
}
