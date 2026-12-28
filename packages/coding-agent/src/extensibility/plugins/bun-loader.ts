// oxlint-disable-next-line typescript/triple-slash-reference -- bun:loader exists only in Oh My Pi's Bun build.
/// <reference path="./bun-loader-module.d.ts" />

/**
 * The extension loader's one binding of `bun:loader`, the builtin of Oh My Pi's own Bun build that serves an
 * extension load's modules from the load's tables.
 */
import type * as BunLoader from "bun:loader";

export type { Contents, ImportSite, Loader, LoadTable, OwnedLoad, OwnedStep, Resolved, ResolveMode, TableAnswer } from "bun:loader";

/** Every capability of `bun:loader` that the extension loader needs. */
const REQUIRED_CAPABILITIES = [
	"keyed-load",
	"load-require",
	"user-load-hooks",
	"compile-commonjs",
	"module-wrapper",
	"plain-load",
	"call-site",
	"owned-load",
	"plain-record",
	"key-split",
	"mixed-form",
	"commonjs-answer",
	"own-hooks",
] as const;

// Official Bun's bundler refuses a literal specifier of a builtin it does not have, so a bundle built by official Bun
// builds, and its loads are refused at run time.
const BUN_LOADER_SPECIFIER = ["bun", "loader"].join(":");

function bind(): { readonly api: typeof BunLoader | null; readonly missing: readonly string[] } {
	let api: typeof BunLoader;
	try {
		api = require(BUN_LOADER_SPECIFIER) as typeof BunLoader;
	} catch {
		return { api: null, missing: REQUIRED_CAPABILITIES };
	}
	// The capability string alone does not show runText, which a build can lack while advertising call-site.
	const missing = REQUIRED_CAPABILITIES.filter(
		capability =>
			!api.capabilities.includes(capability) || (capability === "call-site" && typeof api.runText !== "function"),
	);
	return { api: missing.length === 0 ? api : null, missing };
}

const bound = bind();

/**
 * Whether the bound `bun:loader` passes a keyed CommonJS body's module to `table.require` and has `nativeRequireOf` and
 * `makeModuleOfKey`. They stay out of {@link REQUIRED_CAPABILITIES}: a build without them still loads every extension,
 * and each body's `require` keeps the base it has there.
 */
export const hasModuleRequire: boolean =
	typeof bound.api?.nativeRequireOf === "function" && typeof bound.api.makeModuleOfKey === "function";

/**
 * The bound `bun:loader`. On a Bun build without it, or without a capability the loader needs, it throws an error
 * that names each missing capability: every extension load starts here, so every load is refused there.
 */
export function bunLoader(): typeof BunLoader {
	if (bound.api) return bound.api;
	throw new Error(
		`Extensions load only on Oh My Pi's Bun build: this Bun (${Bun.version}, ${Bun.revision}) lacks the bun:loader capabilities ${bound.missing.join(", ")}`,
	);
}

/**
 * `callback` as one of the loader's own `onResolve` callbacks, which Bun skips for a request that a load's table or
 * the plain table routes. Without `bun:loader` no load runs, so the callback keeps answering every request.
 */
export function nativeOnlyResolveHook<This, Args extends unknown[], Result>(
	callback: (this: This, ...args: Args) => Result,
): (this: This, ...args: Args) => Result {
	return bound.api ? bound.api.nativeOnlyResolveHook(callback) : callback;
}

/**
 * `callback` as one of the loader's own `onLoad` or `onResolve` callbacks, which Bun runs for every request that it
 * matches but does not count as a registration that user code holds, so that a `.cjs` file with no module syntax that
 * host code imports stays the ES module it is without the loader. On a Bun without `bun:loader`, or whose `bun:loader`
 * lacks a capability the loader needs, no load runs and the callback stays unmarked.
 */
export function ownHook<This, Args extends unknown[], Result>(
	callback: (this: This, ...args: Args) => Result,
): (this: This, ...args: Args) => Result {
	return bound.api ? bound.api.ownHook(callback) : callback;
}
