/**
 * The `bun:loader` builtin of the Bun build that Oh My Pi ships with: what a module loader running on top of Bun's
 * own reads from Bun's loader state. Official Bun has no such module; `bun-loader.ts` binds it and refuses every
 * extension load without it.
 */
declare module "bun:loader" {
	import type { OnLoadResultObject, OnLoadResultSourceCode } from "bun";

	/** The loader capabilities of this build, by name. */
	export const capabilities: readonly (
		| "keyed-load"
		| "load-require"
		| "user-load-hooks"
		| "compile-commonjs"
		| "module-wrapper"
		| "plain-load"
		| "call-site"
		| "resolve-origin"
		| "plain-record"
		| "key-split"
		| "mixed-form"
		| "commonjs-answer"
		| "own-hooks"
	)[];

	/**
	 * A distinct wrapper of `callback`, reusable, that a call forwards to `callback` with the same receiver and arguments,
	 * giving its result or throw. An `onResolve` registration of the wrapper registers `callback` itself, marked: Bun
	 * skips that registration for an import in the own text of a module under a registered key, a {@link requireWithOwner}
	 * request of a live owner, and an import or `require` from one of the plain table's `paths`, and runs it as any other
	 * for every other request. A marked registration leaves the module type of an import as {@link ownHook} says. A
	 * registration of `callback` itself is never marked. Throws a TypeError for a value that is not a function.
	 */
	export function nativeOnlyResolveHook<This, Args extends unknown[], Result>(
		callback: (this: This, ...args: Args) => Result,
	): (this: This, ...args: Args) => Result;

	/**
	 * A distinct wrapper of `callback`, reusable, that a call forwards to `callback` with the same receiver and arguments,
	 * giving its result or throw. An `onLoad` or `onResolve` registration of the wrapper, in any namespace, registers
	 * `callback` itself, marked as a load's own. A marked hook runs as any other for every request its filter matches, the
	 * requests that a load routes included; those skip only {@link nativeOnlyResolveHook} registrations. While user code
	 * holds any registration, Bun's own import compiles a file on the JS thread with the module type of its extension, so
	 * a `.cjs` or `.cts` file with no module syntax runs as CommonJS where with no registration it runs as an ES module; a
	 * key whose load answers null gets the module type that way too. Registrations marked here or by {@link
	 * nativeOnlyResolveHook} do not count, since Bun without the load holds none. A registration of `callback` itself is
	 * never marked. Throws a TypeError for a value that is not a function.
	 */
	export function ownHook<This, Args extends unknown[], Result>(
		callback: (this: This, ...args: Args) => Result,
	): (this: This, ...args: Args) => Result;

	/**
	 * The `require` of `specifier` that `nativeRequire` makes, owned by the load whose table holds the query of
	 * `ownerKey`. Bun runs the user's `onResolve` hooks, then the owner's `table.resolve`, then its own resolution in
	 * its `require` mode, once. A key of a file in a load goes to `loadKey`, whose result, `undefined` included, is
	 * the result; any other result continues as Bun's own `require` does. With no live table holding the query of
	 * `ownerKey`, it is the plain call of `nativeRequire`.
	 */
	export function requireWithOwner(
		ownerKey: string,
		nativeRequire: NodeJS.Require,
		specifier: string,
		loadKey: (resolvedKey: string) => unknown,
		options?: unknown,
	): unknown;

	export type Loader = "js" | "jsx" | "ts" | "tsx";

	/** Bun's settled `onLoad` answer shapes: text with any loader Bun's load takes, or `exports` with loader `object`. */
	export type Contents = OnLoadResultSourceCode | OnLoadResultObject;

	/**
	 * What {@link LoadTable.load} may answer: Bun's own settled `onLoad` answer shapes ({@link Contents}), or, for a key
	 * whose CommonJS body the loader has already run, `{ loader: "commonjs", exports, namespace }`. The key's record then
	 * becomes a CommonJS record whose `module.exports` is `exports`, any value, and whose body Bun does not run: a
	 * `require` of the key gets `exports`. With `namespace`, an import gets an ES namespace of exactly the own enumerable
	 * string names of `namespace`, whose names and values Bun both reads when it makes the module record, as an `object`
	 * answer's `exports` gives them. Bun reads `namespace` once, when it makes an import's record, and never when `load`
	 * answers or at a `require`, so a names object may derive its names on that first read. With no `namespace`, or
	 * `undefined`, an import gets the namespace that Bun's own import of a CommonJS file gives for that `module.exports`:
	 * `default` is `exports`, with the names Bun derives from it. Handed names hold until Bun's own handling replaces the
	 * record's `module.exports`, as `mock.module()` does, or runs a body in it; an import made after that gets the names
	 * Bun derives from `module.exports`. The record is the key's one record, whichever request comes first: a Bun module
	 * object that `require.cache[key]` already holds, one that user code put there or one that a `require` in progress
	 * placed, takes the answer, and `exports` becomes its `module.exports`, as an assignment to `module.exports` does; any
	 * other value there, or none, gets a new module of the key in its place, as Bun's own import of a CommonJS file puts
	 * one there. Only `load` may answer the commonjs shape: an answer of it from a user `onLoad` hook or from the plain
	 * table's `load` is refused as Bun refuses a loader it does not know. A `namespace` that is neither an object nor
	 * `undefined` is refused with a TypeError, and nothing is loaded.
	 */
	export type TableAnswer = Contents | { loader: "commonjs"; exports: unknown; namespace?: Record<string, unknown> };

	/**
	 * Where an import from a module of a load goes: a key of that load, the load's own `node:module` record, or the
	 * key of a module that Bun itself serves, such as `namespace:path` for a module that a `Bun.plugin()` `onLoad` hook
	 * of that namespace serves.
	 */
	export type Resolved = { key: string } | { boundModule: true };

	/**
	 * How the request that a table's `resolve` answers resolves natively: `"require"` for a `require` (an owned
	 * {@link requireWithOwner} request, or a `require` from a plain table path), `"import"` for an import.
	 */
	export type ResolveMode = "require" | "import";

	/**
	 * Where an `import()` is in a text that a load numbered: the text's number, as `load` numbers texts, and the line
	 * and column that a stack trace shows for the frame that calls it, as {@link LoadTable.builtin} is asked.
	 */
	export type ImportSite = { text: number; line: number; column: number };

	/** One load's answers for the modules that Bun runs under its keys: a key is a path, `?` and one of `queries`. */
	export interface LoadTable {
		/** Every query of the load's keys; Bun copies them at `registerLoad`. */
		readonly queries: readonly string[];
		/** The load's own `node:module`: Bun makes one module record of its properties per table. */
		readonly boundModule: Record<string, unknown>;
		/**
		 * Where a request of a load goes: an import in the own text of a module under one of `queries`, or a
		 * {@link requireWithOwner} request of its owner, given the path that the user's `file` `onResolve` hooks
		 * returned (`user`; null when none matched). `specifier` is what the importing text wrote; for an `import()`
		 * with no `site`, or of a computed specifier, it is the string the call passed. `referrer` is the importing
		 * module's plain path, or the base of the owned `require`; `type` is an import's `type` attribute and `mode` the
		 * request's own. `site` is the {@link ImportSite} of an `import()` whose calling frame runs a text of the
		 * importing module that this load numbered; null for a static import, a `require` and any other `import()`.
		 * Bun can place a call at a string or a comment before its `import` keyword that itself holds text such as
		 * `import (//`. Null is Bun's own resolution.
		 */
		resolve(
			specifier: string,
			referrer: string,
			type: string | null,
			user: string | null,
			mode: ResolveMode,
			site: ImportSite | null,
		): Resolved | null;
		/**
		 * What Bun loads for `key`, given the settled decision of the user's `file` hooks for the key's plain path,
		 * unchanged (`user`; null when none matched). Null reads the key's plain path. `text` is the number Bun gives the
		 * text this call settles, counted from 1 per key.
		 */
		load(key: string, user: Contents | null, text: number): TableAnswer | null;
		/** The `require` of the module that runs under `key`. */
		require(key: string): NodeJS.Require;
		/** Bun is about to compile `source` under `key`, numbered `text` as `load` numbers texts. */
		compiled(
			key: string,
			text: number,
			source: string,
			...reach: [by: "compile"] | [by: "import" | "require", loader: Loader]
		): void;
		/** The key of a plain path in this load's graph, or null outside it. */
		keyOf(path: string): string | null;
		/**
		 * Whether this load owns the `process.getBuiltinModule` call at `line`:`column` of text number `text` of `key`,
		 * where `line` and `column` are the ones a stack trace shows for the calling frame.
		 */
		builtin(key: string, text: number, line: number, column: number): boolean;
	}

	/** Bun answers through `table` for each module whose key's query is one of `table.queries`; returns its drop. */
	export function registerLoad(table: LoadTable): () => void;

	/** For text number `text` of `key`, the text Bun runs and the stack-trace position of each of its positions. */
	export function runText(
		key: string,
		text: number,
	): { text: string; position(line: number, column: number): { line: number; column: number } } | null;

	/** The host copy of a host-served package, in the form of {@link Resolved}'s `{ key }`. */
	export type HostCopy = { key: string };

	/** A realm's one table for plain paths. */
	export interface PlainTable {
		/** Exactly the plain paths Bun asks about; Bun copies them at `setPlainTable`. */
		readonly paths: ReadonlySet<string>;
		/**
		 * The record that an import or `require` of one of `paths` binds, asked after the user's `file` `onResolve`
		 * hooks and before any `onLoad` hook: a key, whose record Bun binds for both modes and makes through the key's
		 * table when it does not exist yet; null continues Bun's own load of the path. `mode` is the request's own and
		 * `type` an import's `type` attribute. A table without `record` leaves every reach to `load`.
		 */
		record?(path: string, mode: ResolveMode, type: string | null): { key: string } | null;
		/** What Bun loads for one of `paths`, given the settled decision of the user's `file` hooks, unchanged. */
		load(path: string, user: Contents | null): Contents | null;
		/**
		 * Where an import or `require` goes whose effective referrer is one of `paths`, after the user's `file`
		 * `onResolve` hooks; `mode` is the request's own.
		 */
		resolve(
			specifier: string,
			referrer: string,
			type: string | null,
			user: string | null,
			mode: ResolveMode,
		): HostCopy | null;
	}

	/** Installs `table` as the realm's plain table in place of the one before; returns its drop. */
	export function setPlainTable(table: PlainTable): () => void;

	export type BunLoaderName =
		| Loader
		| "json"
		| "jsonc"
		| "toml"
		| "yaml"
		| "json5"
		| "md"
		| "xml"
		| "text"
		| "file"
		| "napi"
		| "wasm"
		| "css"
		| "html"
		| "base64"
		| "dataurl"
		| "bunsh"
		| "sqlite"
		| "sqlite_embedded";

	/** What Bun's own `require` of the plain path `path` does next, from Bun's own state. */
	export function requireStep(
		path: string,
	):
		| { decision: Contents }
		| { handler: (module: NodeJS.Module, filename: string) => unknown }
		| { loader: BunLoaderName };

	/** Bun's own `require` of the key's plain path, served under `key` from the step `requireStep` gave. */
	export function requireUnderKey(
		key: string,
		step: { decision: Contents; loader?: never } | { loader: BunLoaderName; decision?: never },
	): unknown;

	/** Bun's own compile of one CommonJS file, under `key`, wrapped as Bun's own loading wraps it. */
	export function compileCommonJS(request: {
		key: string;
		source: string;
		loader: Loader | null;
		reach: "require" | "import";
		wrapper: readonly [start: string, end: string] | null;
	}): { fn: (...args: unknown[]) => unknown; argumentCount: 5 | 6; text: number | null };

	/** Bun's own module record for the key's plain path, bound to the live load that holds the key's query. */
	export function makeModuleRecord(key: string, parent: NodeJS.Module | null): NodeJS.Module;

	/** The strings user code assigned to `Module.wrapper`, or null while no assignment has overridden Bun's pair. */
	export function moduleWrapper(): readonly [start: string, end: string] | null;
}
