/**
 * Child half of the COPY-OWNER rows of `test/issue-6449-legacy-pi-cjs-double-instance.test.ts`.
 *
 * The test writes a runner that imports this module and nothing else. This module imports Node
 * builtins and one dependency-free type guard, so a child holds no loader record until it imports
 * one. A child first compares the environment-name set it was spawned with against
 * {@link CHILD_ENV_NAMES}. It then imports the loader module by its path: the first record. A pair
 * child imports the same file a second time, by its path with {@link SECOND_RECORD_QUERY}. Bun
 * keys an ES module record by the whole specifier, so that import evaluates every top-level
 * statement of the loader again in this realm, as a source-link install evaluates the `src/` copy
 * that its shim reaches beside the host's own: the two records share `globalThis`, Bun's plugin
 * registry and the loader's dependencies, and nothing else. A single-record child makes the same
 * calls through its one record; its receipt is the reference that a pair child's receipt must
 * equal. The child decides nothing: it prints one receipt after {@link RECORD_MARKER}.
 */
import type { BunFile } from "bun";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";

/** The complete environment-name set of every child, and nothing else. */
export const CHILD_ENV_NAMES = [
	"HOME",
	"TMPDIR",
	"XDG_CACHE_HOME",
	"BUN_RUNTIME_TRANSPILER_CACHE_PATH",
	"NO_COLOR",
	"TZ",
	"LANG",
	"LC_ALL",
] as const;
export type ChildEnvName = (typeof CHILD_ENV_NAMES)[number];

export const RECORD_MARKER = "<<omp-copy-owner-record>>";
/** The global list that each fixture file appends its evaluation to, outside every module's state. */
export const LOG_KEY = "omp.test.copy-owner.log";
/** The barrier that the top-level await of `graph/held.mjs` waits on. */
export const GATE_KEY = "omp.test.copy-owner.gate";
/** The query of the second record's specifier; the first record is imported by the bare path. */
export const SECOND_RECORD_QUERY = "copy-owner=second";
/** The prefix of the name of every global bridge that the loader registers. */
export const BRIDGE_PREFIX = "__ompLegacyPi";

/** The fixture probes that return the module record of `c.cjs` they reach. */
export const REACH_PROBES = [
	"esRequire",
	"metaRequire",
	"factory",
	"staticModule",
	"dynamicModule",
	"builtinModule",
] as const;
/**
 * Every probe that a receipt records for a load. `graphModule` is the child's own call of the
 * `__ompLegacyPiRequireGraphModule` slot with that load's key of `c.cjs`, since no rewritten
 * code calls that bridge; every other probe is a function of `graph/probes.mjs`.
 */
export const PROBES = [
	...REACH_PROBES,
	"graphModule",
	"computedGraph",
	"withOptions",
	"unrelatedBuiltin",
	"computedNative",
	"cacheKeys",
] as const;
export type Probe = (typeof PROBES)[number];

export type ImportOrder = "plain-first" | "query-first";
export type CallerOrder = "first-copy-first" | "second-copy-first";
export type Records = "pair" | "single";

export interface RowChildSpec {
	readonly kind: "row";
	readonly row: string;
	readonly variant: string | null;
	readonly records: Records;
	readonly order: ImportOrder;
	readonly callers: CallerOrder;
}
export interface BridgesChildSpec {
	readonly kind: "bridges";
}
interface ChildBase {
	readonly executable: string;
	readonly loaderPath: string;
	/** The case directory: `graph/` holds a copy of the fixture graph. */
	readonly work: string;
}
export type ChildSpec = (RowChildSpec | BridgesChildSpec) & ChildBase;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type ChildSetup = { ok: true } | { ok: false; reason: string };
export interface Receipt {
	setup: ChildSetup;
	/** The loader records the child imported, in order: `plain` or `query`. */
	records: string[];
	observation: Json;
	observationError: string | null;
}

/** A fault of the child's own setup, never an outcome of the loader. */
class SetupError extends Error {}

type Mode = "memo" | "default";

interface LoaderRecord {
	loadLegacyPiModule(entry: string, options?: { reload?: boolean }): Promise<unknown>;
	installLegacyPiSpecifierShim(): void;
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

async function settle<T>(run: () => T | Promise<T>): Promise<Settled<T>> {
	try {
		return { ok: true, value: await run() };
	} catch (error) {
		return { ok: false, error };
	}
}

function describeError(error: unknown): string {
	return error instanceof Error ? `threw ${error.name}: ${error.message}` : `threw ${String(error)}`;
}

function versionOf(value: unknown): Json {
	return isRecord(value) && typeof value.version === "string" ? value.version : null;
}

function bridgeNames(): string[] {
	return Object.getOwnPropertyNames(globalThis)
		.filter(name => name.startsWith(BRIDGE_PREFIX))
		.sort();
}

/** Names only: an unexpected or missing name is failed setup, and no value is read or printed. */
function checkEnvironmentNames(): ChildSetup {
	const allowed: readonly string[] = CHILD_ENV_NAMES;
	const present = Object.keys(process.env);
	const unexpected = present.filter(name => !allowed.includes(name)).sort();
	const missing = CHILD_ENV_NAMES.filter(name => !present.includes(name)).sort();
	return unexpected.length > 0 || missing.length > 0
		? {
				ok: false,
				reason: `environment names outside the allowlist: ${unexpected.join(", ") || "none"}; missing: ${missing.join(", ") || "none"}`,
			}
		: { ok: true };
}

async function importRecord(specifier: string, name: string): Promise<LoaderRecord> {
	// The specifier is chosen at run time: the loader's path, bare or with the second record's query.
	const imported = await settle(() => import(specifier));
	if (!imported.ok) throw new SetupError(`importing the ${name} loader record ${describeError(imported.error)}`);
	const module: unknown = imported.value;
	if (
		!isRecord(module) ||
		typeof module.loadLegacyPiModule !== "function" ||
		typeof module.installLegacyPiSpecifierShim !== "function"
	) {
		throw new SetupError(`the ${name} loader record exports no public loader`);
	}
	return module as unknown as LoaderRecord;
}

/**
 * The loader records of one child. Each record installs the specifier shim once it is imported,
 * as the product's loader modules do when they load.
 */
class LoaderRecords {
	readonly imported: string[] = [];
	#first: LoaderRecord | null = null;
	#second: LoaderRecord | null = null;
	readonly #names: readonly [string, string];

	constructor(
		readonly spec: RowChildSpec & { readonly loaderPath: string },
		readonly slots: SlotWatch,
	) {
		this.#names = spec.order === "plain-first" ? ["plain", "query"] : ["query", "plain"];
	}

	#specifier(name: string): string {
		return name === "plain" ? this.spec.loaderPath : `${this.spec.loaderPath}?${SECOND_RECORD_QUERY}`;
	}

	async importFirst(): Promise<void> {
		const [name] = this.#names;
		this.#first = await importRecord(this.#specifier(name), name);
		this.imported.push(name);
		this.slots.capture();
		this.#first.installLegacyPiSpecifierShim();
	}

	async importSecond(): Promise<LoaderRecord> {
		if (this.spec.records === "single") {
			this.#second = this.first;
			return this.#second;
		}
		const [, name] = this.#names;
		const second = await importRecord(this.#specifier(name), name);
		if (second === this.#first) throw new SetupError("the second specifier returned the first loader record");
		this.imported.push(name);
		second.installLegacyPiSpecifierShim();
		this.#second = second;
		return second;
	}

	get first(): LoaderRecord {
		if (!this.#first) throw new SetupError("the first loader record was used before its import");
		return this.#first;
	}

	get second(): LoaderRecord {
		if (!this.#second) throw new SetupError("the second loader record was used before its import");
		return this.#second;
	}
}

/** The global bridge slots as the first record left them, and whether a later step replaced any. */
class SlotWatch {
	#captured = new Map<string, unknown>();

	capture(): void {
		this.#captured = new Map(bridgeNames().map(name => [name, Reflect.get(globalThis, name)]));
	}

	observe(): Json {
		const names = [...this.#captured.keys()];
		return {
			names,
			kept: names.map(name => Reflect.get(globalThis, name) === this.#captured.get(name)),
			added: bridgeNames().filter(name => !this.#captured.has(name)),
		};
	}
}

interface ReadGate {
	readonly entered: PromiseWithResolvers<void>;
	readonly release: PromiseWithResolvers<void>;
	used: boolean;
}

/**
 * Counts every `Bun.file(path).text()` read of a file under the case directory, the read a
 * graph walk makes, by whichever loader record makes it. A gate holds the first read of one
 * file until it is released, which holds that walk's preparation.
 */
class ReadObserver {
	readonly counts = new Map<string, number>();
	readonly #gates = new Map<string, ReadGate>();
	readonly #original = Bun.file;

	constructor(readonly work: string) {
		const counts = this.counts;
		const gates = this.#gates;
		const prefix = `${work}${path.sep}`;
		const observer = new Proxy(this.#original, {
			apply(target, receiver, args: unknown[]) {
				const file: BunFile = Reflect.apply(target, receiver, args);
				const name = args[0];
				if (typeof name !== "string" || !name.startsWith(prefix)) return file;
				const text = file.text.bind(file);
				file.text = async () => {
					counts.set(name, (counts.get(name) ?? 0) + 1);
					const gate = gates.get(name);
					if (!gate || gate.used) return text();
					gate.used = true;
					const body = await text();
					gate.entered.resolve();
					await gate.release.promise;
					return body;
				};
				return file;
			},
		});
		Reflect.set(Bun, "file", observer);
		if (Bun.file !== observer) throw new SetupError("Bun.file cannot be observed in this process");
	}

	gate(relative: string): ReadGate {
		const gate: ReadGate = { entered: Promise.withResolvers(), release: Promise.withResolvers(), used: false };
		this.#gates.set(path.join(this.work, relative), gate);
		return gate;
	}

	observe(): Json {
		const reads: Record<string, Json> = {};
		for (const [name, count] of [...this.counts].sort(([left], [right]) => left.localeCompare(right))) {
			reads[path.relative(this.work, name)] = count;
		}
		return reads;
	}

	restore(): void {
		for (const gate of this.#gates.values()) gate.release.resolve();
		Reflect.set(Bun, "file", this.#original);
	}
}

/** Waits for `entered`; a load that settles first never reached its barrier, a failed setup. */
async function enteredBefore(entered: Promise<void>, pending: Promise<void>, failure: string): Promise<void> {
	const settledFirst = Symbol("settled");
	const winner = await Promise.race([entered.then(() => null), pending.then(() => settledFirst)]);
	if (winner === settledFirst) throw new SetupError(failure);
}

/** Rewrites the one `"v1"` literal of a fixture file to `"v2"`, with a later mtime, as an edit between loads. */
async function editVersion(work: string, relative: string): Promise<void> {
	const file = path.join(work, relative);
	const text = await fs.promises.readFile(file, "utf8");
	if (text.split('"v1"').length !== 2) throw new SetupError(`${relative} holds no single "v1" literal`);
	const before = await fs.promises.stat(file);
	await fs.promises.writeFile(file, text.replace('"v1"', '"v2"'));
	const next = new Date(Math.ceil(before.mtimeMs) + 2_000);
	await fs.promises.utimes(file, next, next);
}

/**
 * Names each object a step returns by the first step that returned it: the load label for a
 * namespace, `<label>.b` and `<label>.c` for its shared files, and `unnamed#<n>` for anything
 * no load exported. Two receipts name the same objects alike only when their steps returned
 * the same objects in the same order.
 */
class Scenario {
	readonly #names = new Map<object, string>();
	#unnamed = 0;
	readonly #calls: Record<string, Json>[] = [];
	readonly #probes: Json[] = [];
	readonly #hostReaches: Json[] = [];
	readonly #namespaces = new Map<string, Record<string, unknown>>();
	readonly #host = createRequire(import.meta.url);
	readonly #hostPath: unknown = this.#host("node:path");

	constructor(readonly work: string) {}

	identity(value: unknown, proposed?: string): Json {
		if ((typeof value !== "object" && typeof value !== "function") || value === null) return `value:${typeof value}`;
		const known = this.#names.get(value);
		if (known) return known;
		const name = proposed ?? `unnamed#${this.#unnamed++}`;
		this.#names.set(value, name);
		return name;
	}

	/** Starts a public load; its record takes its place in start order and its result when it settles. */
	start(label: string, record: LoaderRecord, relative: string, mode: Mode): Promise<void> {
		const call: Record<string, Json> = { label, file: relative, mode };
		this.#calls.push(call);
		const target = path.join(this.work, relative);
		return settle(() => record.loadLegacyPiModule(target, mode === "memo" ? { reload: false } : {})).then(result => {
			if (!result.ok) {
				call.outcome = describeError(result.error);
				return;
			}
			const namespace = result.value;
			call.outcome = "returned";
			call.namespace = this.identity(namespace, label);
			if (!isRecord(namespace)) return;
			this.#namespaces.set(label, namespace);
			// A namespace that the loader serves can throw on a read; that is an outcome of the load.
			try {
				call.key = typeof namespace.key === "string" ? namespace.key : null;
				call.b = this.identity(namespace.b, `${label}.b`);
				call.bVersion = versionOf(namespace.b);
				call.c = this.identity(namespace.c, `${label}.c`);
				call.cVersion = versionOf(namespace.c);
				call.defaultExport = this.identity(namespace.default, `${label}.default`);
			} catch (error) {
				call.read = describeError(error);
			}
		});
	}

	async #reach(run: () => unknown): Promise<Json> {
		const result = await settle(run);
		return result.ok
			? { outcome: "returned", identity: this.identity(result.value), version: versionOf(result.value) }
			: { outcome: describeError(result.error) };
	}

	async #same(run: () => unknown, expected: unknown): Promise<Json> {
		const result = await settle(run);
		return result.ok
			? { outcome: "returned", same: result.value === expected }
			: { outcome: describeError(result.error) };
	}

	async #value(run: () => unknown): Promise<Json> {
		const result = await settle(run);
		return result.ok
			? { outcome: "returned", value: JSON.parse(JSON.stringify(result.value ?? null)) }
			: { outcome: describeError(result.error) };
	}

	/** The graph bridge called with the load's key of `c.cjs`, as a caller of that slot names a graph file. */
	#graphModule(namespace: Record<string, unknown>): unknown {
		const bridge: unknown = Reflect.get(globalThis, `${BRIDGE_PREFIX}RequireGraphModule`);
		const key = typeof namespace.key === "string" ? namespace.key : "";
		const rank = /[?&](?:mtime|omp-context)=(\d+)/.exec(key)?.[1];
		if (typeof bridge !== "function") throw new TypeError("no graph module bridge is registered");
		if (rank === undefined) throw new TypeError("the load's entry key holds no rank");
		return Reflect.apply(bridge, undefined, [`${path.join(this.work, "graph", "c.cjs")}?omp-context=${rank}`]);
	}

	/** Runs every probe of the load `label`'s namespace, recorded as `as`. */
	async probe(label: string, as = label): Promise<void> {
		const namespace = this.#namespaces.get(label);
		if (!namespace) {
			this.#probes.push({ label: as, load: label, results: "no namespace" });
			return;
		}
		const probes = await settle(() => namespace.probes);
		const call = (name: string): unknown => {
			if (!probes.ok) throw probes.error;
			const probe = isRecord(probes.value) ? probes.value[name] : undefined;
			if (typeof probe !== "function") throw new TypeError(`the namespace exports no ${name} probe`);
			return Reflect.apply(probe, undefined, []);
		};
		const results: Record<string, Json> = {};
		for (const name of REACH_PROBES) results[name] = await this.#reach(() => call(name));
		results.graphModule = await this.#reach(() => this.#graphModule(namespace));
		results.computedGraph = await this.#reach(() => call("computedGraph"));
		results.withOptions = await this.#value(() => call("withOptions"));
		results.unrelatedBuiltin = await this.#same(() => call("unrelatedBuiltin"), this.#hostPath);
		results.computedNative = await this.#same(() => call("computedNative"), path);
		results.cacheKeys = await this.#value(() => {
			const keys = call("cacheKeys");
			if (!Array.isArray(keys)) return keys;
			// Bun lists the ES records of require.cache in hash order, which differs between two runs of the same calls.
			return keys.filter(key => typeof key === "string" && key.startsWith(this.work)).sort();
		});
		this.#probes.push({ label: as, load: label, results });
	}

	/** Host code's own require of a graph file by its plain path: a call that no load owns. */
	hostReach(label: string, relative: string): void {
		try {
			const value: unknown = this.#host(path.join(this.work, relative));
			this.#hostReaches.push({
				label,
				outcome: "returned",
				identity: this.identity(value),
				version: versionOf(value),
			});
		} catch (error) {
			this.#hostReaches.push({ label, outcome: describeError(error) });
		}
	}

	observe(slots: SlotWatch, reads: ReadObserver): Json {
		const log: unknown = Reflect.get(globalThis, Symbol.for(LOG_KEY));
		return {
			slots: slots.observe(),
			calls: this.#calls,
			probes: this.#probes,
			hostReaches: this.#hostReaches,
			evaluations: JSON.parse(JSON.stringify(log ?? null)),
			reads: reads.observe(),
		};
	}
}

/**
 * Case paths become `<work>`, and each load rank in a key (a load's code key or its `node:module`
 * adapter key) becomes `r<n>`, its place among the ranks of the receipt in increasing order: two
 * receipts compare by the order of their ranks, not by the clock values of them.
 */
function normalize(value: Json, roots: readonly string[]): Json {
	let text = JSON.stringify(value);
	for (const root of roots) text = text.split(root).join("<work>");
	const rankPattern = /((?:mtime|omp-context|omp-node-module)=)(\d+)/g;
	const ranks = [...new Set([...text.matchAll(rankPattern)].map(match => match[2] ?? ""))].sort(
		(left, right) => Number(left) - Number(right),
	);
	text = text.replace(rankPattern, (_match, query: string, rank: string) => `${query}r${ranks.indexOf(rank)}`);
	return JSON.parse(text) as Json;
}

interface RowContext {
	readonly scenario: Scenario;
	readonly variant: string | null;
	readonly records: LoaderRecords;
	/** The record that makes a row's first call, and the other record. */
	readonly a: LoaderRecord;
	readonly b: LoaderRecord;
	readonly reads: ReadObserver;
	readonly work: string;
}

interface RowScenario {
	readonly variants: readonly (string | null)[];
	/** The second record is imported by the row itself, after the first record's load. */
	readonly late?: true;
	run(context: RowContext): Promise<void>;
}

const ENTRY = "graph/entry.mjs";

const ROW_SCENARIOS: Readonly<Record<string, RowScenario>> = {
	"same-memo-entry": {
		variants: [null],
		async run({ scenario, a, b }) {
			await scenario.start("n1", a, ENTRY, "memo");
			await scenario.start("n2", b, ENTRY, "memo");
			await scenario.probe("n1");
			await scenario.probe("n2");
		},
	},
	"symlinked-entry": {
		variants: [null],
		async run({ scenario, a, b, work }) {
			try {
				fs.symlinkSync(path.join(work, ENTRY), path.join(work, "linked-entry.mjs"));
			} catch (error) {
				throw new SetupError(`the entry symlink ${describeError(error)}`);
			}
			await scenario.start("n1", a, ENTRY, "memo");
			await scenario.start("n2", b, "linked-entry.mjs", "memo");
			await scenario.probe("n1");
			await scenario.probe("n2");
		},
	},
	"concurrent-joined-entry": {
		variants: [null],
		async run({ scenario, a, b }) {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const gate = { entered: () => entered.resolve(), release: release.promise };
			Reflect.set(globalThis, Symbol.for(GATE_KEY), gate);
			try {
				const first = scenario.start("n1", a, "graph/held.mjs", "memo");
				await enteredBefore(entered.promise, first, "n1 settled before held.mjs reached its top-level await");
				const second = scenario.start("n2", b, "graph/held.mjs", "memo");
				release.resolve();
				await first;
				await second;
			} finally {
				release.resolve();
				Reflect.deleteProperty(globalThis, Symbol.for(GATE_KEY));
			}
			await scenario.probe("n1");
			await scenario.probe("n2");
		},
	},
	"different-entries": {
		variants: [null],
		async run({ scenario, a, b }) {
			await scenario.start("n1", a, ENTRY, "memo");
			await scenario.start("n2", b, "graph/other.mjs", "memo");
			await scenario.probe("n1");
			await scenario.probe("n2");
		},
	},
	"default-between-memo": {
		variants: [null],
		async run({ scenario, a, b }) {
			await scenario.start("n1", a, ENTRY, "memo");
			await scenario.start("n2", b, ENTRY, "default");
			await scenario.start("n3", b, ENTRY, "memo");
			await scenario.start("n4", a, ENTRY, "memo");
			await scenario.probe("n1");
			await scenario.probe("n2");
		},
	},
	"preparation-order": {
		variants: ["start-order", "reverse-order"],
		async run({ scenario, variant, a, b, reads }) {
			const gateA = reads.gate("graph/block.mjs");
			const gateX = reads.gate("graph/xblock.mjs");
			try {
				const pendingA = scenario.start("A", a, "graph/a.mjs", "memo");
				await enteredBefore(gateA.entered.promise, pendingA, "A settled before its walk read block.mjs");
				const pendingX = scenario.start("X", b, "graph/x.mjs", "memo");
				await enteredBefore(gateX.entered.promise, pendingX, "X settled before its walk read xblock.mjs");
				const held = { A: [gateA, pendingA], X: [gateX, pendingX] } as const;
				for (const label of variant === "start-order" ? (["A", "X"] as const) : (["X", "A"] as const)) {
					const [gate, pending] = held[label];
					gate.release.resolve();
					await pending;
					scenario.hostReach(`after ${label} settled`, "graph/c.cjs");
				}
			} finally {
				gateA.release.resolve();
				gateX.release.resolve();
			}
			await scenario.probe("A");
			await scenario.probe("X");
		},
	},
	"retained-after-reload": {
		variants: [null],
		async run({ scenario, a, b, work }) {
			await scenario.start("n1", a, ENTRY, "default");
			await scenario.probe("n1");
			await editVersion(work, "graph/b.mjs");
			await editVersion(work, "graph/c.cjs");
			await scenario.start("n2", b, ENTRY, "default");
			await scenario.probe("n2");
			await scenario.probe("n1", "n1 after n2");
		},
	},
	"late-copy": {
		variants: ["after-edit", "after-chdir"],
		late: true,
		async run({ scenario, variant, records, work }) {
			await scenario.start("n1", records.first, ENTRY, "memo");
			await scenario.probe("n1");
			const previous = process.cwd();
			try {
				if (variant === "after-edit") {
					await editVersion(work, "graph/b.mjs");
					await editVersion(work, "graph/c.cjs");
				} else {
					const elsewhere = path.join(work, "elsewhere");
					fs.mkdirSync(elsewhere);
					process.chdir(elsewhere);
				}
				const second = await records.importSecond();
				await scenario.start("n2", second, ENTRY, "memo");
				await scenario.start("n3", second, ENTRY, "default");
			} finally {
				process.chdir(previous);
			}
			await scenario.probe("n2");
			await scenario.probe("n3");
		},
	},
};

async function observeRow(spec: RowChildSpec & ChildBase, receipt: Receipt): Promise<void> {
	const scenario = ROW_SCENARIOS[spec.row];
	if (!scenario || !scenario.variants.includes(spec.variant)) {
		throw new SetupError(`no row ${spec.row} with variant ${String(spec.variant)}`);
	}
	if (scenario.late && spec.callers !== "first-copy-first") {
		throw new SetupError(`${spec.row} has no second record before its first call`);
	}
	const work = fs.realpathSync(spec.work);
	const slots = new SlotWatch();
	const records = new LoaderRecords(spec, slots);
	receipt.records = records.imported;
	await records.importFirst();
	if (!scenario.late) await records.importSecond();
	const log: unknown[] = [];
	Reflect.set(globalThis, Symbol.for(LOG_KEY), log);
	const reads = new ReadObserver(work);
	try {
		const run = new Scenario(work);
		const [a, b] = scenario.late
			? [records.first, records.first]
			: spec.callers === "first-copy-first"
				? [records.first, records.second]
				: [records.second, records.first];
		await scenario.run({ scenario: run, variant: spec.variant, records, a, b, reads, work });
		receipt.observation = normalize(run.observe(slots, reads), [work, spec.work]);
	} finally {
		reads.restore();
		Reflect.deleteProperty(globalThis, Symbol.for(LOG_KEY));
	}
}

/** The global bridges a fresh realm holds before and after it imports one loader record. */
async function observeBridges(spec: ChildBase, receipt: Receipt): Promise<void> {
	const before = bridgeNames();
	await importRecord(spec.loaderPath, "plain");
	receipt.records.push("plain");
	receipt.observation = {
		before,
		after: bridgeNames().map(name => ({ name, type: typeof Reflect.get(globalThis, name) })),
	};
}

/**
 * The environment check runs before any loader record is imported, so it reads the names the
 * child was spawned with. Every path prints exactly one receipt.
 */
export async function runCopyOwnerChild(spec: ChildSpec): Promise<void> {
	const receipt: Receipt = { setup: checkEnvironmentNames(), records: [], observation: null, observationError: null };
	if (receipt.setup.ok && process.execPath !== spec.executable) {
		receipt.setup = { ok: false, reason: "the child runs another Bun executable than the test" };
	}
	if (receipt.setup.ok) {
		try {
			if (spec.kind === "row") await observeRow(spec, receipt);
			else await observeBridges(spec, receipt);
		} catch (error) {
			if (error instanceof SetupError) receipt.setup = { ok: false, reason: error.message };
			else receipt.observationError = describeError(error);
		}
	}
	console.log(`${RECORD_MARKER}${JSON.stringify(receipt)}`);
}
