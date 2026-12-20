# 0045. VoxVault, for the community directory

- Status: accepted
- Date: 2026-12-20

## Context

The owner wants the plugin listed in the Obsidian community directory. The directory's
developer policies (read 2026-12-20 from `obsidianmd/obsidian-developer-docs`, "Developer
policies" and "Submission requirements for plugins") require, among others: a LICENSE, README
disclosure of network use, no client-side telemetry, an `id` unique across published plugins,
a short description ending with a period, an appropriate `minAppVersion`, and for forks the
original author's public written approval with the original author credited as a contributor.

This plugin started as a fork of Josh Shearer's Note-Reader-Local (MIT), which is not listed in
the directory. Its manifest still named him as author and used his plugin's name and id.

## Decision

1. **Name VoxVault, id `voxvault`, author JNSFilipe, version 1.0.0.** The id moves the install
   folder to `.obsidian/plugins/voxvault/`. Storage under `<config folder>/local-tts/` (model,
   voices, kept audio), CSS class names and view types keep their old names: they are internal,
   and renaming the storage would orphan hundreds of megabytes of downloads.
2. **Credit.** README has a Credits section naming Josh Shearer and what VoxVault inherits from
   Note-Reader-Local; `LICENSE` keeps his copyright line beside the new one. Approval for the
   directory listing is asked for publicly on his repository.
3. **`minAppVersion` 1.13.0.** It allows `ButtonComponent.setDestructive`, drops the deprecated
   slider `setDynamicTooltip`, and lets the settings tab be a declarative
   `getSettingDefinitions` entry that Obsidian's settings search finds.
4. **Lint.** The sentence-case rule is configured with the plugin's terms (WebGPU, WASM, TTS,
   VoxVault, Kokoro) and without the default "Cursor" brand, which flagged the editor cursor.
   Two warnings are left on purpose: the parser copy (`obsidianBlocks.ts`, verbatim) and the
   model download's `fetch`, which streams to disk where `requestUrl` cannot.

## Consequences

- Obsidian before 1.13.0 can no longer install new versions.
- The owner's existing install was moved to the new folder with its `data.json`.
- Commands are now prefixed `voxvault:`, so hotkeys bound to the old commands need binding again.
