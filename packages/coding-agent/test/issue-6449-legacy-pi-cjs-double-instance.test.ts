import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import { ensureGraphCommonJsRequireRegistered } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import {
	type BridgesChildSpec,
	type CallerOrder,
	type ChildEnvName,
	type ChildSpec,
	type ImportOrder,
	type Json,
	PROBES,
	type Probe,
	REACH_PROBES,
	RECORD_MARKER,
	type Receipt,
	type RowChildSpec,
} from "./fixtures/legacy-pi-copy-owner/child";

// The global keys the host bundle and every re-instantiated shim copy share to hand graph-owned
// CommonJS modules, `createRequire` factories, `node:module` values and runtime imports to
// whichever instance owns the populated graph state.
const COMMONJS_REQUIRE_GLOBAL = "__ompLegacyPiRequireGraphModule";
const OTHER_BRIDGE_GLOBALS = [
	"__ompLegacyPiBindCreateRequire",
	"__ompLegacyPiBindNodeModule",
	"__ompLegacyPiImportWithOptions",
	"__ompLegacyPiImportComputed",
] as const;
const BRIDGE_GLOBALS = [COMMONJS_REQUIRE_GLOBAL, ...OTHER_BRIDGE_GLOBALS] as const;
type BridgeGlobal = (typeof BRIDGE_GLOBALS)[number];

/** Each bridge slot's own property as it is now, undefined for an absent slot. */
function saveBridgeSlots(): Map<BridgeGlobal, PropertyDescriptor | undefined> {
	return new Map(BRIDGE_GLOBALS.map(name => [name, Reflect.getOwnPropertyDescriptor(globalThis, name)]));
}

function restoreBridgeSlots(saved: Map<BridgeGlobal, PropertyDescriptor | undefined>): void {
	for (const [name, descriptor] of saved) {
		if (descriptor) Reflect.defineProperty(globalThis, name, descriptor);
		else Reflect.deleteProperty(globalThis, name);
	}
}

describe("issue #6449: legacy pi CommonJS graph registration is first-wins", () => {
	// On source-link installs the pi-coding-agent root shim is served from src/,
	// so an extension import evaluates a SECOND instance of legacy-pi-compat with
	// empty graph state. Its module-level registration must not clobber the host
	// bundle's populated bridge — a regression to an unconditional `Reflect.set`
	// broke transitive CommonJS resolution ("Missing graph-owned CommonJS
	// definition"). `ensureGraphCommonJsRequireRegistered` is exactly the
	// module-level registration a second instance runs.
	it("does not overwrite an existing bridge registration", () => {
		const saved = saveBridgeSlots();
		try {
			const hostBridge = (path: string): unknown => `host:${path}`;
			Reflect.set(globalThis, COMMONJS_REQUIRE_GLOBAL, hostBridge);
			const otherHostBridges = OTHER_BRIDGE_GLOBALS.map(
				name => [name, (...args: unknown[]): unknown => `host:${name}:${args.length}`] as const,
			);
			for (const [name, bridge] of otherHostBridges) Reflect.set(globalThis, name, bridge);

			// Re-running the registration (as a second instance would) is a no-op.
			ensureGraphCommonJsRequireRegistered();

			expect(Reflect.get(globalThis, COMMONJS_REQUIRE_GLOBAL)).toBe(hostBridge);
			for (const [name, bridge] of otherHostBridges) expect(Reflect.get(globalThis, name), name).toBe(bridge);
		} finally {
			restoreBridgeSlots(saved);
		}
	});

	it("registers a bridge when none is present yet", () => {
		const saved = saveBridgeSlots();
		try {
			Reflect.deleteProperty(globalThis, COMMONJS_REQUIRE_GLOBAL);
			for (const name of OTHER_BRIDGE_GLOBALS) Reflect.deleteProperty(globalThis, name);

			ensureGraphCommonJsRequireRegistered();

			expect(typeof Reflect.get(globalThis, COMMONJS_REQUIRE_GLOBAL)).toBe("function");
			for (const name of OTHER_BRIDGE_GLOBALS) {
				expect(typeof Reflect.get(globalThis, name), name).toBe("function");
			}
		} finally {
			restoreBridgeSlots(saved);
		}
	});
});

// === COPY-OWNER: two real loader records in one realm ===
//
// A source-link install evaluates a second record of the loader beside the host's own. When
// that later record keeps its own ranks, memo, contexts and hooks while the five bridges stay
// the first record's, an extension that both records reach is evaluated twice, its module
// records split between loads, and its owned calls lose their load: they return another load's
// record or the native one. Each row runs in a fresh child: a pair child imports the loader file
// by its path and again by its path with a query, two records of one file, and makes the row's
// calls through both; the one-record control makes the same calls through one record. The pair's
// receipt must equal the control's, beside the guarantees each row names.

const COPY_OWNER_DIR = path.join(import.meta.dir, "fixtures", "legacy-pi-copy-owner");
const COPY_OWNER_CHILD = path.join(COPY_OWNER_DIR, "child.ts");
const COPY_OWNER_GRAPH = path.join(COPY_OWNER_DIR, "graph");
const LOADER_PATH = url.fileURLToPath(
	import.meta.resolve("@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat"),
);
// The spawn timeout only stops a hung child; a stopped child is failed setup.
const CHILD_TIMEOUT_MS = 90_000;
const ONE_CHILD_TEST_TIMEOUT_MS = CHILD_TIMEOUT_MS + 30_000;
const TWO_CHILD_TEST_TIMEOUT_MS = 2 * CHILD_TIMEOUT_MS + 30_000;

/** The state that the first loader record in a realm holds for every later record, and the caches each keeps. */
const STATE_GROUPS = [
	{ group: "ranks", owner: "first record" },
	{ group: "canonical memo", owner: "first record" },
	{ group: "retained contexts", owner: "first record" },
	{ group: "in-flight and eligible selectors", owner: "first record" },
	{ group: "per-context CommonJS state", owner: "first record" },
	{ group: "hook and source publication", owner: "first record" },
	{ group: "hook and shim flags", owner: "first record" },
	{ group: "plain and native record ledgers", owner: "first record" },
	{ group: "builtin adapters", owner: "first record" },
	{ group: "default-shape and cache views", owner: "first record" },
	{ group: "advisory parse and resolution caches", owner: "each record" },
] as const;
type StateGroup = (typeof STATE_GROUPS)[number]["group"];

/** Each bridge, the first owner's operation in its slot, and the probes that reach a load through it. */
const BRIDGES: readonly { slot: BridgeGlobal; operation: string; probes: readonly Probe[] }[] = [
	{ slot: "__ompLegacyPiRequireGraphModule", operation: "evaluateGraphCommonJsByPath", probes: ["graphModule"] },
	{ slot: "__ompLegacyPiBindCreateRequire", operation: "bindGraphCreateRequire", probes: ["factory"] },
	{
		slot: "__ompLegacyPiBindNodeModule",
		operation: "bindNodeModule",
		probes: ["staticModule", "dynamicModule", "builtinModule", "unrelatedBuiltin"],
	},
	{ slot: "__ompLegacyPiImportWithOptions", operation: "importWithRuntimeOptions", probes: ["withOptions"] },
	{ slot: "__ompLegacyPiImportComputed", operation: "importComputed", probes: ["computedGraph", "computedNative"] },
];
/** Probes of no bridge: the require cache a graph file lists, a view of the first owner. */
const VIEW_PROBES: readonly { probe: Probe; group: StateGroup }[] = [
	{ probe: "cacheKeys", group: "default-shape and cache views" },
];
/**
 * Probes of no bridge that reach a load through its own table: an ES module's own `require`,
 * which Bun takes from the load's `table.require`, the first owner's operation.
 */
const TABLE_PROBES: readonly { probe: Probe; operation: string }[] = [
	{ probe: "esRequire", operation: "loadBoundRequire, as table.require" },
	{ probe: "metaRequire", operation: "loadBoundRequire, as table.require" },
];

/** The kinds of record pair, each executed or ruled out before any run, with the basis of that. */
const PAIRS = [
	{
		pair: "source+source",
		executed: true,
		basis: "the loader file by its path and by its path with a query: two module records of one source file",
	},
	{
		pair: "source+bundle",
		executed: false,
		basis: "the test host runs from source and its tree holds no bundle: dist/cli.js exists only after scripts/bundle-dist.ts",
	},
] as const;
const EXECUTED_PAIRS = PAIRS.filter(pair => pair.executed).map(pair => pair.pair);
const IMPORT_ORDERS: readonly ImportOrder[] = ["plain-first", "query-first"];
const BOTH_CALLERS: readonly CallerOrder[] = ["first-copy-first", "second-copy-first"];

/** The cases that two loader records must handle as one record does, one row each. */
const PLAN_ROWS = [
	"same canonical memo entry",
	"symlinked entry",
	"concurrent joined entry",
	"different entries",
	"a default load between memo calls",
	"both preparation orders",
	"retained owned calls after reload",
	"a second copy first imported after an edit or chdir",
] as const;

interface Check {
	what: string;
	actual: Json | undefined;
	expected: Json;
}

interface CopyOwnerRow {
	readonly id: string;
	readonly planRow: (typeof PLAN_ROWS)[number];
	readonly variants: readonly (string | null)[];
	readonly callers: readonly CallerOrder[];
	readonly groups: readonly StateGroup[];
	/** What the row defends: the behaviour a consumer loses when a later record keeps its own state. */
	readonly contract: string;
	/** The loader's guarantees that every receipt of the row shows, the control's included. */
	guarantees(observation: Json, variant: string | null): Check[];
}

function at(value: Json | undefined, ...keys: readonly (string | number)[]): Json | undefined {
	let current = value;
	for (const key of keys) {
		if (typeof key === "number") {
			current = Array.isArray(current) ? current[key] : undefined;
		} else if (typeof current === "object" && current !== null && !Array.isArray(current)) {
			current = current[key];
		} else {
			current = undefined;
		}
	}
	return current;
}

function items(value: Json | undefined): Json[] {
	return Array.isArray(value) ? value : [];
}

function callOf(observation: Json, label: string): Json | undefined {
	return items(at(observation, "calls")).find(call => at(call, "label") === label);
}

/** The place of a call's load rank among the receipt's ranks, from its entry key. */
function rankOf(observation: Json, label: string): number | null {
	const key = at(callOf(observation, label), "key");
	const match = typeof key === "string" ? /[?&](?:mtime|omp-context)=r(\d+)/.exec(key) : null;
	return match ? Number(match[1]) : null;
}

function evaluationsOf(observation: Json, file: string): number {
	return items(at(observation, "evaluations")).filter(entry => at(entry, "file") === file).length;
}

function namespaceCheck(observation: Json, label: string, expected: string, what: string): Check {
	const call = callOf(observation, label);
	return { what, actual: at(call, "namespace") ?? at(call, "outcome"), expected };
}

function callCheck(observation: Json, label: string, field: string, expected: Json, what: string): Check {
	return { what, actual: at(callOf(observation, label), field), expected };
}

/** A reload:false call through the other record joins the first call's load: one namespace, one evaluation. */
function joinedEntry(entry: string): CopyOwnerRow["guarantees"] {
	return observation => [
		namespaceCheck(observation, "n2", "n1", "the second reload:false call returns the first call's namespace"),
		{ what: `${entry} evaluates once`, actual: evaluationsOf(observation, entry), expected: 1 },
	];
}

const ROWS: readonly CopyOwnerRow[] = [
	{
		id: "same-memo-entry",
		planRow: "same canonical memo entry",
		variants: [null],
		callers: BOTH_CALLERS,
		groups: [
			"ranks",
			"canonical memo",
			"hook and source publication",
			"hook and shim flags",
			"builtin adapters",
			"default-shape and cache views",
		],
		contract: "both records' reload:false calls of one entry share one load",
		guarantees: joinedEntry("entry.mjs"),
	},
	{
		id: "symlinked-entry",
		planRow: "symlinked entry",
		variants: [null],
		callers: BOTH_CALLERS,
		groups: ["ranks", "canonical memo", "hook and source publication"],
		contract: "a reload:false call through a symlink of the entry joins the canonical load across records",
		guarantees: joinedEntry("entry.mjs"),
	},
	{
		id: "concurrent-joined-entry",
		planRow: "concurrent joined entry",
		variants: [null],
		callers: BOTH_CALLERS,
		groups: ["canonical memo", "in-flight and eligible selectors", "hook and source publication"],
		contract: "a reload:false call through one record joins the other record's pending load",
		guarantees: joinedEntry("held.mjs"),
	},
	{
		id: "different-entries",
		planRow: "different entries",
		variants: [null],
		callers: BOTH_CALLERS,
		groups: [
			"ranks",
			"retained contexts",
			"per-context CommonJS state",
			"hook and source publication",
			"plain and native record ledgers",
			"builtin adapters",
		],
		contract: "two entries through two records get two loads, each with its own records of the shared files",
		guarantees: observation => [
			namespaceCheck(observation, "n2", "n2", "the other entry gets a load of its own"),
			callCheck(observation, "n2", "b", "n2.b", "the other entry's load has its own b.mjs"),
			callCheck(observation, "n2", "c", "n2.c", "the other entry's load has its own c.cjs"),
			{ what: "the later load has the later rank", actual: rankOf(observation, "n2"), expected: 1 },
		],
	},
	{
		id: "default-between-memo",
		planRow: "a default load between memo calls",
		variants: [null],
		callers: BOTH_CALLERS,
		groups: ["ranks", "canonical memo", "retained contexts"],
		contract: "a default load through either record neither joins nor replaces the entry's reload:false load",
		guarantees: observation => [
			namespaceCheck(observation, "n2", "n2", "the default call creates a load of its own"),
			namespaceCheck(observation, "n3", "n1", "a reload:false call after the default load returns the first load"),
			namespaceCheck(observation, "n4", "n1", "the first record's next reload:false call returns the first load"),
			{ what: "entry.mjs evaluates once per load", actual: evaluationsOf(observation, "entry.mjs"), expected: 2 },
			{ what: "the default load has the later rank", actual: rankOf(observation, "n2"), expected: 1 },
		],
	},
	{
		id: "preparation-order",
		planRow: "both preparation orders",
		variants: ["start-order", "reverse-order"],
		callers: BOTH_CALLERS,
		groups: [
			"ranks",
			"in-flight and eligible selectors",
			"plain and native record ledgers",
			"hook and source publication",
		],
		contract: "start order, not preparation order, ranks two records' loads and picks the owner of unowned calls",
		guarantees: observation => [
			namespaceCheck(observation, "A", "A", "the load that started first returns its own namespace"),
			namespaceCheck(observation, "X", "X", "the load that started second returns its own namespace"),
			{ what: "the load that started first has the first rank", actual: rankOf(observation, "A"), expected: 0 },
			{ what: "the load that started second has the second rank", actual: rankOf(observation, "X"), expected: 1 },
		],
	},
	{
		id: "retained-after-reload",
		planRow: "retained owned calls after reload",
		variants: [null],
		callers: BOTH_CALLERS,
		groups: [
			"ranks",
			"retained contexts",
			"per-context CommonJS state",
			"builtin adapters",
			"default-shape and cache views",
		],
		contract: "owned calls of a load keep its context after a reload through the other record, which sees the edit",
		guarantees: observation => [
			namespaceCheck(observation, "n2", "n2", "the reload creates a load of its own"),
			callCheck(observation, "n1", "cVersion", "v1", "the first load holds the first c.cjs"),
			callCheck(observation, "n2", "cVersion", "v2", "the reload holds the edited c.cjs"),
			{ what: "the reload has the later rank", actual: rankOf(observation, "n2"), expected: 1 },
		],
	},
	{
		id: "late-copy",
		planRow: "a second copy first imported after an edit or chdir",
		variants: ["after-edit", "after-chdir"],
		callers: ["first-copy-first"],
		groups: ["canonical memo", "retained contexts", "hook and shim flags"],
		contract: "a record first imported after an edit or chdir joins the reload:false load with its versions",
		guarantees: (observation, variant) => [
			namespaceCheck(observation, "n2", "n1", "the later record's reload:false call returns the first load"),
			callCheck(observation, "n2", "cVersion", "v1", "the joined load keeps the first c.cjs"),
			namespaceCheck(observation, "n3", "n3", "the later record's default call creates a load of its own"),
			callCheck(
				observation,
				"n3",
				"cVersion",
				variant === "after-edit" ? "v2" : "v1",
				"the default load reads c.cjs as it is now",
			),
		],
	},
];

/** The loader guarantees that rest on one owner across records, each with the rows that show it. */
const GUARANTEES: readonly { guarantee: string; rows: readonly string[] }[] = [
	{
		guarantee: "each default call creates a new load",
		rows: ["default-between-memo", "retained-after-reload", "late-copy"],
	},
	{
		guarantee: "reload:false calls of one canonical entry share one load, symlinked and concurrent callers included",
		rows: ["same-memo-entry", "symlinked-entry", "concurrent-joined-entry", "late-copy"],
	},
	{
		guarantee: "a default load does not replace the memoized load, and different entries get different loads",
		rows: ["default-between-memo", "different-entries"],
	},
	{
		guarantee: "one increasing counter supplies start ranks across loader records",
		rows: ["different-entries", "default-between-memo", "preparation-order", "retained-after-reload"],
	},
	{
		guarantee: "old capabilities keep old contexts and newly loaded capabilities see edited exports",
		rows: ["retained-after-reload", "late-copy"],
	},
];

/** The guarantees of every receipt: the slots stay first-wins and each owned call keeps its load. */
function commonGuarantees(observation: Json): Check[] {
	const checks: Check[] = [
		{
			what: "every bridge slot holds the first record's function",
			actual: at(observation, "slots", "kept"),
			expected: BRIDGE_GLOBALS.map(() => true),
		},
		{
			what: "the first record registered every bridge",
			actual: at(observation, "slots", "names"),
			expected: [...BRIDGE_GLOBALS].sort(),
		},
		{ what: "no later step adds a bridge", actual: at(observation, "slots", "added"), expected: [] },
	];
	for (const probe of items(at(observation, "probes"))) {
		const label = String(at(probe, "label"));
		const load = String(at(probe, "load"));
		const call = callOf(observation, load);
		const reached = (name: string) =>
			at(probe, "results", name, "identity") ?? at(probe, "results", name, "outcome") ?? at(probe, "results");
		for (const name of [...REACH_PROBES, "graphModule"] as const) {
			checks.push({
				what: `${label}: ${name} returns the c.cjs record of load ${load}`,
				actual: reached(name),
				expected: at(call, "c") ?? "the load returned no c.cjs",
			});
		}
		checks.push({
			what: `${label}: computedGraph returns the b.mjs record of load ${load}`,
			actual: reached("computedGraph"),
			expected: at(call, "b") ?? "the load returned no b.mjs",
		});
	}
	return checks;
}

function rowName(row: CopyOwnerRow, variant: string | null): string {
	return variant === null ? row.id : `${row.id}/${variant}`;
}

function controlTitle(row: CopyOwnerRow, variant: string | null): string {
	return `COPY-OWNER control ${rowName(row, variant)}: one loader record gives the reference receipt`;
}

function rowTitle(
	row: CopyOwnerRow,
	variant: string | null,
	pair: string,
	order: ImportOrder,
	callers: CallerOrder,
): string {
	return `COPY-OWNER ${rowName(row, variant)} ${pair} ${order} ${callers}: ${row.contract}`;
}

const INVENTORY_TITLE = "loader copy ownership inventories every retained state group and bridge";

function expectedTitles(): string[] {
	const titles = [INVENTORY_TITLE];
	for (const row of ROWS) {
		for (const variant of row.variants) {
			titles.push(controlTitle(row, variant));
			for (const pair of EXECUTED_PAIRS) {
				for (const order of IMPORT_ORDERS) {
					for (const callers of row.callers) titles.push(rowTitle(row, variant, pair, order, callers));
				}
			}
		}
	}
	return titles;
}

// === Children and receipts ===

interface ChildRun {
	receipt: Receipt | null;
	setup: string[];
}

let caseRootPromise: Promise<string> | undefined;
let caseCount = 0;

afterAll(async () => {
	if (caseRootPromise) await removeWithRetries(await caseRootPromise);
});

/** Exactly one well-formed receipt, or failed setup. */
function parseReceipt(stdout: string, stderr: string, exitCode: number, timedOut: boolean): ChildRun {
	const setup: string[] = [];
	if (timedOut) setup.push(`timed out after ${CHILD_TIMEOUT_MS} ms`);
	if (exitCode !== 0) setup.push(`exited with ${exitCode}: ${stderr.trim().slice(-2000)}`);
	const lines = stdout.split("\n").filter(line => line.startsWith(RECORD_MARKER));
	if (lines.length !== 1) {
		return { receipt: null, setup: [...setup, `printed ${lines.length} receipts, not exactly one`] };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse((lines[0] ?? "").slice(RECORD_MARKER.length));
	} catch (error) {
		return { receipt: null, setup: [...setup, `printed an unreadable receipt: ${String(error)}`] };
	}
	if (typeof parsed !== "object" || parsed === null || !("setup" in parsed) || !("observation" in parsed)) {
		return { receipt: null, setup: [...setup, "printed a receipt of another shape"] };
	}
	const receipt = parsed as Receipt;
	if (!receipt.setup.ok) setup.push(`setup refused: ${receipt.setup.reason}`);
	if (receipt.observationError !== null) setup.push(`incomplete observation: ${receipt.observationError}`);
	if (receipt.setup.ok && receipt.observationError === null && receipt.observation === null) {
		setup.push("no observation");
	}
	return { receipt, setup };
}

/** One child process in a case directory of its own, with a copy of the fixture graph and the frozen environment. */
async function spawnCopyOwnerChild(spec: RowChildSpec | BridgesChildSpec): Promise<ChildRun> {
	caseRootPromise ??= fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-copy-owner-"));
	const work = path.join(await caseRootPromise, `case-${++caseCount}`);
	const environment = path.join(work, "environment");
	await fs.promises.cp(COPY_OWNER_GRAPH, path.join(work, "graph"), { recursive: true });
	for (const name of ["home", "tmp", "cache"]) {
		await fs.promises.mkdir(path.join(environment, name), { recursive: true });
	}
	const childSpec: ChildSpec = { ...spec, executable: process.execPath, loaderPath: LOADER_PATH, work };
	const runner = path.join(work, "runner.mjs");
	// The runner imports the child module only; the child imports the loader after its environment check.
	await Bun.write(
		runner,
		[
			`import { runCopyOwnerChild } from ${JSON.stringify(COPY_OWNER_CHILD)};`,
			`await runCopyOwnerChild(${JSON.stringify(childSpec)});`,
			"",
		].join("\n"),
	);
	// The frozen allowlist: case-owned directories and fixed values, nothing from this process's environment.
	const env: Readonly<Record<ChildEnvName, string>> = {
		HOME: path.join(environment, "home"),
		TMPDIR: path.join(environment, "tmp"),
		XDG_CACHE_HOME: path.join(environment, "cache"),
		BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
		NO_COLOR: "1",
		TZ: "UTC",
		LANG: "C.UTF-8",
		LC_ALL: "C.UTF-8",
	};
	const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", runner], {
		cwd: work,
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
	return parseReceipt(stdout, stderr, exitCode, child.signalCode === "SIGKILL");
}

/** The receipt's observation; a refused, incomplete or missing receipt fails the test as failed setup. */
function observationOf(run: ChildRun, label: string): Json {
	if (run.setup.length > 0 || !run.receipt) throw new Error(`${label}: failed setup: ${run.setup.join("; ")}`);
	return run.receipt.observation;
}

const controlRuns = new Map<string, Promise<ChildRun>>();

/** The one-record control of a row variant, run once per file and shared by the control test and its rows. */
function controlRun(row: CopyOwnerRow, variant: string | null): Promise<ChildRun> {
	const key = rowName(row, variant);
	let run = controlRuns.get(key);
	if (!run) {
		run = spawnCopyOwnerChild({
			kind: "row",
			row: row.id,
			variant,
			records: "single",
			order: "plain-first",
			callers: "first-copy-first",
		});
		controlRuns.set(key, run);
	}
	return run;
}

function expectGuarantees(row: CopyOwnerRow, variant: string | null, observation: Json, title: string): void {
	for (const check of [...row.guarantees(observation, variant), ...commonGuarantees(observation)]) {
		expect(check.actual, `${title}: ${check.what}`).toEqual(check.expected);
	}
}

async function checkControl(row: CopyOwnerRow, variant: string | null, title: string): Promise<void> {
	expectGuarantees(row, variant, observationOf(await controlRun(row, variant), title), title);
}

async function checkPair(
	row: CopyOwnerRow,
	variant: string | null,
	order: ImportOrder,
	callers: CallerOrder,
	title: string,
): Promise<void> {
	const reference = observationOf(await controlRun(row, variant), `${title}: one-record control`);
	const run = await spawnCopyOwnerChild({ kind: "row", row: row.id, variant, records: "pair", order, callers });
	const observation = observationOf(run, title);
	expect(run.receipt?.records, `${title}: failed setup: two loader records`).toEqual(
		order === "plain-first" ? ["plain", "query"] : ["query", "plain"],
	);
	expectGuarantees(row, variant, observation, title);
	expect(observation, `${title}: two loader records act as one`).toEqual(reference);
}

async function checkInventory(registered: readonly string[]): Promise<void> {
	// Every named case has exactly one row.
	expect(ROWS.map(row => row.planRow).sort()).toEqual([...PLAN_ROWS].sort());
	expect(new Set(ROWS.map(row => row.id)).size).toBe(ROWS.length);
	// Every state group of the first owner has a row; the advisory caches stay each record's.
	const groups = new Set<string>(STATE_GROUPS.map(entry => entry.group));
	for (const row of ROWS) {
		for (const group of row.groups) expect(groups.has(group), `${row.id}: ${group}`).toBe(true);
	}
	for (const { group, owner } of STATE_GROUPS) {
		const covering = ROWS.filter(row => row.groups.includes(group)).map(row => row.id);
		if (owner === "each record") expect(covering, `${group} stays each record's`).toEqual([]);
		else expect(covering.length, `${group} has a row`).toBeGreaterThan(0);
	}
	// Every bridge in the table, with its probes; every probe belongs to a bridge, the load's table or a view.
	expect(BRIDGES.map(bridge => bridge.slot)).toEqual([...BRIDGE_GLOBALS]);
	for (const bridge of BRIDGES) expect(bridge.probes.length, bridge.slot).toBeGreaterThan(0);
	const named = [
		...BRIDGES.flatMap(bridge => bridge.probes),
		...TABLE_PROBES.map(entry => entry.probe),
		...VIEW_PROBES.map(view => view.probe),
	];
	expect(named.sort()).toEqual([...PROBES].sort());
	// Every guarantee has rows, and every row shows a guarantee.
	const ids = new Set(ROWS.map(row => row.id));
	for (const { guarantee, rows } of GUARANTEES) {
		expect(rows.length, guarantee).toBeGreaterThan(0);
		for (const id of rows) expect(ids.has(id), `${guarantee}: ${id}`).toBe(true);
	}
	for (const row of ROWS) {
		expect(
			GUARANTEES.some(entry => entry.rows.includes(row.id)),
			`${row.id} shows a guarantee`,
		).toBe(true);
	}
	// Every pair is executed or ruled out with its basis, and the source pair runs.
	for (const pair of PAIRS) expect(pair.basis.length, pair.pair).toBeGreaterThan(0);
	expect(EXECUTED_PAIRS).toEqual(["source+source"]);
	// Each row's calls go through both records in both caller orders, except where the later
	// record does not exist before the first call.
	for (const row of ROWS) {
		expect(row.callers, row.id).toEqual(row.id === "late-copy" ? ["first-copy-first"] : [...BOTH_CALLERS]);
	}
	// Every control and every executed row of the tables is a registered test, and nothing else.
	expect([...registered].sort()).toEqual(expectedTitles().sort());
	// The slots of a fresh realm's one loader record are exactly the table's five bridges.
	const bridges = observationOf(await spawnCopyOwnerChild({ kind: "bridges" }), "bridge enumeration");
	expect(bridges).toEqual({
		before: [],
		after: [...BRIDGE_GLOBALS].sort().map(name => ({ name, type: "function" })),
	});
}

describe("COPY-OWNER: two real loader records in one realm", () => {
	const registered: string[] = [];
	const register = (title: string, run: () => Promise<void>, timeout: number): void => {
		registered.push(title);
		it(title, run, timeout);
	};

	register(INVENTORY_TITLE, () => checkInventory(registered), ONE_CHILD_TEST_TIMEOUT_MS);
	for (const row of ROWS) {
		for (const variant of row.variants) {
			const control = controlTitle(row, variant);
			register(control, () => checkControl(row, variant, control), ONE_CHILD_TEST_TIMEOUT_MS);
			for (const pair of EXECUTED_PAIRS) {
				for (const order of IMPORT_ORDERS) {
					for (const callers of row.callers) {
						const title = rowTitle(row, variant, pair, order, callers);
						register(title, () => checkPair(row, variant, order, callers, title), TWO_CHILD_TEST_TIMEOUT_MS);
					}
				}
			}
		}
	}
});
