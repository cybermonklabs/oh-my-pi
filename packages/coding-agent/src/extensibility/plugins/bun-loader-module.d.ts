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
		| "owned-load"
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

	/** A call-scoped operation selector. A successful selection cannot be replaced; a throw permits reselection without rollback. */
	export interface OwnedLoad {
		require(): unknown;
		/**
		 * Uses the key's record with this request's parent and arguments. With no live table for its query, gives
		 * this request's native `require` of the key as a second operation: reads the parent's filename again, then
		 * options.paths, resolves the key with the onResolve hooks, then loads it; no step is read.
		 */
		requireUnderKey(key: string, step: OwnedStep | ((type: string | undefined, referrer: string) => OwnedStep)): unknown;
		cachedCommonJS(module: NodeJS.Module, evaluate?: () => void): unknown;
		noChild(): void;
	}

	export type OwnedStep =
		| { decision: unknown; loader?: never; handler?: never; evaluate?: never }
		| { loader: string; evaluate?: (module: NodeJS.Module) => () => void; decision?: never; handler?: never }
		| { handler: (this: NodeJS.Module, module: NodeJS.Module, filename: string) => unknown; decision?: never; loader?: never; evaluate?: never };

	/**
	 * Resolves once through the owner's table and gives a file key to `loadKey`.
	 * Caller paths, including an empty array, resolve the written request before the table's file key is admitted.
	 * A failure is native's error. Another resolved file uses the load's keyOf answer, or native require outside its graph.
	 * Selected operations apply child effects at their native point, without replay or rollback on a later throw.
	 * Without a selection, only the exact marked module made or reused by Bun's cache writer supplies a default child.
	 * The selector closes on callback exit. Fresh owned fills remove the requested key on failure; supplied records do not.
	 */
	export function requireWithOwner(
		ownerKey: string,
		nativeRequire: NodeJS.Require,
		specifier: string,
		loadKey: (resolvedKey: string, load: OwnedLoad) => unknown,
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
	 * Bun derives from `module.exports`. A require's own binder takes the answer immediately.
	 * Other requests choose at record making: a cached module takes matching exports; a different cached module stays
	 * untouched and the answer gets a separate record; with no cached module the new record is published.
	 * A qualifying take for an import's exact captured JavaScript entry selects the deferred cache bridge instead,
	 * even when the cache is empty; an empty bridge yields no fabricated module.
	 * Only a load table may answer this shape. An invalid `namespace` is refused before loading.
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
		 * A key or its plain path already registered by build.module or mock.module keeps that virtual module
		 * unless the load already made the key; the virtual answer makes no load key, and keyOf cannot claim it later.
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
		/**
		 * The `require` of the module that runs under `key`. For a keyed CommonJS body Bun passes the body's module as
		 * `module`; an answer built on {@link nativeRequireOf}`(module)` resolves from the module's `filename` at each
		 * call, whatever value user code assigns.
		 */
		require(key: string, module?: NodeJS.Module): NodeJS.Require;
		/** Bun is about to compile `source` under `key`, numbered `text` as `load` numbers texts. */
		compiled(
			key: string,
			text: number,
			source: string,
			...reach: [by: "compile"] | [by: "import" | "require", loader: Loader]
		): void;
		/**
		 * The key of a plain path in this load's graph, or null outside it.
		 * Caller paths that select another file use this answer to keep that graph file's existing record.
		 */
		keyOf(path: string): string | null;
		/**
		 * Whether this load owns the `process.getBuiltinModule` call at `line`:`column` of text number `text` of `key`,
		 * where `line` and `column` are the ones a stack trace shows for the calling frame.
		 */
		builtin(key: string, text: number, line: number, column: number): boolean;
	}

	/**
	 * Bun answers through table for each module whose key's query is one of table.queries; returns its drop.
	 * A table answer already served by a registered virtual module makes no load key, and keyOf cannot claim it later.
	 * A key the load already made keeps its record despite later virtual registration, also after the table is dropped.
	 */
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
		type?: string,
		referrer?: string,
	):
		| { decision: Contents }
		| { handler: (module: NodeJS.Module, filename: string) => unknown }
		| { loader: BunLoaderName };

	/**
	 * Bun's own require of the key's plain path, served under key from the step requireStep gave.
	 * Without a live table holding the key's query, gives native `require` of the key, with its own resolution and
	 * `onResolve` call, and reads no step.
	 */
	export function requireUnderKey(
		key: string,
		step: { decision: Contents; loader?: never } | { loader: BunLoaderName; decision?: never },
	): unknown;

	/**
	 * Bun's own compile of one CommonJS file, under `key`, wrapped as Bun's own loading wraps it, whatever module type
	 * Bun's resolver gives the key's plain path. Text that Bun gives an ES module both under the CommonJS type and with
	 * no type, such as text with an `export` or `import` statement, a top-level `await` or `import.meta` alone, throws a
	 * TypeError.
	 */
	export function compileCommonJS(request: {
		key: string;
		source: string;
		loader: Loader | null;
		reach: "require" | "import";
		wrapper: readonly [start: string, end: string] | null;
	}): { fn: (...args: unknown[]) => unknown; argumentCount: 5 | 6; text: number | null };

	/** Bun's own module record for the key's plain path, bound to the live load that holds the key's query. */
	export function makeModuleRecord(key: string, parent: NodeJS.Module | null): NodeJS.Module;

	/**
	 * Bun's own `require` of a CommonJS module object, as Bun gives it to a body that no table serves: it resolves from
	 * the module's `filename` at each call, whatever value user code assigns, and so do its `resolve` and
	 * `resolve.paths`. It is not put on the module. {@link requireWithOwner} takes it as the module's own `require`, with
	 * the module as the parent. Throws a TypeError for a value that is not a CommonJS module object.
	 */
	export function nativeRequireOf(module: NodeJS.Module): NodeJS.Require;

	/**
	 * A CommonJS module object as Bun makes one for a key of a live load: `module.id` is the key, and `module.filename`
	 * shows the key's path, without its query, until user code assigns it. It is not loaded, not in `require.cache` and
	 * bound to no load. `module.parent` is `parent`, or undefined when it is omitted. A `parent` that is a CommonJS
	 * module gives it that module's `Bun.ModuleGraph`; with no such `parent` it has none, also when it is made inside
	 * `graph.run()`. Throws a TypeError for a key that no live load holds.
	 */
	export function makeModuleOfKey(key: string, parent?: NodeJS.Module): NodeJS.Module;

	/** The strings user code assigned to `Module.wrapper`, or null while no assignment has overridden Bun's pair. */
	export function moduleWrapper(): readonly [start: string, end: string] | null;
}
