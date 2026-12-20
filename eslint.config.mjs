// Obsidian's own lint rules (eslint-plugin-obsidianmd), the closest public
// approximation of the community directory's automated source review. Errors
// fail CI; warnings are reported but tolerated, each one having a recorded
// reason in the PR that introduced this file (bare-Node testability, worker
// scope, or a deliberately verbatim copy of Obsidian's parser).
import { defineConfig } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";
import { DEFAULT_BRANDS } from "eslint-plugin-obsidianmd/dist/lib/rules/ui/brands.js";
import { DEFAULT_ACRONYMS } from "eslint-plugin-obsidianmd/dist/lib/rules/ui/acronyms.js";

export default defineConfig([
	{ ignores: ["main.js", "node_modules/**", "tests/**", "*.mjs", "*.mts", "docs/**"] },
	...obsidianmd.configs.recommended,
	{
		// The rule's default brand list includes the Cursor editor and has no
		// entry for this plugin's own terms, so "Play from cursor" or
		// "GPU (WebGPU)" were reported as wrongly cased. The editor cursor is
		// not a brand; WebGPU, WASM, TTS and VoxVault keep their casing. A
		// number at the start of a dropdown option ("5 minutes") is not the
		// start of a sentence.
		rules: {
			"obsidianmd/ui/sentence-case": [
				"warn",
				{
					brands: [...DEFAULT_BRANDS.filter((b) => b !== "Cursor"), "VoxVault", "Kokoro", "WebGPU"],
					acronyms: [...DEFAULT_ACRONYMS, "TTS", "WASM"],
					ignoreRegex: ["^\\d+ minutes$"],
				},
			],
		},
	},
	{
		languageOptions: {
			parserOptions: {
				project: "./tsconfig.json",
				tsconfigRootDir: import.meta.dirname,
			},
		},
	},
]);
