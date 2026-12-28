/**
 * Verification `c-require-shape`: the `require` that a graph CommonJS file receives as its
 * wrapper argument, against the `require` of a native copy of the same fixture.
 *
 * Each cell writes one strongly CommonJS fixture: `.cjs` files in a `type: commonjs` package,
 * and a host ES module beside them. A native child, which imports no loader module and
 * registers no Bun plugin, acquires the extension entry with `import()`. A production-loader
 * child acquires the same entry file with `loadLegacyPiModule`, in a default load or in a
 * `reload: false` load. The entry imports the CommonJS subject (an ES entry) or requires it (a
 * CommonJS entry). Both children run on this process's Bun executable with a frozen
 * environment allowlist, run the same operations on the subject's actual wrapper `require` and
 * print exactly one receipt. One comparator decides every row: only
 * `Object.getPrototypeOf(require)` and the `cache` getter that it holds may differ from native,
 * and that getter's view lists the CommonJS keys of Bun's cache without its ES-module keys. On a
 * Bun whose `bun:loader` gives the body's `require` the module that Bun made under the subject's
 * record key, a failed `require.resolve` names that key in its `Require stack` line, as a failed
 * `require` does. The loader's `require` is the loader's own function, not Bun's, and no row
 * treats it as Bun's.
 * When `OMP_TEST_REQUIRE_SHAPE_EVIDENCE_OUT` names a directory, every receipt, every compared
 * value, passing or not, and every negative control is appended there as JSON lines.
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import { hasModuleRequire } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/bun-loader";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import {
	acquisitionApi,
	appendEvidence,
	COUNTER_KEY,
	type ChildEnvName,
	type ChildSide,
	type ChildSpec,
	type EntryMode,
	FILES,
	ITEM,
	isEsFixtureKey,
	KNOWN_SPECIFIER,
	type LoadMode,
	LOG_KEY,
	PERMITTED_ITEMS,
	PLANTS,
	type Plant,
	RECORD_MARKER,
} from "../fixtures/legacy-pi-require-shape/child";
import type { Json, JsonObject } from "./legacy-pi-metadata-child";

const roots: string[] = [];
/** Cells that run at once; the children of one cell, which share its environment, run one after another. */
const CELL_POOL = 2;
const CHILD_TIMEOUT_MS = 120_000;
const ROW_TIMEOUT_MS = 600_000;
const CHILD_PATH = path.join(import.meta.dir, "..", "fixtures", "legacy-pi-require-shape", "child.ts");
const LOADER_PATH = url.fileURLToPath(
	import.meta.resolve("@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat"),
);
const EXPECTED_BUN: Json = { version: Bun.version, revision: Bun.revision, sameExecutable: true };
/** The rank of the conforming loader twin that the native-receipt controls start from. */
const CONTROL_RANK = "1700000000000";
/** Text added to a planted observable; no Bun output contains it. */
const PLANT_TEXT = "\u0000planted";
const ACTUAL = "the actual loader child";
/**
 * The loader's record keys and the hidden ES-module keys applied to a native receipt, and the key in a failed
 * `require.resolve` where {@link keyedStack} names it; nothing else changed.
 */
const TWIN = "a conforming loader twin of a real native receipt";
const HIDDEN: Json = { listed: false, has: false, read: { type: "undefined" } };

type CellSpec = { mode: LoadMode; entryMode: EntryMode };
/** A default and a `reload: false` load, of an ES entry importing the subject and a CommonJS entry requiring it. */
const MATRIX: readonly CellSpec[] = (["default", "reload-false"] as const).flatMap(mode =>
	(["import", "require"] as const).map(entryMode => ({ mode, entryMode })),
);
/** The negative controls run in these two cells, which cover both load modes and both entry modes. */
const CONTROL_CELLS: readonly string[] = ["default-import", "reload-false-require"];
const CONTROL_PLANTS = PLANTS.filter((plant): plant is Exclude<Plant, "none"> => plant !== "none");
/** The compared observations that each plant must change: a Proxy, an own property, a write and a delete. */
const PLANT_NAMED: Readonly<Record<Exclude<Plant, "none">, readonly string[]>> = {
	proxy: [ITEM.isProxy],
	"own-cache": [ITEM.ownCache, ITEM.ownKeys],
	"copied-cache": [ITEM.write, ITEM.deleteRecord],
};

type RowName = "shape" | "calls" | "cache" | "override";
/**
 * How a loader observation must relate to native. `equal`: the same value. `keyed-stack`: the
 * value of {@link keyedStack}. `owned`: one record key of the known graph target, of the subject's
 * load. `listed`: exactly the loader host's fixture keys without its ES-module keys, in the host's
 * order. `hidden`: the host ES module's key neither listed, present nor readable through the view.
 */
type Rule = "equal" | "keyed-stack" | "owned" | "listed" | "hidden";
type ItemSpec = { item: string; rule: Rule };
const ROWS: Readonly<Record<RowName, readonly ItemSpec[]>> = {
	shape: [
		{ item: ITEM.ownKeys, rule: "equal" },
		{ item: ITEM.descriptors, rule: "equal" },
		{ item: ITEM.name, rule: "equal" },
		{ item: ITEM.length, rule: "equal" },
		{ item: ITEM.toString, rule: "equal" },
		{ item: ITEM.isProxy, rule: "equal" },
		{ item: ITEM.ownCache, rule: "equal" },
		{ item: ITEM.wrapper, rule: "equal" },
		{ item: ITEM.kind, rule: "equal" },
	],
	calls: [
		{ item: ITEM.callBare, rule: "equal" },
		{ item: ITEM.callMethod, rule: "equal" },
		{ item: ITEM.callCall, rule: "equal" },
		{ item: ITEM.callApply, rule: "equal" },
		{ item: ITEM.construct, rule: "equal" },
		{ item: ITEM.knownEvaluations, rule: "equal" },
		{ item: ITEM.knownKeys, rule: "owned" },
		{ item: ITEM.extensions, rule: "equal" },
		{ item: ITEM.main, rule: "equal" },
		{ item: ITEM.resolveFunction, rule: "equal" },
		{ item: ITEM.resolveKnown, rule: "equal" },
		{ item: ITEM.resolveOutside, rule: "equal" },
		{ item: ITEM.resolveMissing, rule: "keyed-stack" },
		{ item: ITEM.resolvePaths, rule: "equal" },
	],
	cache: [
		{ item: ITEM.firstOutside, rule: "equal" },
		{ item: ITEM.outsideKeys, rule: "equal" },
		{ item: ITEM.listing, rule: "listed" },
		{ item: ITEM.esHidden, rule: "hidden" },
		{ item: ITEM.cjsRead, rule: "equal" },
		{ item: ITEM.write, rule: "equal" },
		{ item: ITEM.deleteRecord, rule: "equal" },
		{ item: ITEM.reevaluate, rule: "equal" },
	],
	override: [
		{ item: ITEM.assignCache, rule: "equal" },
		{ item: ITEM.afterAssign, rule: "equal" },
		{ item: ITEM.deleteCache, rule: "equal" },
		{ item: ITEM.afterDelete, rule: "equal" },
	],
};
const ROW_NAMES: readonly RowName[] = ["shape", "calls", "cache", "override"];
const ROW_ITEMS: readonly string[] = ROW_NAMES.flatMap(row => ROWS[row].map(spec => spec.item));
const ALL_ROWS: readonly string[] = [...ROW_NAMES, "permitted"];

// === Fixture ===

const LOG = `globalThis[Symbol.for(${JSON.stringify(LOG_KEY)})]`;
const COUNTER = `globalThis[Symbol.for(${JSON.stringify(COUNTER_KEY)})]`;
const PACKAGE_JSON = JSON.stringify({ name: "omp-require-shape-fixture", version: "1.0.0", type: "commonjs" });

/** Each fixture file appends its own name to a global log when it evaluates. */
function logLine(file: string): string {
	return `(${LOG} ??= []).push(${JSON.stringify(file)});`;
}

/**
 * The fixture of a cell, written once and read by both children. Each CommonJS file carries
 * the `.cjs` marker in a `type: commonjs` package and holds CommonJS syntax only. The subject
 * exports its wrapper `require` through `arguments` and reaches the known target by a literal
 * `require`. No file reaches the native-fallback dependency or the host ES module.
 */
function fixtureFiles(entryMode: EntryMode): Record<string, string> {
	const files: Record<string, string> = {
		[FILES.packageJson]: `${PACKAGE_JSON}\n`,
		[FILES.subject]: [
			logLine(FILES.subject),
			`const known = require(${JSON.stringify(KNOWN_SPECIFIER)});`,
			"module.exports = {",
			"\tompKind: {",
			"\t\tthisIsExports: this === exports,",
			"\t\targumentsType: typeof arguments,",
			"\t\tmoduleType: typeof module,",
			"\t\texportsType: typeof exports,",
			"\t},",
			"\tompRequire: arguments[1],",
			"\tompRequireIsArgument: require === arguments[1],",
			"\tompModuleRequireIsArgument: module.require === arguments[1],",
			"\tknown,",
			"};",
			"",
		].join("\n"),
		[FILES.known]: [logLine(FILES.known), 'module.exports = { name: "known graph target" };', ""].join("\n"),
		[FILES.outside]: [
			logLine(FILES.outside),
			`${COUNTER} = (${COUNTER} ?? 0) + 1;`,
			`module.exports = { name: "native-fallback dependency", evaluation: ${COUNTER} };`,
			"",
		].join("\n"),
		[FILES.hostEs]: [logLine(FILES.hostEs), 'export const name = "host ES module";', ""].join("\n"),
	};
	if (entryMode === "import") {
		files[FILES.importEntry] = [
			`import subject from ${JSON.stringify(`./${FILES.subject}`)};`,
			logLine(FILES.importEntry),
			"export { subject };",
			"",
		].join("\n");
	} else {
		files[FILES.requireEntry] = [
			logLine(FILES.requireEntry),
			`module.exports = { subject: require(${JSON.stringify(`./${FILES.subject}`)}) };`,
			"",
		].join("\n");
	}
	return files;
}

type CellPlan = CellSpec & {
	id: string;
	dir: string;
	root: string;
	environment: string;
	entryFile: string;
	entryPath: string;
	files: Readonly<Record<string, string>>;
	hashes: Record<string, string>;
};

let cellsPromise: Promise<CellPlan[]> | undefined;

/** One fixture root, environment and runner directory per cell; the controls reuse their cells. */
function cells(): Promise<CellPlan[]> {
	cellsPromise ??= (async () => {
		const base = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-require-shape-")));
		roots.push(base);
		return Promise.all(
			MATRIX.map(async (spec): Promise<CellPlan> => {
				const id = `${spec.mode}-${spec.entryMode}`;
				const dir = path.join(base, id);
				const root = path.join(dir, "fixture");
				const environment = path.join(dir, "environment");
				const entryFile = spec.entryMode === "import" ? FILES.importEntry : FILES.requireEntry;
				const entryPath = path.join(root, entryFile);
				const files = fixtureFiles(spec.entryMode);
				await Promise.all(
					Object.entries(files).map(([name, content]) => Bun.write(path.join(root, name), content)),
				);
				const directories = ["home", "tmp", "cache"].map(name => path.join(environment, name));
				directories.push(path.join(dir, "runners"));
				await Promise.all(directories.map(target => fs.promises.mkdir(target, { recursive: true })));
				const hashes: Record<string, string> = {};
				for (const [name, content] of Object.entries(files)) {
					hashes[name] = new Bun.CryptoHasher("sha256").update(content).digest("hex");
				}
				return { ...spec, id, dir, root, environment, entryFile, entryPath, files, hashes };
			}),
		);
	})();
	return cellsPromise;
}

/**
 * The frozen allowlist: fixture-owned directories and fixed values, nothing from this process's
 * environment. Both children of a cell share it, so `require.resolve.paths` reads one home.
 */
function childEnvironment(cell: CellPlan): Readonly<Record<ChildEnvName, string>> {
	return Object.freeze({
		HOME: path.join(cell.environment, "home"),
		TMPDIR: path.join(cell.environment, "tmp"),
		XDG_CACHE_HOME: path.join(cell.environment, "cache"),
		BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
		NO_COLOR: "1",
		TZ: "UTC",
		LANG: "C.UTF-8",
		LC_ALL: "C.UTF-8",
	});
}

// === Children and receipts ===

type ChildOutcome = {
	cell: string;
	side: ChildSide;
	plant: Plant;
	record: JsonObject | null;
	setup: string[];
	stdoutSha256: string;
	bytes: number;
};
type CellRuns = { cell: CellPlan; native: ChildOutcome; loader: ChildOutcome };

function isJsonObject(value: Json | undefined): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function at(value: Json | undefined, ...keys: readonly (string | number)[]): Json | undefined {
	let current = value;
	for (const key of keys) {
		if (typeof key === "number") current = Array.isArray(current) ? current[key] : undefined;
		else current = isJsonObject(current) ? current[key] : undefined;
	}
	return current;
}

function strings(value: Json | undefined): string[] | null {
	if (!Array.isArray(value)) return null;
	const list: string[] = [];
	for (const item of value) {
		if (typeof item !== "string") return null;
		list.push(item);
	}
	return list;
}

function same(left: Json | undefined, right: Json | undefined): boolean {
	return Bun.deepEquals(left, right, true);
}

function brief(value: Json | undefined): string {
	const shown = value === undefined ? "absent" : JSON.stringify(value);
	return shown.length > 240 ? `${shown.slice(0, 240)}…` : shown;
}

/** The path of the first difference, for messages. */
function firstDifference(left: Json | undefined, right: Json | undefined, where = ""): string {
	if (Array.isArray(left) && Array.isArray(right)) {
		for (let index = 0; index < Math.max(left.length, right.length); index++) {
			if (!same(left[index], right[index])) return firstDifference(left[index], right[index], `${where}[${index}]`);
		}
	} else if (isJsonObject(left) && isJsonObject(right)) {
		for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
			if (!same(left[key], right[key])) return firstDifference(left[key], right[key], `${where}.${key}`);
		}
	}
	return where;
}

/** Names only: the child reports which names were outside the allowlist, never a value. */
function recordSetupReasons(record: JsonObject): string[] {
	const setup = record.setup;
	if (at(setup, "ok") === true) return [];
	const unexpected = strings(at(setup, "unexpected")) ?? [];
	const missing = strings(at(setup, "missing")) ?? [];
	const names =
		unexpected.length > 0 || missing.length > 0
			? `: names outside the frozen allowlist: ${unexpected.join(", ") || "none"}; allowlisted names missing: ${missing.join(", ") || "none"}`
			: "";
	const reason = at(setup, "reason");
	return [`${typeof reason === "string" ? reason : "setup"} refused${names}`];
}

/** A receipt that did not come from a child, such as a conforming twin or a planted copy. */
function recordOutcome(cell: string, side: ChildSide, plant: Plant, record: JsonObject): ChildOutcome {
	return { cell, side, plant, record, setup: recordSetupReasons(record), stdoutSha256: "", bytes: 0 };
}

/** Exactly one well-formed receipt, or failed setup. */
function parseChild(
	cell: string,
	side: ChildSide,
	plant: Plant,
	stdout: string,
	stderr: string,
	exitCode: number,
	timedOut: boolean,
): ChildOutcome {
	const setup: string[] = [];
	const base = {
		cell,
		side,
		plant,
		stdoutSha256: new Bun.CryptoHasher("sha256").update(stdout).digest("hex"),
		bytes: Buffer.byteLength(stdout),
	};
	if (timedOut) setup.push(`timed out after ${CHILD_TIMEOUT_MS} ms`);
	if (exitCode !== 0) setup.push(`exited with ${exitCode}: ${stderr.trim().slice(-2000)}`);
	const receipts = stdout.split("\n").filter(line => line.startsWith(RECORD_MARKER));
	if (receipts.length !== 1) {
		return { ...base, record: null, setup: [...setup, `printed ${receipts.length} receipts, not exactly one`] };
	}
	let record: Json;
	try {
		record = JSON.parse((receipts[0] ?? "").slice(RECORD_MARKER.length));
	} catch (error) {
		return { ...base, record: null, setup: [...setup, `printed an unreadable receipt: ${String(error)}`] };
	}
	if (
		!isJsonObject(record) ||
		!isJsonObject(record.setup) ||
		!isJsonObject(record.observations) ||
		!isJsonObject(record.permitted)
	) {
		return { ...base, record: null, setup: [...setup, "printed a receipt of another shape"] };
	}
	return { ...base, record, setup: [...setup, ...recordSetupReasons(record)] };
}

let runnerCount = 0;

/** One child process: the runner, the cell's frozen environment and the cell's fixture files. */
async function runChild(
	cell: CellPlan,
	side: ChildSide,
	plant: Plant,
	env: Readonly<Record<string, string>> = childEnvironment(cell),
): Promise<ChildOutcome> {
	const spec: ChildSpec = {
		side,
		cell: cell.id,
		plant,
		mode: cell.mode,
		entryMode: cell.entryMode,
		executable: process.execPath,
		loaderPath: side === "loader" ? LOADER_PATH : null,
		root: cell.root,
		entryPath: cell.entryPath,
		files: Object.keys(cell.files),
	};
	const runner = path.join(cell.dir, "runners", `${side}-${plant}-${++runnerCount}.mjs`);
	// The runner imports the child module only; the loader child imports the loader after its environment check.
	const source = [
		`import { runRequireShapeChild } from ${JSON.stringify(CHILD_PATH)};`,
		`await runRequireShapeChild(${JSON.stringify(spec)});`,
		"",
	].join("\n");
	await Bun.write(runner, source);
	// The spawn timeout only stops a hung child; a stopped child is failed setup.
	const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", runner], {
		cwd: cell.dir,
		env,
		stdout: "pipe",
		stderr: "pipe",
		timeout: CHILD_TIMEOUT_MS,
		killSignal: "SIGKILL",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return parseChild(cell.id, side, plant, stdout, stderr, exitCode, child.signalCode === "SIGKILL");
}

async function inPool<T>(tasks: readonly (() => Promise<T>)[], size: number): Promise<T[]> {
	const results: T[] = [];
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < tasks.length) {
			const index = next++;
			results[index] = await tasks[index]();
		}
	};
	await Promise.all(Array.from({ length: Math.min(size, tasks.length) }, worker));
	return results;
}

async function recordReceipts(children: readonly ChildOutcome[]): Promise<void> {
	for (const child of children) await appendEvidence({ kind: "receipt", ...child });
}

let mainRunsPromise: Promise<Map<string, CellRuns>> | undefined;

/** The unplanted native and loader children of every cell. */
function mainRuns(): Promise<Map<string, CellRuns>> {
	mainRunsPromise ??= (async () => {
		const runs = await inPool(
			(await cells()).map(cell => async (): Promise<CellRuns> => {
				const native = await runChild(cell, "native", "none");
				const loader = await runChild(cell, "loader", "none");
				return { cell, native, loader };
			}),
			CELL_POOL,
		);
		await recordReceipts(runs.flatMap(run => [run.native, run.loader]));
		return new Map(runs.map((run): [string, CellRuns] => [run.cell.id, run]));
	})();
	return mainRunsPromise;
}

function runKey(cell: string, side: ChildSide, plant: Plant): string {
	return `${cell}/${side}/${plant}`;
}

let controlRunsPromise: Promise<Map<string, ChildOutcome>> | undefined;

/** Each plant applied to the actual native and the actual loader `require` of each control cell. */
function controlRuns(): Promise<Map<string, ChildOutcome>> {
	controlRunsPromise ??= (async () => {
		const plans = (await cells()).filter(cell => CONTROL_CELLS.includes(cell.id));
		const runs = await inPool(
			plans.map(cell => async (): Promise<ChildOutcome[]> => {
				const children: ChildOutcome[] = [];
				for (const plant of CONTROL_PLANTS) {
					children.push(await runChild(cell, "native", plant), await runChild(cell, "loader", plant));
				}
				return children;
			}),
			CELL_POOL,
		);
		const children = runs.flat();
		await recordReceipts(children);
		const byKey = new Map<string, ChildOutcome>();
		for (const child of children) byKey.set(runKey(child.cell, child.side, child.plant), child);
		return byKey;
	})();
	return controlRunsPromise;
}

async function cellRuns(id: string): Promise<CellRuns> {
	const run = (await mainRuns()).get(id);
	if (!run) throw new Error(`failed setup: no children of ${id}`);
	return run;
}

// === Comparator ===

type ItemComparison = {
	row: string;
	item: string;
	rule: string;
	native: Json;
	loader: Json;
	expected: Json;
	verdict: "equal" | "differs" | "permitted";
};
type CellComparison = {
	cell: string;
	source: string;
	plants: { native: Plant; loader: Plant };
	setup: string[];
	items: ItemComparison[];
};

/** The rank of a load-owned record key of `file`, in either key family. */
function keyRank(key: string, file: string): string | null {
	const match = /^(.*)\?(?:mtime|omp-context)=(\d+)$/.exec(key);
	return match !== null && match[1] === file ? (match[2] ?? null) : null;
}

/** The rank of the loader child's load, from the record key of its subject. */
function loadRank(record: JsonObject): string | null {
	for (const key of strings(at(record, "keys", "subject")) ?? []) {
		const rank = keyRank(key, FILES.subject);
		if (rank !== null) return rank;
	}
	return null;
}

/** The query name of a load's record keys: `mtime` in a default load, `omp-context` in a `reload: false` load. */
function keyFamily(mode: LoadMode): string {
	return mode === "default" ? "mtime" : "omp-context";
}

/** The subject's record key of `family` in a loader receipt, or null. */
function subjectKey(record: JsonObject, family: string): string | null {
	const prefix = `${FILES.subject}?${family}=`;
	const keys = strings(at(record, "keys", "subject")) ?? [];
	return keys.find(key => key.startsWith(prefix) && keyRank(key, FILES.subject) !== null) ?? null;
}

const STACK_LINE = "\nRequire stack:\n- ";

/**
 * `native`, a failed `require.resolve` from the subject, as the loader must give it. Where the
 * loader builds the body's `require` on the module that Bun made under the subject's record key
 * ({@link hasModuleRequire}), Bun's own resolve names that key, of the family of the cell's load
 * mode, in the message's one `Require stack` line, as a failed `require` names it; the rest of the
 * value stays native. Elsewhere it is `native`.
 */
function keyedStack(native: Json, loaderRecord: JsonObject, mode: LoadMode): Json {
	const message = at(native, "error", "message");
	const key = subjectKey(loaderRecord, keyFamily(mode));
	if (!hasModuleRequire || !isJsonObject(native) || typeof message !== "string" || key === null) return native;
	const start = message.lastIndexOf(STACK_LINE);
	const stack = start < 0 ? "" : message.slice(start + STACK_LINE.length);
	if (stack.includes("\n") || path.basename(stack) !== FILES.subject) return native;
	return withValue(native, ["error", "message"], `${message}${key.slice(FILES.subject.length)}`);
}

function judge(
	spec: ItemSpec,
	native: Json,
	loader: Json,
	loaderRecord: JsonObject,
	mode: LoadMode,
): { expected: Json; pass: boolean } {
	switch (spec.rule) {
		case "equal":
			return { expected: native, pass: same(native, loader) };
		case "keyed-stack": {
			const expected = keyedStack(native, loaderRecord, mode);
			return { expected, pass: same(loader, expected) };
		}
		case "owned": {
			const rank = loadRank(loaderRecord);
			const wellFormed = isJsonObject(loader) && same(Object.keys(loader), ["ok", "value"]) && loader.ok === true;
			const keys = wellFormed ? strings(at(loader, "value")) : null;
			const only = keys !== null && keys.length === 1 ? keys[0] : undefined;
			return {
				expected: `one key ${FILES.known}?<mtime|omp-context>=${rank ?? "<the rank of the subject's record key>"}`,
				pass: rank !== null && only !== undefined && keyRank(only, FILES.known) === rank,
			};
		}
		case "listed": {
			const hostKeys = strings(at(loaderRecord, "hostKeys")) ?? [];
			const expected: Json = { ok: true, value: hostKeys.filter(key => !isEsFixtureKey(key)) };
			return { expected, pass: same(loader, expected) };
		}
		case "hidden": {
			const expected: Json = { ok: true, value: HIDDEN };
			return { expected, pass: same(loader, expected) };
		}
	}
}

/** Failed setup of a receipt: its labels, Bun build, fixture bytes, load, fixture log, host cache and observations. */
function receiptSetup(cell: CellPlan, child: ChildOutcome): string[] {
	const record = child.record;
	if (!record || at(record, "setup", "ok") !== true) return [];
	const reasons: string[] = [];
	const labels: Readonly<Record<string, string>> = {
		side: child.side,
		cell: cell.id,
		plant: child.plant,
		mode: cell.mode,
		entryMode: cell.entryMode,
		acquisition: acquisitionApi(child.side, cell.mode),
	};
	for (const [key, value] of Object.entries(labels)) {
		if (record[key] !== value) reasons.push(`the receipt names ${key} ${brief(record[key])}, not ${value}`);
	}
	if (!same(record.bun, EXPECTED_BUN)) reasons.push(`ran another Bun build or executable: ${brief(record.bun)}`);
	if (!same(record.fixtureHashes, cell.hashes)) {
		reasons.push(`read other fixture bytes: ${brief(record.fixtureHashes)}`);
	}
	if (record.observationError !== null) reasons.push(`stopped observing: ${brief(record.observationError)}`);
	if (at(record.load, "ok") !== true) {
		const error = brief(at(record.load, "error"));
		reasons.push(
			child.side === "loader"
				? `no loader-produced require: the load failed: ${error}`
				: `the native twin did not load: ${error}`,
		);
		return reasons;
	}
	if (record.reached !== true) {
		reasons.push("the subject exported no wrapper require");
		return reasons;
	}
	// The native-fallback dependency is not required here: a loader that does not reach it differs from native.
	const log = strings(record.fixtureLog) ?? [];
	for (const file of [cell.entryFile, FILES.subject, FILES.known, FILES.hostEs]) {
		if (!log.includes(file)) {
			reasons.push(`the fixture log holds no evaluation of ${file}: ${brief(record.fixtureLog)}`);
		}
	}
	if (at(record.hostEsLoad, "ok") !== true) {
		reasons.push(`the host ES module did not load: ${brief(record.hostEsLoad)}`);
	}
	if (!(strings(record.hostKeys) ?? []).includes(FILES.hostEs)) {
		reasons.push(`the host require.cache has no plain key of ${FILES.hostEs}, so hiding it proves nothing`);
	}
	for (const item of ROW_ITEMS) {
		if (at(record, "observations", item) === undefined) reasons.push(`malformed receipt: no ${item}`);
	}
	for (const item of PERMITTED_ITEMS) {
		if (at(record, "permitted", item) === undefined) reasons.push(`malformed receipt: no ${item}`);
	}
	return reasons;
}

/** The native twin ran natively, as CommonJS, and its own cache rows show a live host cache. */
function nativeTwinSetup(cell: CellPlan, record: JsonObject): string[] {
	const reasons: string[] = [];
	const groups: readonly (readonly [string, string])[] = [
		["entry", cell.entryFile],
		["subject", FILES.subject],
		["known", FILES.known],
		["outside", FILES.outside],
		["hostEs", FILES.hostEs],
	];
	for (const [group, file] of groups) {
		const keys = at(record, "keys", group);
		if (!same(keys, [file])) {
			reasons.push(`the native twin's ${group} key is not the plain path ${file}: ${brief(keys)}`);
		}
	}
	const kind = at(record, "observations", ITEM.kind, "value");
	const commonJs = ["argumentsType", "moduleType", "exportsType"].every(field =>
		same(at(kind, field), { type: "string", value: "object" }),
	);
	if (!commonJs) reasons.push(`the native twin did not run the subject as CommonJS: ${brief(kind)}`);
	const live: readonly (readonly [string, string, boolean])[] = [
		[ITEM.write, "hostRecordIsWritten", true],
		[ITEM.deleteRecord, "hostHasAfter", false],
		[ITEM.reevaluate, "freshExports", true],
	];
	for (const [item, field, value] of live) {
		const observed = at(record, "observations", item, "value", field);
		if (observed !== value) {
			reasons.push(`the native twin's ${item} shows no live host cache (${field}: ${brief(observed)})`);
		}
	}
	return reasons;
}

/** The comparator: failed setup, or every compared item with its native, loader and expected value. */
function compareCell(cell: CellPlan, native: ChildOutcome, loader: ChildOutcome, source: string): CellComparison {
	const result: CellComparison = {
		cell: cell.id,
		source,
		plants: { native: native.plant, loader: loader.plant },
		setup: [],
		items: [],
	};
	for (const child of [native, loader]) {
		for (const reason of [...child.setup, ...receiptSetup(cell, child)]) {
			result.setup.push(`${child.side}: ${reason}`);
		}
	}
	const nativeRecord = native.record;
	const loaderRecord = loader.record;
	if (result.setup.length > 0 || !nativeRecord || !loaderRecord) return result;
	for (const reason of nativeTwinSetup(cell, nativeRecord)) result.setup.push(`native: ${reason}`);
	if (result.setup.length > 0) return result;
	for (const row of ROW_NAMES) {
		for (const spec of ROWS[row]) {
			const nativeValue = at(nativeRecord, "observations", spec.item) ?? null;
			const loaderValue = at(loaderRecord, "observations", spec.item) ?? null;
			const { expected, pass } = judge(spec, nativeValue, loaderValue, loaderRecord, cell.mode);
			result.items.push({
				row,
				item: spec.item,
				rule: spec.rule,
				native: nativeValue,
				loader: loaderValue,
				expected,
				verdict: pass ? "equal" : "differs",
			});
		}
	}
	for (const item of PERMITTED_ITEMS) {
		result.items.push({
			row: "permitted",
			item,
			rule: "permitted: Object.getPrototypeOf(require) or its cache getter",
			native: at(nativeRecord, "permitted", item) ?? null,
			loader: at(loaderRecord, "permitted", item) ?? null,
			expected: null,
			verdict: "permitted",
		});
	}
	return result;
}

function differencesOf(comparison: CellComparison, row?: string): ItemComparison[] {
	return comparison.items.filter(item => item.verdict === "differs" && (row === undefined || item.row === row));
}

function failureLines(comparisons: readonly CellComparison[], row: string): string[] {
	const lines: string[] = [];
	for (const comparison of comparisons) {
		for (const reason of comparison.setup) lines.push(`failed setup ${comparison.cell}: ${reason}`);
		for (const item of differencesOf(comparison, row)) {
			lines.push(
				`differs ${comparison.cell} ${item.item}${firstDifference(item.expected, item.loader)}: native ${brief(item.native)}; loader ${brief(item.loader)}; expected ${brief(item.expected)}`,
			);
		}
	}
	return lines;
}

function verdictText(result: CellComparison): string {
	if (result.setup.length > 0) return `failed setup (${result.setup.slice(0, 3).join("; ")})`;
	const differs = differencesOf(result);
	return differs.length > 0 ? `differs at ${differs.map(item => item.item).join(", ")}` : "accepted";
}

/** A comparison as evidence: its setup and every item of the named rows, passing or not. */
function evidenceView(comparison: CellComparison, rows: readonly string[]): JsonObject {
	return { ...comparison, items: comparison.items.filter(item => rows.includes(item.row)) };
}

let executableDigestPromise: Promise<string> | undefined;
function executableDigest(): Promise<string> {
	executableDigestPromise ??= (async () => {
		const hasher = new Bun.CryptoHasher("sha256");
		for await (const chunk of Bun.file(process.execPath).stream()) hasher.update(chunk);
		return hasher.digest("hex");
	})();
	return executableDigestPromise;
}

async function expectRow(row: RowName): Promise<void> {
	const runs = [...(await mainRuns()).values()];
	const comparisons = runs.map(run => compareCell(run.cell, run.native, run.loader, ACTUAL));
	const failures = failureLines(comparisons, row);
	const rows = row === "shape" ? [row, "permitted"] : [row];
	await appendEvidence({
		kind: "row",
		row,
		bun: { version: Bun.version, revision: Bun.revision },
		executableSha256: await executableDigest(),
		cells: comparisons.map(comparison => evidenceView(comparison, rows)),
		failures,
	});
	const summary = { case: `c-require-shape ${row}`, cells: comparisons.length, failures: failures.length };
	console.info(JSON.stringify(summary));
	expect(failures.slice(0, 100), `${failures.length} failure line(s)`).toEqual([]);
}

// === Negative controls ===

/**
 * A loader receipt that the comparator accepts, built from a real native receipt: the graph
 * files take the twin's record keys, the view lists no ES-module key, and a failed
 * `require.resolve` names the subject's key where {@link keyedStack} does. Nothing else changes.
 */
function conformingTwin(cell: CellPlan, native: JsonObject): JsonObject {
	const twin = structuredClone(native);
	twin.side = "loader";
	twin.acquisition = acquisitionApi("loader", cell.mode);
	const family = keyFamily(cell.mode);
	const graphFiles: readonly string[] = [cell.entryFile, FILES.subject, FILES.known];
	const keyed = (list: Json | undefined): string[] =>
		(strings(list) ?? []).map(key => (graphFiles.includes(key) ? `${key}?${family}=${CONTROL_RANK}` : key));
	const keys = twin.keys;
	if (isJsonObject(keys)) for (const group of Object.keys(keys)) keys[group] = keyed(keys[group]);
	twin.hostKeys = keyed(twin.hostKeys);
	const observations = twin.observations;
	if (isJsonObject(observations)) {
		const known = observations[ITEM.knownKeys];
		if (at(known, "ok") === true) observations[ITEM.knownKeys] = { ok: true, value: keyed(at(known, "value")) };
		const listing = observations[ITEM.listing];
		if (at(listing, "ok") === true) {
			const listed = (strings(at(listing, "value")) ?? []).filter(key => !isEsFixtureKey(key));
			observations[ITEM.listing] = { ok: true, value: keyed(listed) };
		}
		observations[ITEM.esHidden] = { ok: true, value: HIDDEN };
		observations[ITEM.resolveMissing] = keyedStack(observations[ITEM.resolveMissing] ?? null, twin, cell.mode);
	}
	return twin;
}

function setAt(root: JsonObject, keys: readonly (string | number)[], value: Json): void {
	const parent = at(root, ...keys.slice(0, -1));
	const last = keys[keys.length - 1];
	if (typeof last === "number" && Array.isArray(parent)) parent[last] = value;
	else if (typeof last === "string" && isJsonObject(parent)) parent[last] = value;
	else throw new Error(`failed setup: no observable at ${keys.join(" / ")}`);
}

function withValue(record: JsonObject, keys: readonly (string | number)[], value: Json): JsonObject {
	const copy = structuredClone(record);
	setAt(copy, keys, value);
	return copy;
}

type Change = { label: string; path: (string | number)[]; value: Json };

function plantedValues(node: Json): Json[] {
	if (typeof node === "string") return [`${node}${PLANT_TEXT}`];
	if (typeof node === "number") return [node + 1];
	if (typeof node === "boolean") return [!node];
	if (node === null) return [PLANT_TEXT];
	if (Array.isArray(node)) {
		const values: Json[] = [[...node, PLANT_TEXT]];
		if (node.length > 0) values.push(node.slice(0, -1));
		const reversed = [...node].reverse();
		if (!same(reversed, node)) values.push(reversed);
		return values;
	}
	const values: Json[] = [{ ...node, ompPlanted: true }];
	for (const key of Object.keys(node)) {
		const rest = { ...node };
		delete rest[key];
		values.push(rest);
	}
	return values;
}

/**
 * One change per observable under `where`: each leaf changed, each list extended, shortened and
 * reordered, and each object given and stripped of a field.
 */
function leafChanges(node: Json, where: (string | number)[]): Change[] {
	const changes: Change[] = [];
	const visit = (value: Json, keys: (string | number)[]): void => {
		for (const planted of plantedValues(value)) {
			changes.push({ label: `${keys.join(" / ")} := ${brief(planted)}`, path: keys, value: planted });
		}
		if (Array.isArray(value)) value.forEach((item, index) => visit(item, [...keys, index]));
		else if (isJsonObject(value)) for (const [key, item] of Object.entries(value)) visit(item, [...keys, key]);
	};
	visit(node, where);
	return changes;
}

/**
 * `rejected`, or why a control proves nothing: a baseline that already differs or failed setup
 * (an unrelated failure cannot prove a plant), a planted run that failed setup (a refusal is no
 * rejection), or a named observation that the plant did not change.
 */
function controlVerdict(named: readonly string[], baseline: CellComparison, planted: CellComparison): string {
	const unclean = [...baseline.setup, ...differencesOf(baseline).map(item => item.item)];
	if (unclean.length > 0) return `not proven: the unplanted baseline is not clean (${unclean.slice(0, 6).join("; ")})`;
	if (planted.setup.length > 0) {
		return `not proven: the planted run failed setup (${planted.setup.slice(0, 3).join("; ")})`;
	}
	const changed = new Set(differencesOf(planted).map(item => item.item));
	const missing = named.filter(item => !changed.has(item));
	return missing.length === 0 ? "rejected" : `not rejected at ${missing.join(", ")}`;
}

/** The control cell's main children and its conforming twin, which the comparator must accept. */
async function twinBaseline(id: string): Promise<{ run: CellRuns; twin: JsonObject; baseline: CellComparison }> {
	const run = await cellRuns(id);
	if (!run.native.record) throw new Error(`failed setup: the ${id} native child: ${run.native.setup.join("; ")}`);
	const twin = conformingTwin(run.cell, run.native.record);
	const baseline = compareCell(run.cell, run.native, recordOutcome(id, "loader", "none", twin), TWIN);
	return { run, twin, baseline };
}

afterAll(async () => {
	for (const root of roots) await removeWithRetries(root);
});

describe("c-require-shape: the require of a graph CommonJS file against native Bun", () => {
	it(
		"keeps native own property names, descriptors, name, length, Function.prototype.toString and non-Proxy status",
		async () => {
			await expectRow("shape");
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"calls and constructs like native require, owns the known graph target and reads native extensions, main and resolve",
		async () => {
			await expectRow("calls");
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"keeps a live require.cache view that hides ES-module keys and re-evaluates a native-fallback dependency after a delete",
		async () => {
			await expectRow("cache");
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"keeps Bun's native cache setter: an assigned cache is an own property and deleting it restores the inherited view",
		async () => {
			await expectRow("override");
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"rejects a Proxy, an initially own cache property and a copied cache planted on the actual loader require",
		async () => {
			const planted = await controlRuns();
			const failures: string[] = [];
			const controls: JsonObject[] = [];
			for (const id of CONTROL_CELLS) {
				const run = await cellRuns(id);
				const baseline = compareCell(run.cell, run.native, run.loader, ACTUAL);
				for (const plant of CONTROL_PLANTS) {
					const loader = planted.get(runKey(id, "loader", plant));
					if (!loader) throw new Error(`failed setup: no planted loader child of ${id} ${plant}`);
					const result = compareCell(run.cell, run.native, loader, ACTUAL);
					const verdict = controlVerdict(PLANT_NAMED[plant], baseline, result);
					if (verdict !== "rejected") failures.push(`${id} ${plant}: ${verdict}`);
					controls.push({
						cell: id,
						plant,
						named: [...PLANT_NAMED[plant]],
						verdict,
						baseline: evidenceView(baseline, ALL_ROWS),
						planted: evidenceView(result, ALL_ROWS),
					});
				}
			}
			await appendEvidence({ kind: "control", source: ACTUAL, controls, failures });
			expect(failures).toEqual([]);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"rejects the same plants and the verification negatives on real native receipts with a conforming loader twin",
		async () => {
			const planted = await controlRuns();
			const failures: string[] = [];
			const controls: JsonObject[] = [];
			for (const id of CONTROL_CELLS) {
				const { run, twin, baseline } = await twinBaseline(id);
				const cases: { label: string; named: readonly string[]; loader: ChildOutcome }[] = [];
				for (const plant of CONTROL_PLANTS) {
					const native = planted.get(runKey(id, "native", plant));
					if (!native?.record || native.setup.length > 0) {
						const reasons = native ? native.setup.join("; ") : "no child ran";
						failures.push(`${id} ${plant}: failed setup of the planted native child: ${reasons}`);
						continue;
					}
					const loader = recordOutcome(id, "loader", plant, conformingTwin(run.cell, native.record));
					cases.push({ label: `${plant} planted on the native require`, named: PLANT_NAMED[plant], loader });
				}
				// A view that lists the host ES module's key where the host cache holds it.
				const listed = (strings(twin.hostKeys) ?? []).filter(key => !isEsFixtureKey(key) || key === FILES.hostEs);
				const listing = withValue(twin, ["observations", ITEM.listing, "value"], listed);
				cases.push({
					label: "a cache view that lists an ES-module key",
					named: [ITEM.listing],
					loader: recordOutcome(id, "loader", "none", listing),
				});
				const kept = withValue(twin, ["observations", ITEM.deleteRecord, "value", "hostHasAfter"], true);
				cases.push({
					label: "a delete that leaves the host record",
					named: [ITEM.deleteRecord],
					loader: recordOutcome(id, "loader", "none", kept),
				});
				for (const { label, named, loader } of cases) {
					const result = compareCell(run.cell, run.native, loader, TWIN);
					const verdict = controlVerdict(named, baseline, result);
					if (verdict !== "rejected") failures.push(`${id} ${label}: ${verdict}`);
					controls.push({
						cell: id,
						label,
						named: [...named],
						verdict,
						baseline: evidenceView(baseline, ALL_ROWS),
						planted: evidenceView(result, ALL_ROWS),
					});
				}
			}
			await appendEvidence({ kind: "control", source: TWIN, controls, failures });
			expect(failures).toEqual([]);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"rejects every planted compared observable and accepts changes confined to the prototype and its cache getter",
		async () => {
			const failures: string[] = [];
			const counts: JsonObject = {};
			for (const id of CONTROL_CELLS) {
				const { run, twin, baseline } = await twinBaseline(id);
				if (baseline.setup.length > 0 || differencesOf(baseline).length > 0) {
					failures.push(`${id}: failed setup: the comparator rejects the twin: ${verdictText(baseline)}`);
					continue;
				}
				let compared = 0;
				let permitted = 0;
				for (const item of ROW_ITEMS) {
					for (const change of leafChanges(at(twin, "observations", item) ?? null, ["observations", item])) {
						compared++;
						const planted = recordOutcome(id, "loader", "none", withValue(twin, change.path, change.value));
						const result = compareCell(run.cell, run.native, planted, TWIN);
						if (result.setup.length > 0 || differencesOf(result).length === 0) {
							failures.push(`${id} ${change.label}: ${verdictText(result)}`);
						}
					}
				}
				for (const item of PERMITTED_ITEMS) {
					for (const change of leafChanges(at(twin, "permitted", item) ?? null, ["permitted", item])) {
						permitted++;
						const planted = recordOutcome(id, "loader", "none", withValue(twin, change.path, change.value));
						const result = compareCell(run.cell, run.native, planted, TWIN);
						if (result.setup.length > 0 || differencesOf(result).length > 0) {
							failures.push(`${id} a permitted change ${change.label}: ${verdictText(result)}`);
						}
					}
				}
				counts[id] = { compared, permitted };
			}
			await appendEvidence({ kind: "sweep", source: TWIN, counts, failures });
			const message = `${failures.length} plant(s) escaped or were refused: ${brief(counts)}`;
			expect(failures.slice(0, 100), message).toEqual([]);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"reports a refused environment, a malformed receipt, another Bun build, other fixture bytes or a failed load as failed setup",
		async () => {
			const id = CONTROL_CELLS[0] ?? "";
			const run = await cellRuns(id);
			const native = run.native.record;
			const loader = run.loader.record;
			const baseSetup = [...run.native.setup, ...run.loader.setup];
			if (!native || !loader || baseSetup.length > 0) {
				throw new Error(`failed setup: the ${id} receipts: ${baseSetup.join("; ")}`);
			}
			const baseline = compareCell(run.cell, run.native, run.loader, ACTUAL);
			expect(baseline.setup, `failed setup: unplanted ${id}: ${baseline.setup.join("; ")}`).toEqual([]);
			const { TZ: _dropped, ...kept } = childEnvironment(run.cell);
			const refused = await runChild(
				run.cell,
				"native",
				"none",
				Object.freeze({ ...kept, OMP_REQUIRE_SHAPE_UNEXPECTED: "fixture" }),
			);
			const receipt = `${RECORD_MARKER}${JSON.stringify(loader)}`;
			const unobserved = structuredClone(loader);
			if (isJsonObject(unobserved.observations)) delete unobserved.observations[ITEM.isProxy];
			const failedLoad = withValue(loader, ["load"], {
				ok: false,
				error: {
					thrownType: "object",
					name: "SyntaxError",
					constructorName: "SyntaxError",
					message: "planted load failure",
					hasCode: false,
					code: null,
				},
			});
			const log = (strings(loader.fixtureLog) ?? []).filter(file => file !== FILES.subject);
			const servedNative = withValue(native, ["keys", "known"], [`${FILES.known}?mtime=1`]);
			const asLoader = (record: JsonObject): ChildOutcome => recordOutcome(id, "loader", "none", record);
			const cases: { label: string; native: ChildOutcome; loader: ChildOutcome }[] = [
				{ label: "a native child outside the environment allowlist", native: refused, loader: run.loader },
				{ label: "no receipt", native: run.native, loader: parseChild(id, "loader", "none", "\n", "", 0, false) },
				{
					label: "two receipts",
					native: run.native,
					loader: parseChild(id, "loader", "none", `${receipt}\n${receipt}\n`, "", 0, false),
				},
				{
					label: "an unreadable receipt",
					native: run.native,
					loader: parseChild(id, "loader", "none", `${RECORD_MARKER}{\n`, "", 0, false),
				},
				{
					label: "another Bun revision",
					native: run.native,
					loader: asLoader(withValue(loader, ["bun", "revision"], `${Bun.revision}${PLANT_TEXT}`)),
				},
				{
					label: "other fixture bytes",
					native: run.native,
					loader: asLoader(withValue(loader, ["fixtureHashes", FILES.subject], "0".repeat(64))),
				},
				{ label: "a failed loader load", native: run.native, loader: asLoader(failedLoad) },
				{
					label: "a fixture log without the subject",
					native: run.native,
					loader: asLoader(withValue(loader, ["fixtureLog"], log)),
				},
				{ label: "a receipt without an observation", native: run.native, loader: asLoader(unobserved) },
				{
					label: "a native twin whose known target has a load key",
					native: recordOutcome(id, "native", "none", servedNative),
					loader: run.loader,
				},
			];
			const failures: string[] = [];
			const verdicts: JsonObject[] = [];
			for (const { label, native: nativeCase, loader: loaderCase } of cases) {
				const result = compareCell(run.cell, nativeCase, loaderCase, label);
				const classified = result.setup.length > 0 && result.items.length === 0;
				if (!classified) failures.push(`${label}: ${verdictText(result)}`);
				verdicts.push({ label, setup: result.setup, classified });
			}
			await appendEvidence({ kind: "setup", cell: id, verdicts, failures });
			expect(at(refused.record ?? null, "setup")).toEqual({
				ok: false,
				reason: "environment-names",
				unexpected: ["OMP_REQUIRE_SHAPE_UNEXPECTED"],
				missing: ["TZ"],
			});
			expect(failures).toEqual([]);
		},
		ROW_TIMEOUT_MS,
	);
});

/** What `script`, run by this Bun in `dir`, prints after `OK `, parsed. */
async function printedOutcome(dir: string, script: string): Promise<unknown> {
	const child = Bun.spawn([process.execPath, "-e", script], { cwd: dir, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const line = stdout.split("\n").find(entry => entry.startsWith("OK "));
	if (!line) throw new Error(`child exited ${exitCode} with no outcome:\n${stdout}\n${stderr.slice(0, 2000)}`);
	return JSON.parse(line.slice("OK ".length));
}

/**
 * A graph CommonJS file that tests, describes, reads, deletes and puts back the record of the known
 * target by the path that `require.resolve` gives, then requires the target again and lists the
 * suffix of each key of it after that path.
 */
const PLAIN_PATH_FILES: Readonly<Record<string, string>> = {
	"package.json": `${JSON.stringify({ name: "omp-require-shape-plain-path", version: "1.0.0", type: "commonjs" })}\n`,
	"known.cjs": 'module.exports = { name: "known graph target" };\n',
	"subject.cjs": [
		'const known = require("./known.cjs");',
		'const resolved = require.resolve("./known.cjs");',
		"const descriptor = Object.getOwnPropertyDescriptor(require.cache, resolved);",
		"const saved = require.cache[resolved];",
		"const facts = {",
		"\thas: resolved in require.cache,",
		"\tdescriptorKeys: descriptor === undefined ? null : Object.keys(descriptor).sort(),",
		"\tdescriptorValueIsRead: descriptor?.value === saved,",
		"\treadExportsAreKnown: saved?.exports === known,",
		"\tdeleted: delete require.cache[resolved],",
		"\thasAfterDelete: resolved in require.cache,",
		"};",
		"require.cache[resolved] = saved;",
		"facts.restored = require.cache[resolved] === saved;",
		'facts.againIsKnown = require("./known.cjs") === known;',
		"facts.listedSuffixes = Object.keys(require.cache)",
		'\t.filter(key => key === resolved || key.startsWith(resolved + "?"))',
		"\t.map(key => key.slice(resolved.length));",
		"module.exports = facts;",
		"",
	].join("\n"),
	"index.mjs": 'import subject from "./subject.cjs";\nexport { subject };\n',
};

describe("c-require-shape: the require.cache view of a graph CommonJS file, by plain path", () => {
	it(
		"answers an in test, a descriptor, a read, a delete and a put-back of the path that require.resolve gives with the load's own record, as native Bun answers them with its record, and lists the load's key",
		async () => {
			const outcomes: Record<string, unknown> = {};
			for (const [side, options] of [
				["native", null],
				["default", "{}"],
				["reload-false", "{ reload: false }"],
			] as const) {
				const dir = await fs.promises.realpath(
					await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-require-shape-plain-path-")),
				);
				roots.push(dir);
				await Promise.all(
					Object.entries(PLAIN_PATH_FILES).map(([name, content]) => Bun.write(path.join(dir, name), content)),
				);
				const entry = JSON.stringify(path.join(dir, "index.mjs"));
				const acquire =
					options === null
						? `await import(${entry})`
						: `await (await import(${JSON.stringify(LOADER_PATH)})).loadLegacyPiModule(${entry}, ${options})`;
				outcomes[side] = await printedOutcome(
					dir,
					`const mod = ${acquire};\nconsole.log("OK " + JSON.stringify(mod.subject));`,
				);
			}
			expect(outcomes.native).toMatchObject({
				has: true,
				readExportsAreKnown: true,
				deleted: true,
				hasAfterDelete: false,
				restored: true,
				againIsKnown: true,
				listedSuffixes: [""],
			});
			const loaderOutcome = {
				...(outcomes.native as object),
				listedSuffixes: [expect.stringMatching(/^\?(?:mtime|omp-context)=\d+$/)],
			};
			expect({ default: outcomes.default, "reload-false": outcomes["reload-false"] }).toEqual({
				default: loaderOutcome,
				"reload-false": loaderOutcome,
			});
		},
		CHILD_TIMEOUT_MS,
	);
});
