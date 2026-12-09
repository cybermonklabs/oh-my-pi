/**
 * Child half of the unreadable-input rows of `test/extensibility/legacy-pi-load-context.test.ts`.
 *
 * Root reads a file of any mode, so a test that runs as root spawns this child as an
 * unprivileged user. The test writes a runner that imports this module only. This module
 * imports Node builtins only, so a native child runs no production code; a loader child
 * imports `loadLegacyPiModule` from the spec's loader path after its environment check.
 *
 * Before the reach a row guards, the child proves the row's input: it does not run as root,
 * a readable sibling of the unreadable file reads (so the file's directory is open to the
 * child), and the unreadable file refuses its read with `EACCES` or `EPERM`. A child that
 * fails one of these reaches nothing further. It prints one JSON record after
 * {@link RECORD_MARKER}, with the log the fixture's files wrote. The child decides nothing:
 * the test compares the records.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Side = "native" | "loader";

export const RECORD_MARKER = "UR_RECORD ";
/** The codes of a read that the file's mode refuses. */
export const DENIED_CODES: readonly string[] = ["EACCES", "EPERM"];

/**
 * `manifest`: the file is unreadable before the entry loads. `lazy`: the entry exports a
 * `later` reach, on its namespace (`es`) or on its default export (`cjs`); the child makes the
 * file unreadable once the entry has settled, then calls `later`.
 */
export type Row = { kind: "manifest" } | { kind: "lazy"; take: "es" | "cjs" };

export interface UnreadableSpec {
	side: Side;
	/** The loader module a loader child imports after its environment check; null in a native child. */
	loaderPath: string | null;
	/** The environment names the child is spawned with, and no other. */
	environmentNames: string[];
	/** The `Symbol.for` key of the log the fixture's files write. */
	log: string;
	/** The fixture root; `entry`, `unreadable` and `sibling` are relative to it. */
	root: string;
	entry: string;
	unreadable: string;
	/** A readable file in the unreadable file's directory. */
	sibling: string;
	row: Row;
}

/** The error facts the test's failure category reads: never a message or a path. */
export type Outcome = { ok: true } | { ok: false; error: { name: string; code: Json; cause: { name: string } } };

export interface UnreadableRecord {
	uid: number | null;
	/** Why the child stopped before a reach it guards; empty when every precondition held. */
	setup: string[];
	/** The code of the refused read of the unreadable file, taken right before the guarded reach. */
	denied: Json;
	entry?: Outcome;
	/** A lazy row's `later` reach. */
	reached?: Outcome;
	/** A lazy row's reached namespace: its names and default shape. */
	namespace?: { names: string[]; hasDefault: boolean; defaultValue: Json; named: Json };
	log: { events: Json[]; observations: Json[] };
}

type Reach = (entry: string) => Promise<unknown>;

// A native runtime boundary: the entry, and the loader child's loader module, are chosen at run time.
const nativeImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;

function field(target: unknown, key: string): unknown {
	return typeof target === "object" && target !== null ? Reflect.get(target, key) : undefined;
}

function isModuleRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function plain(value: unknown): Json {
	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return value;
	}
	return { type: typeof value };
}

function codeOf(error: unknown): Json {
	const code = field(error, "code") ?? null;
	return code === null || typeof code === "string" || typeof code === "number" ? code : String(code);
}

async function attempt(body: () => Promise<unknown>): Promise<Outcome> {
	try {
		await body();
		return { ok: true };
	} catch (error) {
		return {
			ok: false,
			error: {
				name: String(field(error, "name") ?? typeof error),
				code: codeOf(error),
				cause: { name: String(field(field(error, "cause"), "name") ?? "") },
			},
		};
	}
}

/** The code of a refused read, or null when the file reads. */
function refusedRead(file: string): Json {
	try {
		fs.readFileSync(file, "utf8");
		return null;
	} catch (error) {
		return codeOf(error) ?? "no code";
	}
}

/** Names only: an unexpected or missing name stops the child before it reaches any fixture. */
function environmentSetup(expected: readonly string[]): string[] {
	const present = Object.keys(process.env);
	const unexpected = present.filter(name => !expected.includes(name)).sort();
	const missing = expected.filter(name => !present.includes(name)).sort();
	if (unexpected.length === 0 && missing.length === 0) return [];
	return [
		`environment names differ from the frozen set: unexpected ${unexpected.join(", ") || "none"}; missing ${missing.join(", ") || "none"}`,
	];
}

/** Native `import()`, or the loader's acquisition of an extension entry, which gives a module record. */
async function reachOf(loaderPath: string | null): Promise<Reach> {
	if (loaderPath === null) return nativeImport;
	const load = field(await nativeImport(loaderPath), "loadLegacyPiModule");
	if (typeof load !== "function") throw new Error("the loader module exports no loadLegacyPiModule");
	return async entry => {
		const namespace: unknown = await Reflect.apply(load, undefined, [entry, {}]);
		assert(isModuleRecord(namespace), "fixture reach must return a module record");
		return namespace;
	};
}

async function run(spec: UnreadableSpec, record: UnreadableRecord): Promise<void> {
	const { row } = spec;
	const { setup } = record;
	// Read before any loader module evaluates: a loader module may write names into process.env.
	setup.push(...environmentSetup(spec.environmentNames));
	if (record.uid === 0) setup.push("the child runs as root, which reads a file of any mode");
	if ((spec.side === "loader") !== (spec.loaderPath !== null))
		setup.push("the spec's loader path does not match its side");
	const sibling = refusedRead(path.join(spec.root, spec.sibling));
	if (sibling !== null) setup.push(`the readable sibling ${spec.sibling} refused its read with ${sibling}`);
	if (setup.length > 0) return;
	// A loader module that fails to import stops the child before any reach.
	const reach = await reachOf(spec.loaderPath);
	const entry = path.join(spec.root, spec.entry);
	const unreadable = path.join(spec.root, spec.unreadable);
	/** Whether the unreadable file refuses its read now; the child reaches it only then. */
	const refused = (): boolean => {
		record.denied = refusedRead(unreadable);
		if (typeof record.denied === "string" && DENIED_CODES.includes(record.denied)) return true;
		setup.push(`${spec.unreadable} did not refuse its read: ${record.denied ?? "it read"}`);
		return false;
	};
	if (row.kind === "manifest") {
		if (refused()) record.entry = await attempt(() => reach(entry));
		return;
	}
	let namespace: unknown;
	record.entry = await attempt(async () => {
		namespace = await reach(entry);
	});
	await fs.promises.chmod(unreadable, 0o000);
	if (!refused() || !record.entry.ok) return;
	const take = row.take;
	let reached: unknown;
	record.reached = await attempt(async () => {
		assert(isModuleRecord(namespace), "fixture reach must return a module record");
		const value = take === "cjs" ? namespace.default : namespace;
		assert(isModuleRecord(value), "fixture reach must return a module record");
		const later = value.later;
		assert(typeof later === "function", "fixture exports later");
		reached = await Reflect.apply(later, undefined, []);
	});
	if (!record.reached.ok) return;
	assert(isModuleRecord(reached), "fixture reach must return a module record");
	record.namespace = {
		names: Object.keys(reached).sort(),
		hasDefault: "default" in reached,
		defaultValue: plain(reached.default ?? null),
		named: plain(reached.named ?? null),
	};
}

export async function runUnreadableChild(spec: UnreadableSpec): Promise<void> {
	const log: { events: Json[]; gates: Record<string, never>; observations: Json[] } = {
		events: [],
		gates: {},
		observations: [],
	};
	Reflect.set(globalThis, Symbol.for(spec.log), log);
	const record: UnreadableRecord = {
		uid: process.getuid?.() ?? null,
		setup: [],
		denied: null,
		log: { events: log.events, observations: log.observations },
	};
	try {
		await run(spec, record);
	} catch (error) {
		const name = String(field(error, "name") ?? typeof error);
		record.setup.push(`the child stopped: ${name}: ${String(field(error, "message") ?? error)}`);
	}
	console.log(`${RECORD_MARKER}${JSON.stringify(record)}`);
}
