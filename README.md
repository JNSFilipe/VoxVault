# VoxVault

Read your notes aloud with an on-device neural voice (Kokoro) and word highlighting. No cloud, no
API keys, no servers, no companion apps, no subscriptions.

VoxVault started as a fork of [Note-Reader-Local](https://github.com/JoshShearer/Note-Reader-Local)
by Josh Shearer. See [Credits](#credits).

## Features

- **On-device neural speech** - Kokoro-82M, run inside Obsidian with ONNX Runtime: on the GPU
  through WebGPU where the host offers a usable adapter, otherwise on the CPU through WASM. The
  plugin downloads the model and voices itself, only when you click Download.
- **Kept audio and Generate audio** - Audio already made is kept and reused, and a whole note (or
  a folder of notes) can be generated ahead of reading, so playback has no pauses while the
  model catches up. See [Kept audio](#kept-audio).
- **Following the text** - The sentence being read and the current word are highlighted, in the
  editor and in Reading view, and the view scrolls along. This works the same on kept audio.
  Reading view highlighting needs a recent WebView (Chrome 105, Safari 17.2); older ones show
  no highlight there.
- **Content exclusions** - Skip code blocks, frontmatter, headings, tables, tags, and your own
  patterns
- **Playback** - Speed (applied instantly, also to kept audio), sentence and paragraph skips,
  sleep timer, look-ahead sizing
- **Reading position memory** - Resume from where you left off

## Privacy and network use

Your notes never leave your device. No telemetry, no crash reporting, no analytics, no
accounts and no API keys. There is no cloud speech engine, and nothing falls back to one.

What the plugin does touch, all of it disclosed here:

- **huggingface.co, only when you click Download.** Kokoro's model weights and voice files are
  fetched from `https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX` when you press
  Download in the Kokoro settings, and never at any other time - not on load, not on first read,
  not when generating audio, not in the background. Expect roughly 92 MB to 326 MB for the
  weights depending on the build you choose, plus about 510 KB per voice. No note text is sent;
  this is a plain file download.
- **Your vault's config folder.** Weights and voices are stored in `<config folder>/local-tts/kokoro`
  and kept audio in `<config folder>/local-tts/audio-cache`. Kept audio files are named by a
  hash; no note text or file name is written there. If your vault is synced as a whole folder
  (iCloud, Syncthing, a git vault), these folders are synced with it.

The speech runtime (ONNX Runtime) is part of the plugin itself: there is no runtime download
and no CDN.

## Installation

To install manually, copy `main.js`, `manifest.json` and `styles.css` into
`<your vault>/.obsidian/plugins/voxvault/`, then restart Obsidian and enable it under
Settings → Community plugins. There is nothing else to install; the ONNX runtime is inside
`main.js`. From a checkout, `npm ci` then `npm run deploy -- "<path to your vault>"` builds and
copies those three files.

Then open the **VoxVault panel** (the waveform icon in the left sidebar, or the **VoxVault: Open
panel** command). Its **Get started** card has one button that downloads the voice model
recommended for your device together with a voice. Trying to read before that opens the panel
for you.

**Obsidian Sync Standard cannot sync this plugin.** `main.js` is over 10 MB, because the ONNX
speech runtime is packed inside it rather than downloaded (plugins may not fetch code at
runtime), and Sync Standard skips files over 5 MB. Install the plugin on each device instead,
or use Sync Plus.

## Usage

1. Open a note.
2. Press **Read** on the panel's **This note** card, click **Read note aloud** in the ribbon, or
   run it from the command palette. Right-click in the editor for **Play from cursor** or **Play
   selection**. No default hotkey ships - bind one under Settings → Hotkeys if you want one.
3. Use the control bar (at the top of the panel, and floating over the note while reading) to
   pause, skip sentences or paragraphs, and change speed.
4. For a long note, press **Generate audio** on the **This note** card first. Its bar shows how
   much of the note's audio is ready.

### Why reading can pause, and what kept audio does about it

Kokoro does not stream: each passage (up to about 450 characters of a paragraph; the first one
of a note is kept under 240 so speech starts sooner) is synthesised completely before it can
play. How long that takes is a matter of computing power. On a desktop CPU the fast build runs
at roughly real time, so the first passage of a read waits several seconds, and at a playback
speed above 1x the model can fall behind and leave gaps between passages. Phones are slower
still (see [Android](#android)).

The plugin synthesises a few passages ahead of the one playing (**Look ahead**), which hides
some of this. Kept audio removes it:

### Kept audio

- **Every passage read is kept** (panel → Model and storage → Keep audio of what is read). Reading
  the same text again with the same voice and model build plays at once.
- **Generate audio** makes a note's audio before you read it: run **Generate audio for the
  current note**, press **Generate audio** on the panel's **This note** card, or right-click a
  note or a folder in the file explorer and choose **Generate audio**. Progress shows in a notice
  with a Stop button, and on the card. You can start reading while it runs; passages both need
  are synthesised once.
- **Edits are handled per passage.** A passage is identified by its spoken text, voice and model
  build, not by its place in the note. After an edit, only the passages whose text changed are
  synthesised again; running Generate audio again makes just those.
- **Highlighting is never stored.** Word and sentence positions are worked out from the note as
  it is when you read it, so they stay right even if the passage moved.
- **Speed is not part of it.** Audio is made at natural speed and the speed setting is applied
  while playing, so kept audio plays at whatever speed you choose.
- **Disk space**: about 2.9 MB per minute of speech. The budget (default 500 MB) is set in
  Settings → Kept audio; when it is full, the passages used longest ago are removed. **Clear**
  deletes all kept audio.

Changing the voice or the model build means different audio, so the kept audio of the old one
is not used (it stays until it is cleared or pushed out by the budget).

## System Requirements

- **Desktop** (Linux, macOS, Windows): Obsidian 1.8.7+ declared in the manifest
- **Android**: Obsidian 1.8.7+ declared in the manifest

These minimums are the plugin's declared floor, not a tested matrix. Desktop has been exercised
on Obsidian 1.13.7 on Linux. Android has been exercised on a Pixel 9 Pro XL running Android 17,
whose WebView (`app.vanium.webview`, Chromium 154) has WebAssembly SIMD and
`DecompressionStream`; the bundle loads there, inflates the runtime, and speaks. Older Android
WebViews remain unmeasured, and the declared floor of 1.8.7 is not a claim that 1.8.7 works.
(1.8.7 is the first release with `App.loadLocalStorage` and `getLanguage`, which the plugin
calls.)

### Android

Obsidian gives Android plugins no route to the phone's own speech engine: it exposes no TTS
facility, its Capacitor bridge has no `TextToSpeech` plugin, and its WebView does not implement
`window.speechSynthesis` (measured on real hardware, `docs/spikes/SPIKE-ANDROID-001.md`).
Kokoro runs inside Obsidian there too, on the CPU. Generating a note's audio ahead (for example
on a desktop, with the vault synced) is the way to read without waiting on a phone.

Kokoro on Android requires a WebView with **WebAssembly SIMD** support. Devices whose WebView
predates roughly 2021, or that ship a vendor-frozen WebView component with no Play Store
updates, do not have it. The bundled ONNX runtime is a SIMD build and there is no non-SIMD
fallback, so on those devices Kokoro will not run and no other engine is available. Test the
engine on your own device before relying on it.

#### Android is CPU-only and single-threaded

Obsidian's Android WebView runs with `crossOriginIsolated === false` and no
`SharedArrayBuffer` at all, so the ONNX runtime cannot use its thread pool and Kokoro falls
back to a single CPU thread no matter what the thread setting says. On the device measured
here, a 2.9-second sentence took 8 to 20 seconds to synthesise, so the model generates audio
several times slower than real time.

This is a property of the host, not a setting you can change: a plugin cannot set the
cross-origin isolation headers that would unlock threads. Playback is still correct, because
the player synthesises ahead of the playhead and the audio element then plays in real time -
you will simply wait longer for the first sentence, and a long note will keep a running
head start rather than speaking instantly. Expect desktop-class speed to be unavailable on
Android, and treat a first-sentence wait of several seconds as normal rather than as a fault.

## Troubleshooting

### "Kokoro model is not installed" or no voices in the list

The model is not downloaded automatically. Open the VoxVault panel and use the **Get started**
card, or pick a build under **Model and storage** and a voice in the **Voice library**. Each
button states the size before you commit to it. Nothing is fetched on load, on prewarm, on first
read or when generating audio.

### Long pauses before or during reading

See [Why reading can pause](#why-reading-can-pause-and-what-kept-audio-does-about-it). Generate
the note's audio ahead of reading it. On a desktop with a GPU, the GPU builds may synthesise much
faster than the CPU builds; **Performance → Run on** in the panel shows what the engine is
running on.

### Plugin not responding

Try reloading Obsidian. If issues persist, check the console (Ctrl+Shift+I on desktop) for error
messages. The plugin also writes a metadata-only diagnostics log (counts and timings, never note
text) to `local-tts-diagnostics.log` at the vault root.

## Settings

Everything is in the **VoxVault panel** in the left sidebar; Obsidian's own settings dialog
points to it. It works the same in a desktop sidebar and on a phone, top to bottom:

- **Control bar** - play, pause, stop, sentence and paragraph skips, speed. While idle, the skip
  buttons move where the next read starts.
- **Get started** - only while something is missing: one button to download the recommended
  model and a voice, or a link to the voice library.
- **This note** - the open note, how much of its audio is ready, **Read**, and **Generate
  audio** (or **Stop generating**), with what the model is running on.
- **Voice** - the voice to read with (downloaded voices only), a speaker button to hear it, the
  **Voice library** (every Kokoro voice: filter by accent, listen, download, remove, tap to use),
  and **Speed** (0.5x - 2x, applied at once, also to generated audio).
- **What gets read** - one switch per kind of content (headings, properties, code, tables, tags,
  bare links, image descriptions, embed names) and your own **Skip patterns**.
- **Highlighting** - follow along on or off, underline the sentence, highlight the word, color.
- **Sleep timer** - stop reading after 5 to 60 minutes, with the time left.
- **Model and storage** - the model builds (tap a downloaded one to use it; Download or remove
  any), whether reads keep their audio, the space for generated audio, how much is kept with a
  **Clear** button, and the space models and voices take.
- **Performance** - run on Automatic, GPU or CPU (with what GPU was found), CPU threads
  (desktop only; phones run one thread), **Prepare ahead** (passages made ahead of the one
  playing), and unloading the model from memory.

### Skip patterns

**Skip patterns** takes any number of regular expressions, each with its own switch. Text in the
note's markdown that matches an enabled pattern is not spoken; the note is not changed. `^` and
`$` match at line ends and matching is case-sensitive. Examples:

- `\[\d{2}:\d{2}(?::\d{2})?\]` - timestamps such as `[01:23:45]`
- `\{\{.*?\}\}` - annotations such as `{{internal}}`
- `^Source:.*$` - a whole `Source:` line

An invalid pattern is flagged in its row and ignored. Patterns run on Obsidian's main thread, so
one that backtracks heavily can freeze Obsidian on a long note.

### Model builds

There are three main weight builds, and the trade-off is not a straight
size-for-quality one:

- **GPU (fp32)** - ~326 MB. Highest quality. On an Apple M2 it made audio at 1.55x real time
  with no silent passages, and kept that speed with Obsidian in the background, where the CPU
  slowed to about 0.15x. The best choice on a desktop with WebGPU; the panel marks it when a
  GPU is found. (The smaller fp16 GPU build was faster but turned about 1 passage in 8 to
  silence on the M2.)
- **Fast (q4f16)** - ~155 MB. Moderate quality, about real-time synthesis on a desktop CPU.
  The automatic choice on Intel and AMD desktops. Some passages come out as silence (NaN) on
  the CPU; the plugin then makes them again with Small, which costs that passage twice the time.
- **Small (q8)** - ~92 MB. The automatic choice on phones and on Apple Silicon and other ARM
  desktops.

Which CPU build is faster depends on the CPU. On an Apple M2 with four threads, q8 ran as fast
as q4f16 (1.07x against 1.1x real time) and produced no silent passage in those runs. An earlier
measurement on a four-thread desktop CPU (model not recorded) had q8 about 2.5x slower than
q4f16, so Intel and AMD desktops keep Fast. On Android q8 has not been measured against q4f16.

On a desktop CPU, **Generate audio** runs two copies of the model side by side, which made
audio about 1.5x faster on the M2 (1.66x real time against 1.1x). The second copy is loaded
only while generating. On a Mac, keep Obsidian in front while generating on the CPU: in the
background it ran about 7x slower.

Whether desktop reliably gets those extra cores is itself not something to assume. On one
real desktop install exercised directly (Obsidian 1.13.7, Flatpak, Linux), the 4-thread WASM
load failed on every attempt - `Uncaught worker error at step loading model on wasm with 4
thread(s)` - and fell back to 1 thread, reproducing identically across a full process restart.
`crossOriginIsolated` was `false` there too; `SharedArrayBuffer` existed as a constructor
(Electron enables it independently of cross-origin isolation), but the threaded runtime still
would not load. A single-threaded run on that machine produced 4,925 ms of audio in about
13,100 ms, roughly 2.7x real time - in the same range as the Android figures above, not the
4-thread "roughly 1x" this section otherwise describes. Whether this is a Flatpak-specific
sandboxing effect or something broader has not been established; it just means the 4-thread
figure above should be read as the best case, not the default, until it is confirmed on more
than one install.

Whichever you pick, the first one you choose is a download you have to approve - anywhere from
~92 MB to ~326 MB, plus a ~510 KB voice file. English (US and UK) only: the phonemizer is
English, and a control to download other languages is deliberately absent rather than
present and broken.

## Architecture

A note's raw markdown is turned into sentences that remember, character by character, where in
the markdown they came from. Sentences of a paragraph are joined into passages, planned from the
top of the note. Each passage is synthesised by Kokoro in a Web Worker (or taken from kept
audio), played through an `<audio>` element, and the word under the playhead is highlighted from
those source offsets. See `CONTEXT.md` for the details and `docs/adr/0042` for why Kokoro is the
only engine.

### Where the ONNX runtime lives

Kokoro needs the ONNX Runtime, which is about 33 MB of WebAssembly. It ships inside the plugin bundle (gzipped, so about 10.6 MB of the 13.6 MB `main.js`) rather than being downloaded on first use. The reason is the Obsidian community plugin submission guidelines, which prohibit a plugin from installing or updating its own dependencies at runtime - a runtime fetched from a release URL is exactly that, however carefully it is verified.

The trade-off is real and worth stating plainly: every install is about 10.6 MB larger for the compressed runtime, even before you download a model. What you get in exchange is that Kokoro works with no download step at all - the bundled files are inflated on load and verified against the publisher's SHA-256 after inflation - there is no URL to fail on a plane or behind a captive portal, and the three files Obsidian installs are the entire install. Model weights are still downloaded on demand, since those are data rather than executable code. Inflation uses `DecompressionStream`, which is verified on desktop Chromium but not on older Android WebViews.

## Credits

VoxVault is built on [Note-Reader-Local](https://github.com/JoshShearer/Note-Reader-Local) by
**Josh Shearer**, released under the MIT License. It started as a fork of that plugin, and much of
its foundation comes from it: the Markdown-to-speech extraction with source offsets, the
sentence and word highlighting, the chunk player, the first Kokoro integration and the test
suite. Josh Shearer is credited
as a contributor to this project, and his copyright notice is kept in `LICENSE`. VoxVault
narrowed it to one on-device engine (Kokoro) and added kept and pre-generated audio, the panel
and Reading view highlighting.

## Contributing

This is a personal project maintained for the Obsidian community. Contributions are welcome via pull request.

## License

The plugin's source code is MIT - see `LICENSE`.

The released `main.js` bundles third-party code: kokoro-js, transformers.js and phonemizer.js
(Apache-2.0), ONNX Runtime (MIT), and eSpeak NG (GPL-3.0-or-later, compiled into phonemizer).
Because of eSpeak NG, the bundled `main.js` as a whole is distributed under GPL-3.0-or-later.
Full notices and license texts are in `THIRD_PARTY_NOTICES.md`, and are also appended to
`main.js` itself.

## Changelog

### 1.0.0

- Renamed to **VoxVault** for the Obsidian community directory, with the plugin id `voxvault`.
  The plugin now lives in `.obsidian/plugins/voxvault/`; an install of the earlier
  `local-tts-reader` folder keeps its settings if `data.json` is moved across. The model, voices
  and kept audio stay where they were (`<config folder>/local-tts/`)
- Requires Obsidian 1.13.0 or later. Obsidian's settings search finds the panel
- Interface wording follows Obsidian's sentence case

### Earlier (as Local TTS Reader)

- Kokoro is now the only engine. Speech Dispatcher, espeak-ng, Web Speech, the Read Me Offline
  bridge and Piper are removed, with automatic engine selection, fallback and the pitch control
  (Kokoro has no pitch). `main.js` no longer runs or requires any system program
- Kept audio: the audio of every passage read is kept, so reading the same text again starts at
  once. Edited passages are synthesised again; untouched ones are reused. Word and sentence
  highlighting work the same on kept audio
- **Generate audio**: make a note's audio ahead of reading it, from the command palette, the
  panel, or the right-click menu of a note or a folder
- A new VoxVault panel: a Get started card, a This note card with how much audio is ready,
  a voice library with samples, and plain sections in place of the engine page and its tables.
  Laid out for phones as well as the sidebar
- Mobile: audio is unlocked inside the tap that starts a read; model downloads stream to disk
  (Obsidian 1.12.3+) instead of being held in memory; audio keys no longer need `crypto.subtle`
- A read that resumes inside a kept passage plays it from the resumed sentence, with no wait
- A read whose first passage is kept no longer waits for the model to load
- Highlighting in Reading view: the sentence is underlined and the word filled in the rendered
  note, the view follows the read, and a spoken image caption outlines the image (ADR 0044)
- The floating control bar has a button that opens the VoxVault panel
- Generate audio runs two copies of the model at once on a desktop CPU, about 1.5x faster on an
  Apple M2
- Small (q8) is the automatic build on Apple Silicon and other ARM desktops, as fast as Fast
  there and free of its silent passages
- On the GPU, fp32 is now preferred over fp16, which produced silent passages on an Apple M2;
  the panel marks fp32 as best when a GPU is found
- A passage too long for the model (a number is read out in words, so a passage of ordinary
  length can be over) is split in two and joined, instead of failing Generate audio with
  "invalid expand shape"
- Kept audio no longer depends on the weights build: audio made on one device or build plays on
  any other with the same voice. Audio kept before this change is made again once

### 0.3.0

- Linux: optional Piper engine that speaks through a Piper HTTP server you run yourself on
  127.0.0.1 (port configurable, default 5011). The plugin contacts it only after you click
  Check connection, choose it, or start a read with it selected. See `companion/piper/README.md`
- Android: Read Me Offline now plays the note itself, so reading keeps going after Obsidian
  leaves the screen. This needs Read Me Offline 1.1.0 or later; an older Read Me shows as
  unavailable until it is updated
- Android: while the Read Me Offline bridge is not connected, Settings shows a link to the app
  on F-Droid and the four pairing steps; the README's Android section gives the same steps
- Android: Settings checks the pairing token itself, so a wrong token shows as rejected instead
  of Connected, and the engine list updates after Check again
- A number written as `#1` or `#2026` is now read aloud; real tags are still skipped
- Many fixes so the spoken text matches what Obsidian displays: comments, callouts, quotes,
  lists, code blocks, raw HTML, footnotes, link reference definitions and frontmatter
- Faster extraction on lines with long runs of brackets or footnote markers

### 0.2.1

- Releases now carry GitHub artifact attestations and generated release notes
- Timers and frame callbacks go through `window`, for popout-window compatibility
- Build no longer depends on `builtin-modules`; dependency list corrected
- README notes that Obsidian Sync Standard cannot sync the plugin

### 0.2.0

- First release submitted to the Obsidian community directory
- Android: speak through the optional Read Me Offline companion app, using the phone's own
  speech engine over an on-device loopback bridge
- Model files are stored under the vault's configured config folder rather than a hardcoded
  `.obsidian`
- Minimum Obsidian version corrected to 1.8.7, the first version with APIs the plugin uses
- Third-party license notices are now included in the release and inside `main.js`

### 0.1.0 (Initial Release)

- Four speech backends - Speech Dispatcher, espeak-ng, Web Speech, and Kokoro - with automatic
  quality-ranked fallback selection. The two Linux backends are built only on Linux desktop;
  availability otherwise depends on the host; see System Requirements
- Word-level highlighting with source offset mapping
- Linux Speech Dispatcher backend (eSpeak NG, Festival, Piper, and other output modules)
- Web Speech backend (macOS, Windows, browsers)
- Kokoro local neural TTS (WebGPU/WASM), with the ONNX runtime bundled in rather than downloaded, in three weight builds
- Markdown processing with configurable exclusions
- Playback speed control
- Voice selection per engine
- Reading position memory

## See Also

- [Obsidian Plugin Documentation](https://docs.obsidian.md/Plugins/Getting+started/Build+a+plugin)
- [Kokoro TTS](https://github.com/hexgrad/kokoro)
- [transformers.js](https://huggingface.co/docs/transformers.js)
