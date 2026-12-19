# 0042. Kokoro only, with kept audio

- Status: accepted
- Date: 2026-12-18
- Supersedes: 0010 (automatic engine selection), 0015 and 0016 (speech-dispatcher),
  0033 (lazy `child_process`), 0036 and 0037 (Read Me Offline bridge), 0040 (Piper)

## Context

The plugin had six engines: Kokoro, espeak-ng, speech-dispatcher, Web Speech, the Read Me
Offline bridge and a user-run Piper server, with automatic ranking and fallback between them.
The owner wants one thing: on-device neural speech that the plugin downloads itself, with no
API, account, companion app or server. Kokoro is the only engine that meets that on every
platform.

The owner also reported long silences before reading starts and between passages. The
diagnostics log on their Mac (Apple GPU, metal-3) shows why, as metadata only:

- With the `fast` (q4f16) weights the engine ran on the CPU (WASM, four threads), because no
  GPU-loadable weights were downloaded. Passages of about 20 seconds of audio arrived every 10
  to 15 seconds, while the owner listens at 1.35x.
- Roughly one passage in four came back as all-NaN samples, was thrown away, and was
  synthesised again with the q8 fallback build. Each of those costs two syntheses.
- A read waits for the whole first passage (up to 240 characters) before any sound, because
  Kokoro returns finished audio rather than a stream.

Computing power is the limit. Nothing in the plugin can make a slow synthesis fast, but the
work can be done before it is needed.

## Decision

1. **Kokoro is the only engine.** The other five engines, automatic selection, fallback, the
   capability and affordance layer, pitch (Kokoro has none), the offline-voice preference and
   the Linux subprocess runner are removed. `main.js` now requires no Node builtin at all.
   Settings of removed engines in `data.json` are left untouched as unknown keys
   (non-negotiable 10).

2. **Kept audio.** `CachedEngine` (`src/audio/audioCache.ts`) wraps Kokoro and keeps the WAV of
   every passage it synthesises in `<configDir>/local-tts/audio-cache/`, one file per passage,
   named by a SHA-256 of the voice, the weights build and the passage's spoken text (ADR 0043
   later dropped the weights build from the key). A passage
   is found by its text, not by note or position, so an edit re-synthesises only the passages
   it changed. Only audio is kept; the file name is a hash, and no note text or path is written.
   The cache has a size budget (default 500 MB) and drops the passages used longest ago.

3. **Highlighting is rebuilt, never stored.** A kept passage returns its audio with a word
   timeline built from the chunk being read now (`timedResult`), so its raw-markdown offsets
   are the note's current ones even when the passage moved (non-negotiable 8). Kept audio is
   rendered at natural speed, so it is valid at any playback rate (non-negotiable 9).

4. **Passages are planned from the top.** `planUnits` splits a note into passages from its
   first sentence, whichever sentence a read starts at. A read that resumes inside a kept
   passage plays that passage from the sentence's first word (`seekFor`) instead of
   synthesising a new one; without kept audio it synthesises a short passage from that
   sentence, as before, and is back on the plan after it.

5. **"Generate audio".** A command, a settings button and the file menu of a note or folder
   synthesise every planned passage of the note ahead of reading (`src/audio/pregenerate.ts`).
   It always keeps what it makes. A read during generation shares any passage both ask for.

## Consequences

- A fully generated note plays with no synthesis wait, and does not wait for the model to
  load when its first passage is kept.
- Kept audio lives in the vault's configuration folder. A vault synced as a whole folder
  (iCloud, Syncthing) syncs it too, at about 2.9 MB per minute of speech.
- The NaN-and-retry cost described above is not fixed. It is moved out of the listening time
  when audio is generated ahead. Downloading a GPU build may avoid it; that is not measured.
- Unverified at the time of writing: generation and kept-audio playback in a running Obsidian.
  The bare-Node suites drive the cache, the plan and the player against fakes only.
