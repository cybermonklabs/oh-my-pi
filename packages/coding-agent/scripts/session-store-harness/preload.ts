/**
 * `bun --preload` script that counts the session store's in-memory calls in
 * one Oh My Pi process, the same way at every build:
 *
 * - A Bun plugin appends a few lines to three modules of the measured tree as
 *   they load (`session-storage.ts`, `indexed-session-storage.ts`,
 *   `sql-session-storage.ts`), which hand their classes and per-key helpers
 *   to the counters below. Nothing else in the tree changes.
 * - Every prototype method of `IndexedSessionStorage` and of the SQL backend
 *   class is counted by name; `refresh` apart with and without a scope
 *   argument; the backend's `loadIndex` with no argument is a whole-table
 *   load (any other `load*` call, or one with an argument, is a scoped load).
 * - Each `listFilesSync`, `listDirsSync` and `listAllSync` call is recorded
 *   with its directory, its pattern, the index keys it visited and how many
 *   paths it returned. The keys a listing visits are what the iterators of
 *   every `Map` and `Set` give while the listing call is open (`keys`,
 *   `values`, `entries`, `[Symbol.iterator]`, `forEach`), less the items of
 *   collections the listing itself fills (a collection empty at its first
 *   `set` or `add` in the listing: its own results), whatever code of the
 *   build walks them; a collection that held items before the listing wrote
 *   it keeps its walk. As a cross-check, the per-key
 *   helpers the listings of this code base call (`childKeyName`,
 *   `childDirNames`) count their keys apart (`keysVisitedByHelpers`), and a
 *   build may report its own through `visitKeys(n)`, which counts there too.
 * - `existsSync`, `statSync` and the backend's reads are counted by the
 *   directory of their path.
 *
 * A subagent runs in this same process, so its store calls are counted with
 * the parent's. At exit the counters are written to
 * `$OMP_STORE_HARNESS_OUT/counters-<pid>.json`. When `$OMP_STORE_HARNESS_MOCK_URL`
 * names the mock provider, a wrapper of `fetch` copies the counters once, as
 * the first chat-completions request to it leaves (`beforeTurn` in the dump):
 * the moment the proxy and the server log split at, seen from the child, so
 * each count splits into up to the turn and during it.
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** One listing call as the counters record it. */
export interface ListingRecord {
	method: "listFilesSync" | "listDirsSync" | "listAllSync";
	dir?: string;
	pattern?: string;
	/** Items the Map and Set iterators gave while the call was open, its own results' collections left out. */
	keysVisited: number;
	/** Keys the per-key helpers counted (`childKeyName`, `childDirNames`, `visitKeys`; `listAllSync` its results). */
	keysVisitedByHelpers: number;
	results: number;
}

/** What a process writes at exit. */
export interface CounterDump {
	pid: number;
	argv: string[];
	startedAt: number;
	exitedAt: number;
	maxRssKb: number;
	instrumented: string[];
	methodCalls: Record<string, number>;
	refresh: { unscoped: number; scoped: number; scopes: Record<string, number> };
	wholeLoads: number;
	wholeLoadRows: number;
	scopedLoads: number;
	scopedLoadRows: number;
	scopedLoadArgs: Record<string, number>;
	listings: ListingRecord[];
	listingsDropped: number;
	keyVisits: number;
	keyVisitsByHelpers: number;
	keyVisitsByHelpersOutsideListings: number;
	existsByDir: Record<string, number>;
	statByDir: Record<string, number>;
	readsByMethodAndDir: Record<string, Record<string, number>>;
	/** `refresh` and `load*` calls by where in the tree they came from (`function@file:line`, innermost first). */
	callers: Record<string, number>;
	/**
	 * The hooks the preload installed, by name: each class it found
	 * (`IndexedSessionStorage`, `SqlSessionStorageBackend`), each method of it
	 * a count reads (`<class>.<method>`), and each per-key helper. A count whose
	 * hook is missing is "not measured".
	 */
	hooks: Record<string, true>;
	/** The counters as they stood when the first chat request left; absent when none did. */
	beforeTurn?: CounterDump;
}

/** Most listings kept one by one; later ones are only counted. */
const MAX_LISTINGS = 5000;
/** The backend methods whose first argument is the path of a session file they read. */
const BACKEND_READS: Record<string, true> = { readFull: true, readSlices: true, readFrom: true, readChunks: true };

type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;

function bump(map: Record<string, number>, key: string, by = 1): void {
	map[key] = (map[key] ?? 0) + by;
}

/** Describe a scope argument for the counters: a path as it is, anything else as JSON. */
function describeArg(value: unknown): string {
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

/** Where in the measured tree a call came from: up to four frames of its stack, this file's left out. */
function callSite(): string {
	const frames: string[] = [];
	for (const line of (new Error().stack ?? "").split("\n").slice(1)) {
		if (line.includes(import.meta.path)) continue;
		const match = /at (?:async )?(?:(\S+) \()?.*?([^/\\(]+\.ts):(\d+)/.exec(line);
		if (!match) continue;
		frames.push(`${match[1] ?? "<anonymous>"}@${match[2]}:${match[3]}`);
		if (frames.length === 4) break;
	}
	return frames.join(" < ");
}

/** A listing call open now: the collections it iterated, how many items each gave, and those it filled itself. */
interface ListingFrame {
	collections: object[];
	yields: WeakMap<object, number>;
	/** Collections written in this frame, at their first write. */
	firstWrites: WeakSet<object>;
	/** Collections that were empty at their first write in this frame: the listing's own results. */
	own: WeakSet<object>;
}

const frames: ListingFrame[] = [];

function yielded(frame: ListingFrame, collection: object, n: number): void {
	const before = frame.yields.get(collection);
	if (before === undefined) frame.collections.push(collection);
	frame.yields.set(collection, (before ?? 0) + n);
}

/** `%IteratorPrototype%`, so a counting iterator has the iterator helpers (`filter`, `map`, `toArray`, …). */
const ITERATOR_PROTOTYPE = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())) as object;

/** `inner`, counting each item it gives toward `collection` in `frame`: a real Iterator, as `inner` is. */
function countingIterator(
	frame: ListingFrame,
	collection: object,
	inner: Iterator<unknown>,
): IterableIterator<unknown> {
	const iterator = Object.create(ITERATOR_PROTOTYPE) as IterableIterator<unknown>;
	Object.defineProperty(iterator, "next", {
		configurable: true,
		writable: true,
		value: (...args: [] | [unknown]) => {
			const step = inner.next(...args);
			if (!step.done) yielded(frame, collection, 1);
			return step;
		},
	});
	if (inner.return) {
		const close = inner.return.bind(inner);
		Object.defineProperty(iterator, "return", { configurable: true, writable: true, value: close });
	}
	return iterator;
}

/**
 * Count, while a listing is open, the items every Map and Set gives and the
 * collections that are written. Outside a listing each method only calls
 * the original.
 */
function patchCollections(): void {
	const define = (proto: object, name: PropertyKey, value: unknown) =>
		Object.defineProperty(proto, name, { configurable: true, writable: true, enumerable: false, value });
	for (const proto of [Map.prototype, Set.prototype] as unknown as Array<Record<PropertyKey, unknown>>) {
		for (const name of ["keys", "values", "entries", Symbol.iterator] as PropertyKey[]) {
			const original = proto[name] as (this: object) => Iterator<unknown>;
			define(proto, name, function (this: object) {
				const iterator = original.call(this);
				const frame = frames.at(-1);
				return frame ? countingIterator(frame, this, iterator) : iterator;
			});
		}
		const forEach = proto.forEach as (this: object, callback: AnyFunction, thisArg?: unknown) => void;
		define(proto, "forEach", function (this: object, callback: AnyFunction, thisArg?: unknown) {
			const frame = frames.at(-1);
			if (!frame) return forEach.call(this, callback, thisArg);
			const collection = this;
			return forEach.call(
				this,
				function (this: unknown, ...args: unknown[]) {
					yielded(frame, collection, 1);
					return callback.apply(this, args);
				},
				thisArg,
			);
		});
	}
	for (const [proto, name] of [
		[Map.prototype, "set"],
		[Set.prototype, "add"],
	] as const) {
		const original = (proto as unknown as Record<string, AnyFunction>)[name];
		define(proto, name, function (this: object & { size: number }, ...args: unknown[]) {
			const frame = frames.at(-1);
			if (frame && !frame.firstWrites.has(this)) {
				frame.firstWrites.add(this);
				if (this.size === 0) frame.own.add(this);
			}
			return original.apply(this, args);
		});
	}
}

class StoreCounters {
	readonly startedAt = Date.now();
	readonly instrumented: string[] = [];
	readonly methodCalls: Record<string, number> = {};
	readonly refresh = { unscoped: 0, scoped: 0, scopes: {} as Record<string, number> };
	wholeLoads = 0;
	wholeLoadRows = 0;
	scopedLoads = 0;
	scopedLoadRows = 0;
	readonly scopedLoadArgs: Record<string, number> = {};
	readonly listings: ListingRecord[] = [];
	listingsDropped = 0;
	keyVisits = 0;
	keyVisitsByHelpers = 0;
	keyVisitsByHelpersOutsideListings = 0;
	readonly existsByDir: Record<string, number> = {};
	readonly statByDir: Record<string, number> = {};
	readonly readsByMethodAndDir: Record<string, Record<string, number>> = {};
	readonly callers: Record<string, number> = {};
	readonly hooks: Record<string, true> = {};
	readonly #open: ListingRecord[] = [];

	/** Count `n` index keys visited by the per-key helpers (or a build's own report), in the listing that runs now. */
	visitKeys(n = 1): void {
		this.keyVisitsByHelpers += n;
		const listing = this.#open.at(-1);
		if (listing) listing.keysVisitedByHelpers += n;
		else this.keyVisitsByHelpersOutsideListings += n;
	}

	/** `keys`, counting each key as it is iterated. */
	*countKeys(keys: Iterable<string>): Generator<string> {
		for (const key of keys) {
			this.visitKeys(1);
			yield key;
		}
	}

	#listing<T extends unknown[]>(record: ListingRecord, run: () => T, visitsAll: boolean): T {
		const frame: ListingFrame = {
			collections: [],
			yields: new WeakMap(),
			firstWrites: new WeakSet(),
			own: new WeakSet(),
		};
		frames.push(frame);
		this.#open.push(record);
		try {
			const out = run();
			record.results = out.length;
			if (visitsAll) this.visitKeys(out.length);
			return out;
		} finally {
			frames.pop();
			this.#open.pop();
			for (const collection of frame.collections) {
				if (!frame.own.has(collection)) record.keysVisited += frame.yields.get(collection) ?? 0;
			}
			this.keyVisits += record.keysVisited;
			if (this.listings.length < MAX_LISTINGS) this.listings.push(record);
			else this.listingsDropped++;
		}
	}

	#wrapAll(
		proto: Record<string, unknown>,
		label: string,
		special: Record<string, (original: AnyFunction) => AnyFunction>,
	): void {
		for (const name of Object.getOwnPropertyNames(proto)) {
			if (name === "constructor") continue;
			const descriptor = Object.getOwnPropertyDescriptor(proto, name);
			if (!descriptor || typeof descriptor.value !== "function") continue;
			const original = descriptor.value as AnyFunction;
			const inner = special[name]?.(original) ?? original;
			if (special[name]) this.hooks[`${label}.${name}`] = true;
			const key = `${label}.${name}`;
			const counters = this.methodCalls;
			Object.defineProperty(proto, name, {
				...descriptor,
				value: function (this: unknown, ...args: unknown[]) {
					bump(counters, key);
					return inner.apply(this, args);
				},
			});
		}
		this.instrumented.push(label);
		this.hooks[label] = true;
	}

	/** Called from the end of `indexed-session-storage.ts` with its class. */
	instrumentIndexed(cls: { prototype: Record<string, unknown> }): void {
		this.#wrapAll(cls.prototype, "IndexedSessionStorage", {
			refresh: original =>
				function (this: unknown, ...args: unknown[]) {
					if (args.length > 0 && args[0] !== undefined) {
						counters.refresh.scoped++;
						bump(counters.refresh.scopes, describeArg(args[0]));
					} else counters.refresh.unscoped++;
					bump(counters.callers, `refresh ← ${callSite()}`);
					return original.apply(this, args);
				},
			listFilesSync: original =>
				function (this: unknown, ...args: unknown[]) {
					const record: ListingRecord = {
						method: "listFilesSync",
						dir: String(args[0]),
						pattern: String(args[1]),
						keysVisited: 0,
						keysVisitedByHelpers: 0,
						results: 0,
					};
					return counters.#listing(record, () => original.apply(this, args) as unknown[], false);
				},
			listDirsSync: original =>
				function (this: unknown, ...args: unknown[]) {
					const record: ListingRecord = {
						method: "listDirsSync",
						dir: String(args[0]),
						keysVisited: 0,
						keysVisitedByHelpers: 0,
						results: 0,
					};
					return counters.#listing(record, () => original.apply(this, args) as unknown[], false);
				},
			listAllSync: original =>
				function (this: unknown, ...args: unknown[]) {
					const record: ListingRecord = {
						method: "listAllSync",
						keysVisited: 0,
						keysVisitedByHelpers: 0,
						results: 0,
					};
					return counters.#listing(record, () => original.apply(this, args) as unknown[], true);
				},
			existsSync: original =>
				function (this: unknown, ...args: unknown[]) {
					bump(counters.existsByDir, path.dirname(String(args[0])));
					return original.apply(this, args);
				},
			statSync: original =>
				function (this: unknown, ...args: unknown[]) {
					bump(counters.statByDir, path.dirname(String(args[0])));
					return original.apply(this, args);
				},
		});
	}

	/** Called from the end of `sql-session-storage.ts` with its backend class. */
	instrumentBackend(cls: { prototype: Record<string, unknown> }): void {
		const special: Record<string, (original: AnyFunction) => AnyFunction> = {};
		for (const name of Object.getOwnPropertyNames(cls.prototype)) {
			if (name.startsWith("load")) {
				special[name] = original =>
					function (this: unknown, ...args: unknown[]) {
						const whole = name === "loadIndex" && (args.length === 0 || args[0] === undefined);
						bump(counters.callers, `${name}${whole ? "" : "(scope)"} ← ${callSite()}`);
						if (whole) counters.wholeLoads++;
						else {
							counters.scopedLoads++;
							bump(counters.scopedLoadArgs, `${name}(${args.map(describeArg).join(", ")})`);
						}
						const result = original.apply(this, args);
						if (result instanceof Promise) {
							void result.then(
								rows => {
									if (!Array.isArray(rows)) return;
									if (whole) counters.wholeLoadRows += rows.length;
									else counters.scopedLoadRows += rows.length;
								},
								() => undefined,
							);
						}
						return result;
					};
			} else if (Object.hasOwn(BACKEND_READS, name)) {
				special[name] = original =>
					function (this: unknown, ...args: unknown[]) {
						const reads = counters.readsByMethodAndDir;
						reads[name] ??= {};
						bump(reads[name], path.dirname(String(args[0])));
						return original.apply(this, args);
					};
			}
		}
		this.#wrapAll(cls.prototype, "SqlSessionStorageBackend", special);
	}

	/** Called from the end of `session-storage.ts`: count each key a listing visits. */
	wrapKeyHelpers(helpers: { childKeyName: unknown; childDirNames: unknown }): {
		childKeyName: unknown;
		childDirNames: unknown;
	} {
		const { childKeyName, childDirNames } = helpers;
		if (typeof childKeyName !== "function" || typeof childDirNames !== "function") return helpers;
		this.instrumented.push("childKeyName", "childDirNames");
		this.hooks.childKeyName = true;
		this.hooks.childDirNames = true;
		return {
			childKeyName(this: unknown, ...args: unknown[]) {
				counters.visitKeys(1);
				return childKeyName.apply(this, args);
			},
			childDirNames(this: unknown, dir: unknown, keys: unknown) {
				return childDirNames.call(this, dir, counters.countKeys(keys as Iterable<string>));
			},
		};
	}

	dump(): CounterDump {
		return {
			pid: process.pid,
			argv: process.argv,
			startedAt: this.startedAt,
			exitedAt: Date.now(),
			maxRssKb: process.resourceUsage().maxRSS,
			instrumented: this.instrumented,
			methodCalls: this.methodCalls,
			refresh: this.refresh,
			wholeLoads: this.wholeLoads,
			wholeLoadRows: this.wholeLoadRows,
			scopedLoads: this.scopedLoads,
			scopedLoadRows: this.scopedLoadRows,
			scopedLoadArgs: this.scopedLoadArgs,
			listings: this.listings,
			listingsDropped: this.listingsDropped,
			keyVisits: this.keyVisits,
			keyVisitsByHelpers: this.keyVisitsByHelpers,
			keyVisitsByHelpersOutsideListings: this.keyVisitsByHelpersOutsideListings,
			existsByDir: this.existsByDir,
			statByDir: this.statByDir,
			readsByMethodAndDir: this.readsByMethodAndDir,
			callers: this.callers,
			hooks: this.hooks,
			beforeTurn: this.beforeTurn,
		};
	}

	/** The counters as they stood at the turn's mark. */
	beforeTurn: CounterDump | undefined;

	/** Copy the counters as they stand now, once: the first chat request is leaving. */
	markTurn(): void {
		this.beforeTurn ??= structuredClone(this.dump());
	}
}

patchCollections();

const COUNTERS_KEY = Symbol.for("omp.session-store-harness");
const counters = new StoreCounters();
(globalThis as Record<symbol, unknown>)[COUNTERS_KEY] = counters;

/**
 * What each instrumented module gets appended, by file name. Each names its
 * class or helpers only behind `typeof`, so a build that renamed one still
 * loads; its hook is then not installed and its counts read "not measured".
 */
const APPENDIX: Record<string, string> = {
	"indexed-session-storage.ts":
		"if (typeof IndexedSessionStorage === 'function') globalThis[Symbol.for('omp.session-store-harness')]?.instrumentIndexed(IndexedSessionStorage);",
	"sql-session-storage.ts":
		"if (typeof SqlSessionStorageBackend === 'function') globalThis[Symbol.for('omp.session-store-harness')]?.instrumentBackend(SqlSessionStorageBackend);",
	"session-storage.ts": [
		"if (typeof childKeyName === 'function' && typeof childDirNames === 'function') {",
		"\tconst wrapped = globalThis[Symbol.for('omp.session-store-harness')]?.wrapKeyHelpers({ childKeyName, childDirNames });",
		"\tif (wrapped) { childKeyName = wrapped.childKeyName; childDirNames = wrapped.childDirNames; }",
		"}",
	].join("\n"),
};

Bun.plugin({
	name: "omp-session-store-harness",
	setup(build) {
		build.onLoad(
			{
				filter:
					/[\\/]coding-agent[\\/]src[\\/]session[\\/](indexed-session-storage|sql-session-storage|session-storage)\.ts$/,
			},
			async args => {
				const source = await Bun.file(args.path).text();
				return { contents: `${source}\n;${APPENDIX[path.basename(args.path)]}\n`, loader: "ts" };
			},
		);
	},
});

/** Whether `input` asks for chat completions at `origin`. */
function isChatRequest(input: Parameters<typeof fetch>[0], origin: string): boolean {
	try {
		const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		return url.origin === origin && url.pathname.endsWith("/chat/completions");
	} catch {
		return false;
	}
}

/**
 * Wrap `fetch` so that the counters are copied once, synchronously, as the
 * first chat-completions request to `mockUrl`'s origin is made, before it is
 * handed to the network: a store call after it, however soon, is the turn's.
 * Every request then goes on to the real `fetch` as it was.
 */
function installTurnMark(mockUrl: string | undefined): void {
	if (!mockUrl) return;
	const origin = new URL(mockUrl).origin;
	const original = globalThis.fetch;
	const wrapped = (...args: Parameters<typeof fetch>): ReturnType<typeof fetch> => {
		if (counters.beforeTurn === undefined && isChatRequest(args[0], origin)) counters.markTurn();
		return original(...args);
	};
	globalThis.fetch = Object.assign(wrapped, { preconnect: original.preconnect }) as typeof fetch;
}

const outDir = process.env.OMP_STORE_HARNESS_OUT;
if (outDir) {
	installTurnMark(process.env.OMP_STORE_HARNESS_MOCK_URL);
	process.on("exit", () => {
		try {
			fs.mkdirSync(outDir, { recursive: true });
			fs.writeFileSync(path.join(outDir, `counters-${process.pid}.json`), JSON.stringify(counters.dump()));
		} catch {
			// The driver reports a missing dump.
		}
	});
}
