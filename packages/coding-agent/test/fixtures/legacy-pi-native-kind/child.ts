/**
 * Child half of `legacy-pi-native-kind.test.ts`.
 *
 * The test writes a runner that imports this module only. This module imports Node builtins
 * only, so a native child runs no production code. Before any loader module evaluates, a
 * child compares the environment names it was spawned with to the frozen set it was given;
 * a loader child then imports `loadLegacyPiModule` from the spec's loader path. It runs each
 * planned cell in turn, the native way or through the loader, and prints one JSON record per
 * cell after {@link CELL_MARKER}. The child decides nothing: the test compares the records.
 *
 * The native side repeats the frozen observer of the preflight: E imports `e.mjs`, R imports
 * `e.cjs` (whose `require` reaches the subject), entry imports the subject, and a route,
 * order or pending-state cell reaches its subject as the observer did. The loader side
 * reaches the same files the same way from an extension entry: `loadLegacyPiModule(e.mjs)`,
 * `loadLegacyPiModule(e.cjs)`, the subject itself as the entry, or a runner entry that holds
 * the observer's own import or require of the route.
 */
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import * as path from "node:path";
import * as url from "node:url";
import type { ManifestVariant, Mode, Mutation, Operation, OracleOrder, Route } from "./cells";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };
export type Side = "native" | "loader";
export type LoadLegacyPiModule = (entry: string, options?: { reload?: boolean }) => Promise<unknown>;

export const CELL_MARKER = "NK_CELL ";
export const DONE_MARKER = "NK_DONE ";
export const TWIN_SUFFIX = "#native-twin";
/** The runner entry that reaches a repaired manifest's new file, as the native import does. */
export const REPAIRED_ENTRY = "nk-repaired.mjs";

/** How a loader entry's namespace gives the cell's value. */
export type Take = "namespace" | "value" | "default";

export interface ChildPlan {
	/** The cell id, or the cell id followed by {@link TWIN_SUFFIX} for a native exception twin. */
	id: string;
	root: string;
	/** The subject path, relative to the root. */
	subject: string;
	/** The file whose record keys the record lists, relative to the root. */
	reached: string;
	/** Every fixture file, relative to the root, whose bytes the child hashes before the cell runs. */
	files: string[];
	mode: Mode;
	operation: Operation;
	route?: Route;
	routeAcquisition?: "import" | "require";
	oracleOrder?: OracleOrder;
	mutation?: Mutation;
	manifestVariant?: ManifestVariant;
	invokeNonmember?: boolean;
	jsoncCompare?: boolean;
	workspaceScan?: boolean;
	/** A loader runner entry, relative to the root, for a route or order cell. */
	loaderEntry?: { file: string; take: Take };
	/** Loader acquisitions pass `{ reload: false }`. */
	memo: boolean;
	/** A loader entry plan makes a second `reload: false` call that joins the first, and records their outcomes. */
	joined?: boolean;
}

export interface ChildSpec {
	side: Side;
	executable: string;
	environmentNames: string[];
	cellTimeoutMs: number;
	/** The loader module a loader child imports after its environment check; null in a native child. */
	loaderPath: string | null;
	plans: ChildPlan[];
}

/** An error's stable facts. `file` is the file a Bun build or resolve message names; `causes` follows `error.cause`. */
type ErrorFacts = { name: string | null; code: Json; message: string; file: string | null };
type ErrorInfo = ErrorFacts & { stack: string; causes: ErrorFacts[] };
type Attempt = { outcome: "ok"; value: Json; identity?: boolean } | { outcome: "native-error"; error: ErrorInfo };

interface CellRecord {
	id: string;
	side: Side;
	/** SHA-256 of each planned fixture file before the cell ran; null when unreadable. */
	fileSha256: Record<string, string | null>;
	config: Json;
	uid: number | null;
	outcome: "ok" | "native-error" | "timeout";
	events: Json[];
	bodyCount: number;
	completeCount: number;
	entry?: Json;
	value?: Json;
	/** `value === again` within one load; in an oracle order, whether the import's value is the required value. */
	identity?: boolean;
	error?: ErrorInfo;
	extra: Json;
	/** The key a pending-state cell requires: the one key of its subject that the frame of its gate read names. */
	pendingKey?: string;
	pendingRequire?: Attempt;
	settledRequire?: Attempt;
	lazy?: Attempt;
	uidAfterMutation?: number | null;
	nonmemberInvoked?: Json;
	repaired?: Attempt;
	first?: Json;
	second?: Json;
	workspaceScan?: Json;
	jsonc?: Attempt;
	manifestRead?: Json;
	unhandled: ErrorInfo[];
	recordKeys: string[];
	/** The host `require.cache` keys of the file the cell's own reach starts from ({@link entryFileOf}). */
	entryKeys: string[];
	joined?: { outcomes: string[]; sameError: boolean };
	/** All host cache keys inside the module/main import fixture, not a list of expected paths. */
	selectedFiles?: string[];
	/** Evidence the cell's observer needed and did not get: a failed setup, never an observation. */
	setup?: string[];
}

const hostRequire = createRequire(import.meta.url);
/** Keys whose values the frozen observer never described. */
const UNDESCRIBED_KEYS: Readonly<Record<string, true>> = {
	caller: true,
	callee: true,
	arguments: true,
	prototype: true,
	length: true,
	name: true,
};
let current: CellRecord | undefined;

/** One property of an object-like value, read without a shape assumption. */
function field(value: unknown, key: string): unknown {
	return (typeof value === "object" && value !== null) || typeof value === "function"
		? Reflect.get(value, key)
		: undefined;
}

/**
 * The frozen observer's value description, with two process-level objects kept apart: the
 * global object is named, not walked, and a function lists its own names without their
 * values (a `require` holds this process's whole module cache).
 */
function describe(value: unknown, depth = 0): Json {
	if (value === undefined) return { type: "undefined" };
	if (value === globalThis) return { type: "object", global: true };
	if (value === null) return { type: "object", value: null };
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return { type: typeof value, value };
	}
	if (typeof value !== "object" && typeof value !== "function") return { type: typeof value, value: String(value) };
	let names: string[];
	try {
		names = Object.getOwnPropertyNames(value).sort();
	} catch (error) {
		return { type: typeof value, unreadable: errorInfo(error).name };
	}
	const result: JsonObject = { type: typeof value, names, defaultPresent: Object.hasOwn(value, "default") };
	if (typeof value === "object" && depth < 2) {
		const values: JsonObject = {};
		for (const key of names) {
			if (UNDESCRIBED_KEYS[key]) continue;
			try {
				const descriptor = Object.getOwnPropertyDescriptor(value, key);
				values[key] =
					descriptor && "value" in descriptor ? describe(descriptor.value, depth + 1) : { type: "accessor" };
			} catch (error) {
				values[key] = { type: "unreadable", error: errorInfo(error).name };
			}
		}
		result.values = values;
	}
	return result;
}

function errorFacts(error: unknown): ErrorFacts {
	const read = (value: unknown, key: string): unknown => {
		try {
			return field(value, key);
		} catch {
			return undefined;
		}
	};
	const ctor = read(error, "constructor");
	const code = read(error, "code");
	const file = read(read(error, "position"), "file");
	return {
		name: typeof ctor === "function" ? ctor.name : null,
		code: code === undefined || code === null ? null : String(code),
		message: String(read(error, "message") ?? error),
		file: typeof file === "string" ? file : null,
	};
}

function errorInfo(error: unknown): ErrorInfo {
	const causes: ErrorFacts[] = [];
	let cause = field(error, "cause");
	while (cause !== undefined && cause !== null && causes.length < 4) {
		causes.push(errorFacts(cause));
		cause = field(cause, "cause");
	}
	let stack = "";
	try {
		stack = String(field(error, "stack") ?? "");
	} catch {
		// An unreadable stack stays empty.
	}
	return { ...errorFacts(error), stack: stack.split("\n").slice(0, 8).join("\n"), causes };
}

async function attempt(run: () => unknown): Promise<Attempt> {
	try {
		return { outcome: "ok", value: describe(await run()) };
	} catch (error) {
		return { outcome: "native-error", error: errorInfo(error) };
	}
}

/** The host `require.cache` keys of one physical file: its plain path and any keyed record. */
function cacheKeys(file: string): string[] {
	return Object.keys(hostRequire.cache)
		.filter(key => key === file || key.startsWith(`${file}?`))
		.sort();
}

/** The file a cell's own reach starts from: the loader runner entry, else `e.mjs` (E), `e.cjs` (R) or the subject. */
function entryFileOf(plan: ChildPlan): string {
	if (plan.loaderEntry) return plan.loaderEntry.file;
	return plan.mode === "entry" ? plan.subject : plan.mode === "E" ? "e.mjs" : "e.cjs";
}

function countEvents(rows: readonly Json[], event: string): number {
	return rows.filter(row => field(row, "event") === event).length;
}

/** Waits until a body has started or the reach has settled, so a pending record exists; true when it settled. */
async function untilBodyOrSettled(rows: readonly Json[], pending: Promise<unknown>): Promise<boolean> {
	let settled = false;
	const settle = () => {
		settled = true;
	};
	pending.then(settle, settle);
	for (let tick = 0; tick < 5000 && !settled && countEvents(rows, "body") === 0; tick++) await Bun.sleep(1);
	return settled;
}

/**
 * The key of the record a pending body runs in: the one key of `file` that the frames of its gate
 * reads name before a line and column, the plain path natively and a keyed path under the loader.
 * No such key, or more than one, is the cell's failed setup, and the cell then requires nothing.
 */
function pendingKeyOf(record: CellRecord, reads: readonly string[], file: string, side: Side): string | null {
	const named = new Set<string>();
	for (const line of reads.join("\n").split("\n")) {
		for (let at = line.indexOf(file); at !== -1; at = line.indexOf(file, at + file.length)) {
			const location = /^(\?[^\s:()]+)?:\d+:\d+/.exec(line.slice(at + file.length));
			if (location) named.add(`${file}${location[1] ?? ""}`);
		}
	}
	const keyed = side === "loader";
	const keys = [...named].filter(key => key.includes("?") === keyed);
	if (keys.length === 1) return keys[0];
	const shown = [...named].sort().join(", ") || "nothing";
	record.setup = [
		`no single ${keyed ? "keyed" : "plain"} record of ${file} in the frames of the pending import's ${reads.length} gate reads; they name ${shown}`,
	];
	return null;
}

async function runCell(record: CellRecord, plan: ChildPlan, side: Side, loader: LoadLegacyPiModule | null) {
	const root = plan.root;
	const subject = path.join(root, plan.subject);
	const subjectURL = url.pathToFileURL(subject).href;
	const nativeRequire = createRequire(path.join(root, "driver.cjs"));
	const fileUrl = (relative: string) => url.pathToFileURL(path.join(root, relative)).href;
	const load = (relative: string): Promise<unknown> => {
		if (!loader) throw new Error("a loader child has no loadLegacyPiModule");
		return loader(path.join(root, relative), plan.memo ? { reload: false } : {});
	};
	const loadEntry = async (): Promise<unknown> => {
		if (!plan.loaderEntry) throw new Error(`loader plan ${plan.id} has no runner entry`);
		const namespace = await load(plan.loaderEntry.file);
		return plan.loaderEntry.take === "namespace" ? namespace : field(namespace, plan.loaderEntry.take);
	};
	if (plan.jsoncCompare) {
		try {
			// The frozen observer's read API: it keeps a BOM, which `Bun.file().text()` strips.
			const bytes = await fs.readFile(path.join(root, "nested/package.json"), "utf8");
			record.manifestRead = { outcome: "ok" };
			record.jsonc = await attempt(() => Bun.JSONC.parse(bytes));
		} catch (error) {
			record.manifestRead = { outcome: "native-error", error: errorInfo(error) };
		}
	}
	if (plan.workspaceScan) {
		const workspaces = field(await Bun.file(path.join(root, "pkgA/package.json")).json(), "workspaces");
		try {
			const pattern = path.join(Array.isArray(workspaces) ? String(workspaces[0]) : "", "package.json");
			const matches = [...new Bun.Glob(pattern).scanSync({ cwd: path.join(root, "pkgA"), onlyFiles: true })];
			record.workspaceScan = { outcome: "ok", matches };
		} catch (error) {
			record.workspaceScan = { outcome: "native-error", error: errorInfo(error) };
		}
	}
	if (plan.operation === "route") {
		let value: unknown;
		if (side === "loader") value = await loadEntry();
		else {
			const required = plan.routeAcquisition === "require";
			const alias = path.join(root, "alias.js");
			if (plan.route === "imports") value = required ? nativeRequire("#target") : await import(fileUrl("route.mjs"));
			else if (plan.route === "absolute") value = required ? nativeRequire(subject) : await import(subject);
			else if (plan.route === "file") value = required ? nativeRequire(subjectURL) : await import(subjectURL);
			else if (plan.route === "symlink") {
				value = required ? nativeRequire(alias) : await import(url.pathToFileURL(alias).href);
			} else if (plan.route === "module-main" || plan.route === "conditional") {
				value = required ? nativeRequire("dual") : await import(fileUrl("route.mjs"));
			} else {
				const importFirst = plan.route === "dual-import-first";
				const first = importFirst ? await import(fileUrl("route.mjs")) : nativeRequire("dual");
				const second = importFirst ? nativeRequire("dual") : await import(fileUrl("route.mjs"));
				value = { first, second };
			}
		}
		record.value = describe(value);
		record.outcome = "ok";
		return;
	}
	if (plan.operation === "tla-state") {
		const gate = Promise.withResolvers<void>();
		// The subject awaits `globalThis.__nkGate`. This getter returns that same promise and keeps the
		// stack of each read, in which the subject's own frame names the record its body runs in.
		const reads: string[] = [];
		Object.defineProperty(globalThis, "__nkGate", {
			configurable: true,
			enumerable: true,
			get: () => {
				reads.push(String(new Error().stack));
				return gate.promise;
			},
		});
		try {
			const pending = side === "loader" ? load(plan.subject) : import(subjectURL);
			pending.catch(() => {});
			const settled = await untilBodyOrSettled(record.events, pending);
			// A reach that settled before any gate read held no pending record: its own result is the observation.
			const key = settled && reads.length === 0 ? null : pendingKeyOf(record, reads, subject, side);
			// Host code requires the record its body runs in by that record's key.
			const requireRecord = side === "loader" ? hostRequire : nativeRequire;
			if (key !== null) {
				record.pendingKey = key;
				record.pendingRequire = await attempt(() => requireRecord(key));
			}
			gate.resolve();
			const value = await pending;
			if (key !== null) record.settledRequire = await attempt(() => requireRecord(key));
			record.value = describe(value);
			record.outcome = "ok";
		} finally {
			// The gate is released and a plain property again, also when the import or its key failed.
			gate.resolve();
			Reflect.deleteProperty(globalThis, "__nkGate");
			Reflect.set(globalThis, "__nkGate", gate.promise);
		}
		return;
	}
	if (plan.oracleOrder) {
		let pair: unknown;
		if (side === "loader") pair = await loadEntry();
		else if (plan.oracleOrder === "import-first") {
			const first = await import(subjectURL);
			pair = { first, second: nativeRequire(subject) };
		} else {
			const first = nativeRequire(subject);
			pair = { first, second: await import(subjectURL) };
		}
		record.first = describe(field(pair, "first"));
		record.second = describe(field(pair, "second"));
		const importFirst = plan.oracleOrder === "import-first";
		const imported = field(pair, importFirst ? "first" : "second");
		const required = field(pair, importFirst ? "second" : "first");
		// The import's value is its namespace's own default when it has one, else the namespace itself.
		const hasDefault = typeof imported === "object" && imported !== null && Object.hasOwn(imported, "default");
		record.identity = (hasDefault ? field(imported, "default") : imported) === required;
		record.outcome = "ok";
		return;
	}
	const entryFile = entryFileOf(plan);
	let namespace: unknown;
	if (side === "loader" && plan.joined) {
		// A second reload: false call that starts with the first joins its load.
		const calls = await Promise.allSettled([load(entryFile), load(entryFile)]);
		const [first, second] = calls;
		record.joined = {
			outcomes: calls.map(call => call.status),
			sameError: first.status === "rejected" && second.status === "rejected" && first.reason === second.reason,
		};
		if (first.status === "rejected") throw first.reason;
		namespace = first.value;
	} else namespace = side === "loader" ? await load(entryFile) : await import(fileUrl(entryFile));
	const value =
		plan.mode === "entry" ? namespace : field(plan.mode === "E" ? namespace : field(namespace, "default"), "value");
	record.entry = describe(namespace);
	record.value = describe(value);
	let again: unknown;
	if (plan.mode === "entry") again = side === "loader" ? await load(entryFile) : await import(fileUrl(entryFile));
	else {
		const reach = field(namespace, "again") ?? field(field(namespace, "default"), "again");
		if (typeof reach !== "function") throw new Error("the entry exports no again function");
		again = await reach();
	}
	record.identity = value === again;
	if (plan.mutation) {
		const lazy = path.join(root, "lazy.js");
		if (plan.mutation === "delete") await fs.unlink(lazy);
		if (plan.mutation === "invalid") await Bun.write(lazy, "export const broken=;\n");
		if (plan.mutation === "add-default") {
			await Bun.write(lazy, 'globalThis.__nkRows.push({event:"lazy"});export const named=1;export default 42;\n');
		}
		if (plan.mutation === "remove-default") {
			await Bun.write(lazy, 'globalThis.__nkRows.push({event:"lazy"});export const named=1;\n');
		}
		if (plan.mutation === "unreadable") {
			await fs.chmod(lazy, 0);
			if (process.getuid?.() === 0) {
				process.setgid?.(65534);
				process.setuid?.(65534);
			}
			record.uidAfterMutation = process.getuid?.() ?? null;
		}
		const later = field(value, "later");
		try {
			if (typeof later !== "function") throw new Error("the subject exports no later function");
			const first = await later();
			const second = await later();
			record.lazy = { outcome: "ok", value: describe(first), identity: first === second };
		} catch (error) {
			record.lazy = { outcome: "native-error", error: errorInfo(error) };
		}
	}
	if (plan.invokeNonmember) {
		const read = field(value, "read");
		if (typeof read !== "function") throw new Error("the subject exports no read function");
		record.nonmemberInvoked = describe(await read());
	}
	record.outcome = "ok";
	if (plan.manifestVariant === "repaired") {
		await Bun.write(path.join(root, "nested/package.json"), '{"type":"module"}\n');
		await fs.copyFile(subject, path.join(root, "nested/repaired.js"));
		record.repaired = await attempt(async () =>
			side === "loader" ? field(await load(REPAIRED_ENTRY), "value") : await import(fileUrl("nested/repaired.js")),
		);
	}
}

async function observe(plan: ChildPlan, side: Side, loader: LoadLegacyPiModule | null, timeoutMs: number) {
	const rows: Json[] = [];
	Reflect.set(globalThis, "__nkRows", rows);
	Reflect.set(globalThis, "__nkDynamicName", "x");
	Reflect.deleteProperty(globalThis, "__nkExtra");
	Reflect.deleteProperty(globalThis, "__nkGate");
	const fileSha256: Record<string, string | null> = {};
	for (const name of plan.files) {
		try {
			const bytes = await Bun.file(path.join(plan.root, name)).bytes();
			fileSha256[name] = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
		} catch {
			// An unreadable file has no hash; the comparison decides whether that is its frozen state.
			fileSha256[name] = null;
		}
	}
	const record: CellRecord = {
		id: plan.id,
		side,
		fileSha256,
		config: {
			NODE_ENV: process.env.NODE_ENV ?? null,
			BUN_ENV: process.env.BUN_ENV ?? null,
			process_browser: describe(Reflect.get(process, "browser")),
		},
		uid: process.getuid?.() ?? null,
		outcome: "native-error",
		events: rows,
		bodyCount: 0,
		completeCount: 0,
		extra: { type: "undefined" },
		unhandled: [],
		recordKeys: [],
		entryKeys: [],
	};
	current = record;
	const timer = Promise.withResolvers<"timeout">();
	const handle = setTimeout(() => timer.resolve("timeout"), timeoutMs);
	try {
		const finished = await Promise.race([
			runCell(record, plan, side, loader).then(() => "done" as const),
			timer.promise,
		]);
		if (finished === "timeout") record.outcome = "timeout";
	} catch (error) {
		record.outcome = "native-error";
		record.error = errorInfo(error);
	} finally {
		clearTimeout(handle);
	}
	record.extra = describe(Reflect.get(globalThis, "__nkExtra"));
	record.bodyCount = countEvents(rows, "body");
	record.completeCount = countEvents(rows, "complete");
	record.recordKeys = cacheKeys(path.join(plan.root, plan.reached));
	record.entryKeys = cacheKeys(path.join(plan.root, entryFileOf(plan)));
	if (plan.route === "module-main" && plan.routeAcquisition === "import") {
		record.selectedFiles = Object.keys(hostRequire.cache)
			.filter(key => key.startsWith(`${plan.root}${path.sep}`))
			.sort();
	}
	current = undefined;
	console.log(`${CELL_MARKER}${JSON.stringify(record)}`);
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

export async function runNativeKindChild(spec: ChildSpec): Promise<void> {
	// Read before any loader module evaluates: a loader module may write names into process.env.
	const setup = environmentSetup(spec.environmentNames);
	if ((spec.side === "loader") !== (spec.loaderPath !== null))
		setup.push("the spec's loader path does not match its side");
	let loader: LoadLegacyPiModule | null = null;
	if (setup.length === 0 && spec.loaderPath !== null) {
		try {
			// The loader path is chosen at run time, after the environment check above.
			const entry = field(await import(spec.loaderPath), "loadLegacyPiModule");
			if (typeof entry !== "function") throw new Error("the loader module exports no loadLegacyPiModule");
			loader = (modulePath, options) => Promise.resolve(Reflect.apply(entry, undefined, [modulePath, options]));
		} catch (error) {
			const facts = errorFacts(error);
			setup.push(`the loader module failed to import: ${facts.name}: ${facts.message}`);
		}
	}
	const bun = { version: Bun.version, revision: Bun.revision, sameExecutable: process.execPath === spec.executable };
	console.log(`${DONE_MARKER}${JSON.stringify({ phase: "start", setup, bun })}`);
	if (setup.length > 0) return;
	const keep = (reason: unknown) => current?.unhandled.push(errorInfo(reason));
	process.on("unhandledRejection", keep);
	process.on("uncaughtException", keep);
	for (const plan of spec.plans) await observe(plan, spec.side, loader, spec.cellTimeoutMs);
	console.log(`${DONE_MARKER}${JSON.stringify({ phase: "end", cells: spec.plans.length })}`);
}
