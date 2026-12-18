import { build } from "esbuild";
import process from "process";
import { builtinModules } from "node:module";

/**
 * Bundle the test files so node runs plain JS.
 *
 * node's type stripping cannot handle parameter properties or enums, which the
 * source uses freely, so tests go through esbuild like everything else.
 */
const entries = process.argv.slice(2);

if (entries.length === 0) {
	console.error("usage: build-tests.mjs <entry.ts> [...]");
	process.exit(1);
}

await build({
	entryPoints: entries,
	outdir: "tests/.build",
	outExtension: { ".js": ".mjs" },
	bundle: true,
	format: "esm",
	platform: "node",
	target: "es2022",
	packages: "external",
	external: [...builtinModules, ...builtinModules.map((m) => `node:${m}`)],
	logLevel: "warning",
	sourcemap: "inline",
	banner: {
		js:
			// src/ reaches timers and frame callbacks through `window.*` (the
			// community directory's popout-window rule). Bare Node has no
			// `window`, so alias it to the global object: a test that patches
			// `globalThis.requestAnimationFrame` is then seen through `window` too.
			"if (typeof globalThis.window === \"undefined\") globalThis.window = globalThis;",
	},
});
