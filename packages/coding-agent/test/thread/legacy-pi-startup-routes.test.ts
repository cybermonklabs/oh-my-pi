/**
 * Startup routes of every worker kind: no loader-owned configuration read or TOML parse may run in a realm
 * before that realm's worker has its link to the main thread.
 *
 * Each route runs in a vehicle process (`test/fixtures/legacy-pi-startup-routes/route-vehicle.ts`) from an
 * instrumented copy of this tree that the file builds beside it: every file is hard-linked (or copied where a link
 * fails) except the CLI entry and the worker entry modules the routes load directly, which are written anew with the
 * observer (`observer.cjs`) as their first import. Bun runs no `--preload` in a Worker realm, so an import is the only
 * way the observer can precede a realm's own imports. The observer appends each configuration read and
 * `Bun.TOML.parse` call of its realm to a record file; the vehicle writes cuts (record counts per realm) at each
 * barrier, and every row takes its event window between two cuts. A CLI-host route starts in a fixture directory
 * and a direct route in this runner's directory, both holding a `bunfig.toml` and a `tsconfig.json`, so a reader
 * that runs in a route's realm parses there. Planted reads and parses must each fail the observation they are
 * planted in, which proves the observer sees what it must.
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isWorkerHostSelector } from "@oh-my-pi/pi-utils/worker-host";
import {
	COPY_MARKER,
	OBSERVATION_DIRECTORY,
	PLANTED_PARSE_INPUT,
	VEHICLE_LINE_PREFIX,
} from "../fixtures/legacy-pi-startup-routes/names";
import type { ObserverRecord, RealmRecord } from "../fixtures/legacy-pi-startup-routes/records";

const SUITE = "legacy startup routes";
const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..", "..");
const FIXTURES = "packages/coding-agent/test/fixtures/legacy-pi-startup-routes";
const ROW_TIMEOUT_MS = 300_000;
const VEHICLE_TIMEOUT_MS = 150_000;
const SMOKE_TIMEOUT_MS = 240_000;
/** Attempts per vehicle run before a realm the observer never arms is a failed setup. */
const VEHICLE_ATTEMPTS = 5;
/** Dev-launcher smoke runs the ST-PRELOAD row may take to see every Worker realm's reads. */
const PRELOAD_ATTEMPTS = 3;

type ThreadKind = "subagent" | "tab" | "computer" | "js-eval" | "terminal-output" | "parent-watchdog" | "stats-sync";
type RouteName = "cli-host" | "direct";
type ImportEvent =
	| "module-import"
	| "handler-ready"
	| "link-closed"
	| "constructor-fallback"
	| "async-inline-fallback"
	| "subprocess-fallback"
	| "repeated-replay"
	| "snapshot-message";
type Plant = "read" | "parse";

const THREAD_KINDS: readonly ThreadKind[] = [
	"subagent",
	"tab",
	"computer",
	"js-eval",
	"terminal-output",
	"parent-watchdog",
	"stats-sync",
];
const ROUTES: readonly RouteName[] = ["cli-host", "direct"];
const EVENTS: readonly ImportEvent[] = [
	"module-import",
	"handler-ready",
	"link-closed",
	"constructor-fallback",
	"async-inline-fallback",
	"subprocess-fallback",
	"repeated-replay",
	"snapshot-message",
];

// ---------------------------------------------------------------------------------------------------------------
// ST-SELECTORS: the dispatcher's selectors, read from every branch of `runWorkerEntrypoint` (packages/coding-agent/
// src/cli.ts:208-356) at the commit below. Production has no registry of them; the comparison of this table with
// the dispatcher is a review step, never a read of `cli.ts` by this file.
// ---------------------------------------------------------------------------------------------------------------

const SELECTOR_TABLE_COMMIT = "caab91a808ecbc7cdb79e4de598457d5a82b6e67";

interface ThreadSelector {
	readonly constant: string;
	readonly selector: string;
	readonly branch: string;
	readonly kind: "thread";
	readonly threadKind: ThreadKind;
}

interface ProcessSelector {
	readonly constant: string;
	readonly selector: string;
	readonly branch: string;
	readonly kind: "process";
	/** Where the product starts the process; its realm runs `cli.ts` as a process entry. */
	readonly spawn: string;
}

type SelectorEntry = ThreadSelector | ProcessSelector;

const SELECTORS: readonly SelectorEntry[] = [
	{
		constant: "TINY_WORKER_ARG",
		selector: "__omp_worker_tiny_inference",
		branch: "cli.ts:209-212",
		kind: "process",
		spawn: "tiny/title-client.ts:178-192 (spawnDetached)",
	},
	{
		constant: "STATS_SYNC_WORKER_ARG",
		selector: "__omp_worker_stats_sync",
		branch: "cli.ts:213-234",
		kind: "thread",
		threadKind: "stats-sync",
	},
	{
		constant: "TAB_WORKER_ARG",
		selector: "__omp_worker_tab",
		branch: "cli.ts:240-245",
		kind: "thread",
		threadKind: "tab",
	},
	{
		constant: "COMPUTER_WORKER_ARG",
		selector: "__omp_worker_computer",
		branch: "cli.ts:246-252",
		kind: "thread",
		threadKind: "computer",
	},
	{
		constant: "JS_EVAL_WORKER_ARG",
		selector: "__omp_worker_js_eval",
		branch: "cli.ts:253-258",
		kind: "thread",
		threadKind: "js-eval",
	},
	{
		constant: "SUBAGENT_WORKER_ARG",
		selector: "__omp_worker_subagent",
		branch: "cli.ts:259-264",
		kind: "thread",
		threadKind: "subagent",
	},
	{
		constant: "JS_EVAL_PROCESS_ARG",
		selector: "__omp_worker_js_eval_process",
		branch: "cli.ts:265-282",
		kind: "process",
		spawn: "eval/js/context-manager.ts:1144-1155 (createWorkerSubprocess)",
	},
	{
		constant: "STT_WORKER_ARG",
		selector: "__omp_worker_stt",
		branch: "cli.ts:283-287",
		kind: "process",
		spawn: "stt/asr-client.ts:80-85",
	},
	{
		constant: "TTS_WORKER_ARG",
		selector: "__omp_worker_tts",
		branch: "cli.ts:288-292",
		kind: "process",
		spawn: "tts/tts-client.ts:144-149",
	},
	{
		constant: "MNEMOPI_EMBED_WORKER_ARG",
		selector: "__omp_worker_mnemopi_embed",
		branch: "cli.ts:293-297",
		kind: "process",
		spawn: "mnemopi/embed-client.ts:74-80 (from the embed server)",
	},
	{
		constant: "MNEMOPI_EMBED_SERVER_WORKER_ARG",
		selector: "__omp_worker_mnemopi_embed_server",
		branch: "cli.ts:298-302",
		kind: "process",
		spawn: "mnemopi/embed-client.ts:141-153 (spawnDetached)",
	},
	{
		constant: "STATS_ACTIVITY_WORKER_ARG",
		selector: "__omp_worker_stats_activity",
		branch: "cli.ts:303-307",
		kind: "process",
		spawn: "stats/activity-client.ts:28-34",
	},
	{
		constant: "TERMINAL_OUTPUT_WORKER_ARG",
		selector: "__omp_worker_terminal_output",
		branch: "cli.ts:308-314",
		kind: "thread",
		threadKind: "terminal-output",
	},
	{
		constant: "PARENT_WATCHDOG_WORKER_ARG",
		selector: "__omp_worker_parent_watchdog",
		branch: "cli.ts:315-320",
		kind: "thread",
		threadKind: "parent-watchdog",
	},
	{
		constant: "DAEMON_BROKER_WORKER_ARG",
		selector: "__omp_worker_daemon_broker",
		branch: "cli.ts:321-326",
		kind: "process",
		spawn: "launch/client.ts:308-323",
	},
	{
		constant: "LSP_MUX_WORKER_ARG",
		selector: "__omp_worker_lsp_mux",
		branch: "cli.ts:327-331",
		kind: "process",
		spawn: "lsp/mux/daemon.ts:241-247 (broker start spec)",
	},
	{
		constant: "IDA_HOST_WORKER_ARG",
		selector: "__omp_worker_ida_host",
		branch: "cli.ts:332-336",
		kind: "process",
		spawn: "ida/client.ts:329-360 (broker start spec)",
	},
	{
		constant: "BLOB_BROKER_WORKER_ARG",
		selector: "__omp_worker_blob_broker",
		branch: "cli.ts:337-341",
		kind: "process",
		spawn: "blob-broker/daemon.ts:148-188 (broker start spec)",
	},
	{
		constant: "TEXT_PREDICT_WORKER_ARG",
		selector: "__omp_worker_text_predict",
		branch: "cli.ts:342-346",
		kind: "process",
		spawn: "predict/client.ts:152-186 (broker start spec)",
	},
	{
		constant: "AUTO_UPDATE_WORKER_ARG",
		selector: "__omp_worker_auto_update",
		branch: "cli.ts:347-354",
		kind: "process",
		spawn: "cli/auto-update.ts:197-226 (spawnDetached)",
	},
];

/** What every process selector gets instead of ST-IMPORT rows (plan, ST-SELECTORS process line). */
const PROCESS_DISPOSITION =
	"process-only: a separate process whose realm runs cli.ts as its process entry (subprocess/worker-client.ts:186-196 " +
	"or a broker start spec); removed-cwd and startup inventory only (ST-CWD), no parser-link claim";

// ---------------------------------------------------------------------------------------------------------------
// The ST table: for each thread kind and route, its host, its observed entry module, how it starts, and every realm
// it starts or enters, with the rows whose windows hold that realm's first evaluation of
// `src/extensibility/plugins/startup-tsconfig.ts` at the selector-table commit (which parses at its import, :388).
// An empty list: the realm evaluates the reader, but before every window of the route. "never": no static import
// path from the realm's modules reaches the reader.
// ---------------------------------------------------------------------------------------------------------------

interface StRealm {
	readonly realm: string;
	readonly firstEvaluation: readonly string[] | "never";
	readonly source: string;
}

interface StRoute {
	readonly kind: ThreadKind;
	readonly route: RouteName;
	readonly host: string;
	readonly entry: string;
	readonly start: string;
	readonly cwd: "fixture directory" | "runner directory";
	readonly runs: readonly string[];
	readonly realms: readonly StRealm[];
}

const READER_AT_CLI = "cli.ts:19 imports startup-tsconfig.ts, which reads and parses at its import (:388)";
const HOST_REALM_NEVER: StRealm = {
	realm: "vehicle realm (host)",
	firstEvaluation: "never",
	source: "the CLI-host vehicle imports no product module; it only starts the Worker",
};

function cliHostRoute(kind: ThreadKind, selector: string, entry: string, shape: string, start: string): StRoute {
	return {
		kind,
		route: "cli-host",
		host: `CLI host: a Worker on the copy's cli.ts with ${selector}, the shape of ${shape}`,
		entry: `src/cli.ts, whose dispatcher imports ${entry}`,
		start,
		cwd: "fixture directory",
		runs: [`${kind}/cli-host`],
		realms: [
			{
				realm: "worker realm on cli.ts",
				firstEvaluation: [`ST-IMPORT ${kind} cli-host module-import`, `ST-IMPORT ${kind} cli-host handler-ready`],
				source: READER_AT_CLI,
			},
			HOST_REALM_NEVER,
		],
	};
}

const ST_TABLE: readonly StRoute[] = [
	cliHostRoute(
		"subagent",
		"SUBAGENT_WORKER_ARG",
		"thread/subagent-worker-entry.ts (cli.ts:259-264)",
		"subagent-worker.ts:108-110",
		"the vehicle starts the Worker and posts a hand-written SubagentWorkerInit at once",
	),
	{
		kind: "subagent",
		route: "direct",
		host: "direct module: no declared worker host, so SubagentWorker loads its entry directly (subagent-worker.ts:111)",
		entry: "src/thread/subagent-worker-entry.ts; the snapshot run loads the fixture snapshot-message-worker.ts, which imports it",
		start: "new SubagentWorker() in the vehicle (subagent-worker.ts:143-189); the snapshot run passes the fixture as `entry`",
		cwd: "runner directory",
		runs: ["subagent/direct", "subagent/snapshot"],
		realms: [
			{
				realm: "worker realm on subagent-worker-entry.ts",
				firstEvaluation: ["ST-IMPORT subagent direct module-import", "ST-IMPORT subagent direct handler-ready"],
				source:
					"subagent-worker-entry.ts:36 -> services/index.ts -> services/integrations.ts -> extensions/loader.ts -> " +
					"legacy-pi-compat.ts:34-39 -> startup-tsconfig.ts",
			},
			{
				realm: "worker realm of the snapshot fixture",
				firstEvaluation: [],
				source:
					"evaluates during the realm's imports, before the init-received mark that opens snapshot-message's window",
			},
			{
				realm: "vehicle realm (host)",
				firstEvaluation: [],
				source:
					"the vehicle's import of subagent-worker.ts reaches the reader by the same chain, before the 'start' cut",
			},
		],
	},
	cliHostRoute(
		"tab",
		"TAB_WORKER_ARG",
		"tools/browser/tab-worker-entry.ts (cli.ts:240-245)",
		"tab-supervisor.ts:2495-2497",
		"the vehicle starts the Worker and posts the supervisor's init at once (tab-supervisor.ts:2648), with a browser " +
			"endpoint that refuses connections, so the core answers init-failed (tab-worker.ts:1880); then it posts close",
	),
	{
		kind: "tab",
		route: "direct",
		host: "direct module: no declared worker host (tab-supervisor.ts:2498)",
		entry: "src/tools/browser/tab-worker-entry.ts",
		start:
			"the vehicle starts the Worker with spawnTabWorker's direct call (tab-supervisor.ts:2498; spawnTabWorker is " +
			"module-private and reached only through acquireTab with a live browser) and posts init and then close as on " +
			"the CLI-host route; the inline-fallback run calls acquireTab with a headless Chrome launched by acquireBrowser",
		cwd: "runner directory",
		runs: ["tab/direct", "tab/inline-fallback"],
		realms: [
			{
				realm: "worker realm on tab-worker-entry.ts",
				firstEvaluation: ["ST-IMPORT tab direct module-import", "ST-IMPORT tab direct handler-ready"],
				source:
					"tab-worker-entry.ts:4 -> tab-worker.ts -> tools/path-utils.ts -> internal-urls/index.ts -> " +
					"internal-urls/security-protocol.ts -> config/settings.ts -> discovery/index.ts -> discovery/agent-plugins.ts -> " +
					"discovery/omp-extension-roots.ts -> plugins/loader.ts -> legacy-pi-compat.ts -> startup-tsconfig.ts",
			},
			{
				realm: "worker realm of the inline-fallback run",
				firstEvaluation: [],
				source: "evaluates at its own start, before its asynchronous init fails and opens the fallback window",
			},
			{
				realm: "vehicle realm (host), entered by the inline fallback",
				firstEvaluation: [],
				source:
					"the vehicle's import of tab-supervisor.ts reaches the reader (eval/js/tool-bridge.ts -> eval/agent-bridge.ts -> " +
					"task/structured-subagent.ts -> task/discovery.ts -> discovery/omp-extension-roots.ts -> plugins/loader.ts -> " +
					"legacy-pi-compat.ts) before the 'fallback' cut",
			},
		],
	},
	cliHostRoute(
		"computer",
		"COMPUTER_WORKER_ARG",
		"tools/computer/worker-entry.ts (cli.ts:246-252)",
		"tools/computer/supervisor.ts:166-167",
		"the vehicle starts the Worker and posts a ping at once",
	),
	{
		kind: "computer",
		route: "direct",
		host: "direct module: no declared worker host (tools/computer/supervisor.ts:168)",
		entry: "src/tools/computer/worker-entry.ts",
		start: "spawnComputerWorker() in the vehicle (tools/computer/supervisor.ts:157-170)",
		cwd: "runner directory",
		runs: ["computer/direct"],
		realms: [
			{
				realm: "worker realm on tools/computer/worker-entry.ts",
				firstEvaluation: "never",
				source: "no static import path from tools/computer/worker-entry.ts reaches startup-tsconfig.ts",
			},
			{
				realm: "vehicle realm (host)",
				firstEvaluation: [],
				source:
					"the vehicle's import of supervisor.ts reaches the reader (tools/approval.ts -> ... -> legacy-pi-compat.ts) before 'start'",
			},
		],
	},
	cliHostRoute(
		"js-eval",
		"JS_EVAL_WORKER_ARG",
		"eval/js/worker-entry.ts (cli.ts:253-258)",
		"eval/js/context-manager.ts:1128-1130",
		"the vehicle starts the Worker and posts the outbox port and init at once, as spawnBunWorker and initWorker do",
	),
	{
		kind: "js-eval",
		route: "direct",
		host: "direct module: no declared worker host (eval/js/context-manager.ts:1131)",
		entry: "src/eval/js/worker-entry.ts",
		start:
			"executeInVmContext in the vehicle with the subprocess refused at setJsEvalWorkerFactoriesForTests " +
			"(context-manager.ts:163-173), so spawnJsWorker falls back to the production spawnBunWorker (:1113-1141)",
		cwd: "runner directory",
		runs: ["js-eval/direct"],
		realms: [
			{
				realm: "worker realm on eval/js/worker-entry.ts",
				firstEvaluation: "never",
				source: "no static import path from eval/js/worker-entry.ts reaches startup-tsconfig.ts",
			},
			{
				realm: "vehicle realm (host), entered by the fallback",
				firstEvaluation: [],
				source:
					"the vehicle's import of context-manager.ts reaches the reader (eval/executor-base.ts -> config/settings.ts -> " +
					"... -> legacy-pi-compat.ts) before 'start'",
			},
		],
	},
	{
		kind: "terminal-output",
		route: "cli-host",
		host: "CLI host: a fresh Worker on the copy's cli.ts with TERMINAL_OUTPUT_WORKER_ARG for every replay, the shape of terminal-output-worker-client.ts:14-16",
		entry: "src/cli.ts, whose dispatcher imports launch/terminal-output-worker.ts (cli.ts:308-314)",
		start: "the vehicle starts each replay's Worker, posts the replay at once and terminates it after the result",
		cwd: "fixture directory",
		runs: ["terminal-output/cli-host"],
		realms: [
			{
				realm: "worker realm on cli.ts, replay 1",
				firstEvaluation: [
					"ST-IMPORT terminal-output cli-host module-import",
					"ST-IMPORT terminal-output cli-host handler-ready",
				],
				source: READER_AT_CLI,
			},
			{
				realm: "worker realms on cli.ts, replays 2 and 3",
				firstEvaluation: ["ST-IMPORT terminal-output cli-host repeated-replay"],
				source: `each replay is a fresh realm: ${READER_AT_CLI}`,
			},
			HOST_REALM_NEVER,
		],
	},
	{
		kind: "terminal-output",
		route: "direct",
		host: "direct module: no declared worker host (terminal-output-worker-client.ts:17)",
		entry: "src/launch/terminal-output-worker.ts",
		start: "renderTerminalOutputIsolated() in the vehicle for every replay (terminal-output-worker-client.ts:10-43)",
		cwd: "runner directory",
		runs: ["terminal-output/direct"],
		realms: [
			{
				realm: "worker realm of every replay on launch/terminal-output-worker.ts",
				firstEvaluation: "never",
				source: "no static import path from launch/terminal-output-worker.ts reaches startup-tsconfig.ts",
			},
			{
				realm: "vehicle realm (host)",
				firstEvaluation: "never",
				source: "no static import path from terminal-output-worker-client.ts reaches startup-tsconfig.ts",
			},
		],
	},
	cliHostRoute(
		"parent-watchdog",
		"PARENT_WATCHDOG_WORKER_ARG",
		"subprocess/parent-watchdog-worker.ts (cli.ts:315-320)",
		"subprocess/parent-watchdog.ts:16-18",
		"the vehicle starts the Worker, posts a watched pid at once, unrefs it, and kills the watched process",
	),
	{
		kind: "parent-watchdog",
		route: "direct",
		host: "direct module: no declared worker host (subprocess/parent-watchdog.ts:19)",
		entry: "src/subprocess/parent-watchdog-worker.ts",
		start: "startParentWatchdog(watchedPid) in the vehicle (subprocess/parent-watchdog.ts:15-22), then the watched process is killed",
		cwd: "runner directory",
		runs: ["parent-watchdog/direct"],
		realms: [
			{
				realm: "worker realm on subprocess/parent-watchdog-worker.ts",
				firstEvaluation: "never",
				source:
					"no static import path from parent-watchdog-worker.ts reaches startup-tsconfig.ts; its natives import is dynamic",
			},
			{
				realm: "vehicle realm (host)",
				firstEvaluation: "never",
				source: "no static import path from subprocess/parent-watchdog.ts reaches startup-tsconfig.ts",
			},
		],
	},
	cliHostRoute(
		"stats-sync",
		"STATS_SYNC_WORKER_ARG",
		"@oh-my-pi/omp-stats/sync-worker (cli.ts:213-234)",
		"packages/stats/src/aggregator.ts:145-147",
		"the vehicle starts the Worker and posts a ping at once",
	),
	{
		kind: "stats-sync",
		route: "direct",
		host: "direct module: no declared worker host (packages/stats/src/aggregator.ts:149)",
		entry: "packages/stats/src/sync-worker.ts",
		start: "smokeTestSyncWorker() in the vehicle (packages/stats/src/aggregator.ts:210-238)",
		cwd: "runner directory",
		runs: ["stats-sync/direct"],
		realms: [
			{
				realm: "worker realm on packages/stats/src/sync-worker.ts",
				firstEvaluation: "never",
				source: "sync-worker.ts imports only ./parser; packages/stats imports nothing of the coding agent",
			},
			{
				realm: "vehicle realm (host)",
				firstEvaluation: "never",
				source: "no static import path from packages/stats/src/aggregator.ts reaches startup-tsconfig.ts",
			},
		],
	},
];

// ---------------------------------------------------------------------------------------------------------------
// ST-IMPORT rows and the kind and event pairs recorded instead of a row, before any run.
// ---------------------------------------------------------------------------------------------------------------

interface ImportRow {
	readonly kind: ThreadKind;
	readonly route: RouteName;
	readonly event: ImportEvent;
	readonly run: string;
}

function routeRows(kind: ThreadKind, route: RouteName, run: string, events: readonly ImportEvent[]): ImportRow[] {
	return events.map(event => ({ kind, route, event, run }));
}

const IMPORT_ROWS: readonly ImportRow[] = [
	...routeRows("subagent", "cli-host", "subagent/cli-host", ["module-import", "handler-ready"]),
	...routeRows("subagent", "direct", "subagent/direct", ["module-import", "handler-ready"]),
	...routeRows("subagent", "direct", "subagent/snapshot", ["snapshot-message"]),
	...routeRows("tab", "cli-host", "tab/cli-host", ["module-import", "handler-ready", "link-closed"]),
	...routeRows("tab", "direct", "tab/direct", ["module-import", "handler-ready", "link-closed"]),
	...routeRows("tab", "direct", "tab/inline-fallback", ["async-inline-fallback"]),
	...routeRows("computer", "cli-host", "computer/cli-host", ["module-import", "handler-ready", "link-closed"]),
	...routeRows("computer", "direct", "computer/direct", ["module-import", "handler-ready", "link-closed"]),
	...routeRows("js-eval", "cli-host", "js-eval/cli-host", ["module-import", "handler-ready", "link-closed"]),
	...routeRows("js-eval", "direct", "js-eval/direct", [
		"module-import",
		"handler-ready",
		"link-closed",
		"subprocess-fallback",
	]),
	...routeRows("terminal-output", "cli-host", "terminal-output/cli-host", [
		"module-import",
		"handler-ready",
		"link-closed",
		"repeated-replay",
	]),
	...routeRows("terminal-output", "direct", "terminal-output/direct", [
		"module-import",
		"handler-ready",
		"repeated-replay",
	]),
	...routeRows("parent-watchdog", "cli-host", "parent-watchdog/cli-host", ["module-import", "handler-ready"]),
	...routeRows("parent-watchdog", "direct", "parent-watchdog/direct", ["module-import", "handler-ready"]),
	...routeRows("stats-sync", "cli-host", "stats-sync/cli-host", ["module-import", "handler-ready"]),
	...routeRows("stats-sync", "direct", "stats-sync/direct", ["module-import", "handler-ready"]),
];

interface Disposition {
	readonly kind: ThreadKind;
	readonly route: RouteName;
	readonly event: ImportEvent;
	/** structural: the product has no such state for this kind; route: the pair runs on the kind's other route. */
	readonly basis: "structural" | "route";
	readonly reason: string;
}

const CONSTRUCTOR_FALLBACK: Readonly<Record<ThreadKind, string>> = {
	subagent:
		"no product seam: SubagentWorker's constructor calls spawnBunWorker with no try (subagent-worker.ts:106-112,147), " +
		"and a throw leaves pool.place() uncaught by runSubprocessPlaced (thread/executor-routing.ts:129-134)",
	tab:
		"needs `new Worker` to throw synchronously inside spawnTabWorker's try (tab-supervisor.ts:2493-2506); a missing entry " +
		"module reports asynchronously as an error event (comment at tab-supervisor.ts:578-579; pinned Bun 1.4.5 witness: " +
		'`BuildMessage: ModuleNotFound resolving "<entry>" (entry point)` as an error event, no throw), the product passes ' +
		"no other input that refuses, and only a replaced Worker refuses, which the plan rules out",
	computer:
		"no fallback: a factory throw rejects ComputerSupervisor#start (tools/computer/supervisor.ts:330-353, catch at :342-344)",
	"js-eval":
		"no fallback past the Worker: spawnBunWorker rethrows a refused start (eval/js/context-manager.ts:1126-1141); the " +
		"Worker is itself the subprocess's fallback",
	"terminal-output":
		"no fallback: renderTerminalOutputIsolated starts its Worker outside its try (launch/terminal-output-worker-client.ts:14-17)",
	"parent-watchdog":
		"no fallback: startParentWatchdog lets a refused start throw (subprocess/parent-watchdog.ts:15-22)",
	"stats-sync":
		"no fallback: createSyncWorker throws through to its callers (packages/stats/src/aggregator.ts:144-150)",
};

const LINK_CLOSED: Partial<Readonly<Record<ThreadKind, string>>> = {
	subagent:
		"the product closes a subagent link only in SubagentWorker#die, which terminates the Worker first " +
		"(subagent-worker.ts:316-322); no product path leaves the realm running with its link closed (N3's closed link is " +
		"its fixture's own, test/fixtures/text-format-closed-link-worker.ts:21-37)",
	"parent-watchdog":
		"no link: the watchdog never posts, and startParentWatchdog unrefs and drops its Worker " +
		"(subprocess/parent-watchdog.ts:15-22; subprocess/parent-watchdog-worker.ts:65-67)",
	"stats-sync":
		"no closing transport: the sync worker's only shutdown is Worker.terminate() from the aggregator " +
		"(packages/stats/src/aggregator.ts:235, :487), which stops the realm with it",
};

function dispositionsOf(kind: ThreadKind, route: RouteName): Disposition[] {
	const out: Disposition[] = [];
	const add = (event: ImportEvent, basis: Disposition["basis"], reason: string): void => {
		out.push({ kind, route, event, basis, reason });
	};
	add("constructor-fallback", "structural", CONSTRUCTOR_FALLBACK[kind]);
	const linkClosed = LINK_CLOSED[kind];
	if (linkClosed) add("link-closed", "structural", linkClosed);
	else if (kind === "terminal-output" && route === "direct")
		add(
			"link-closed",
			"route",
			"the window lies inside renderTerminalOutputIsolated: the worker closes its port after its one reply " +
				"(launch/terminal-output-worker.ts:18-19) and the client terminates it in `finally` before returning " +
				"(terminal-output-worker-client.ts:36-41), with no caller-visible state between; the cli-host row, which holds " +
				"the Worker of the same calls, observes that window",
		);
	if (kind !== "tab")
		add(
			"async-inline-fallback",
			"structural",
			"only the tab has an asynchronous-init inline fallback (tab-supervisor.ts:574-611)",
		);
	else if (route === "cli-host")
		add(
			"async-inline-fallback",
			"route",
			"the inline retry is acquireTabImpl's decision (tab-supervisor.ts:574-611) after spawnTabWorker, whose host branch " +
				"needs a declared worker host (:2495-2497), which only a process entry of cli.ts declares (cli.ts:534); on this " +
				"route the test starts the Worker itself, so no supervisor runs, and the pair runs on the direct route",
		);
	if (kind !== "js-eval")
		add(
			"subprocess-fallback",
			"structural",
			"only the JS evaluator falls back from a subprocess to a Worker (eval/js/context-manager.ts:762-790,1113-1124)",
		);
	else if (route === "cli-host")
		add(
			"subprocess-fallback",
			"route",
			"the fallback is spawnJsWorker's and acquireSession's (eval/js/context-manager.ts:762-790,1113-1124), and its " +
				"Worker takes the host branch only under a declared worker host (:1128-1130); on this route the test starts the " +
				"Worker itself, so the pair runs on the direct route",
		);
	if (kind !== "terminal-output")
		add(
			"repeated-replay",
			"structural",
			"only terminal output starts a fresh Worker for every call (launch/terminal-output-worker-client.ts:10-43)",
		);
	if (kind !== "subagent")
		add(
			"snapshot-message",
			"structural",
			"SubagentWorkerInit is the subagent's own init message (thread/protocol.ts:20; subagent-worker.ts:266-272)",
		);
	else if (route === "cli-host")
		add(
			"snapshot-message",
			"route",
			"the init's writer is SubagentWorker#start (subagent-worker.ts:266-272), whose Worker takes the host branch only " +
				"under a declared worker host (:108-110); on this route the test writes the init by hand, which the " +
				"handler-ready row requires the worker parser (subagent-worker-entry.ts:44-53) to accept",
		);
	return out;
}

const DISPOSITIONS: readonly Disposition[] = THREAD_KINDS.flatMap(kind =>
	ROUTES.flatMap(route => dispositionsOf(kind, route)),
);

/** The planted controls: one planted read and one planted parse in a window of each event that has a row. */
interface PlantedRow {
	readonly plant: Plant;
	readonly kind: ThreadKind;
	readonly route: RouteName;
	readonly event: ImportEvent;
	readonly run: string;
}

const PLANTED_TARGETS: ReadonlyArray<Omit<PlantedRow, "plant" | "run"> & { readonly run: (plant: Plant) => string }> = [
	{
		kind: "terminal-output",
		route: "cli-host",
		event: "module-import",
		run: plant => `terminal-output/cli-host-planted-${plant}`,
	},
	{
		kind: "terminal-output",
		route: "cli-host",
		event: "handler-ready",
		run: plant => `terminal-output/cli-host-planted-${plant}`,
	},
	{
		kind: "terminal-output",
		route: "cli-host",
		event: "repeated-replay",
		run: plant => `terminal-output/cli-host-planted-${plant}`,
	},
	{
		kind: "terminal-output",
		route: "direct",
		event: "module-import",
		run: plant => `terminal-output/direct-planted-${plant}`,
	},
	{
		kind: "terminal-output",
		route: "direct",
		event: "handler-ready",
		run: plant => `terminal-output/direct-planted-${plant}`,
	},
	{ kind: "computer", route: "cli-host", event: "link-closed", run: plant => `computer/cli-host-planted-${plant}` },
	{ kind: "js-eval", route: "direct", event: "subprocess-fallback", run: plant => `js-eval/direct-planted-${plant}` },
	{
		kind: "tab",
		route: "direct",
		event: "async-inline-fallback",
		run: plant => `tab/inline-fallback-planted-${plant}`,
	},
	{ kind: "subagent", route: "direct", event: "snapshot-message", run: plant => `subagent/snapshot-planted-${plant}` },
];

const PLANTED_ROWS: readonly PlantedRow[] = (["read", "parse"] as const).flatMap(plant =>
	PLANTED_TARGETS.map(target => ({ ...target, plant, run: target.run(plant) })),
);

const importRowName = (row: ImportRow): string => `ST-IMPORT ${row.kind} ${row.route} ${row.event}`;
const plantedRowName = (row: PlantedRow): string =>
	`ST-PLANTED-${row.plant.toUpperCase()} ${row.kind} ${row.route} ${row.event}`;
const INVENTORY_NAME = "inventories every worker selector";
const CWD_SOURCE_CLI = "ST-CWD process source-cli removed-cwd";
const CWD_SELECTOR_CHILD = "ST-CWD process selector-child removed-cwd";
const PRELOAD_ROW = "ST-PRELOAD thread dev-launcher worker-reentry";

/** Every test of this file, frozen: a row missing from the file, or one not listed here, fails the inventory. */
const FROZEN_ROWS: readonly string[] = [
	INVENTORY_NAME,
	"ST-IMPORT subagent cli-host module-import",
	"ST-IMPORT subagent cli-host handler-ready",
	"ST-IMPORT subagent direct module-import",
	"ST-IMPORT subagent direct handler-ready",
	"ST-IMPORT subagent direct snapshot-message",
	"ST-IMPORT tab cli-host module-import",
	"ST-IMPORT tab cli-host handler-ready",
	"ST-IMPORT tab cli-host link-closed",
	"ST-IMPORT tab direct module-import",
	"ST-IMPORT tab direct handler-ready",
	"ST-IMPORT tab direct link-closed",
	"ST-IMPORT tab direct async-inline-fallback",
	"ST-IMPORT computer cli-host module-import",
	"ST-IMPORT computer cli-host handler-ready",
	"ST-IMPORT computer cli-host link-closed",
	"ST-IMPORT computer direct module-import",
	"ST-IMPORT computer direct handler-ready",
	"ST-IMPORT computer direct link-closed",
	"ST-IMPORT js-eval cli-host module-import",
	"ST-IMPORT js-eval cli-host handler-ready",
	"ST-IMPORT js-eval cli-host link-closed",
	"ST-IMPORT js-eval direct module-import",
	"ST-IMPORT js-eval direct handler-ready",
	"ST-IMPORT js-eval direct link-closed",
	"ST-IMPORT js-eval direct subprocess-fallback",
	"ST-IMPORT terminal-output cli-host module-import",
	"ST-IMPORT terminal-output cli-host handler-ready",
	"ST-IMPORT terminal-output cli-host link-closed",
	"ST-IMPORT terminal-output cli-host repeated-replay",
	"ST-IMPORT terminal-output direct module-import",
	"ST-IMPORT terminal-output direct handler-ready",
	"ST-IMPORT terminal-output direct repeated-replay",
	"ST-IMPORT parent-watchdog cli-host module-import",
	"ST-IMPORT parent-watchdog cli-host handler-ready",
	"ST-IMPORT parent-watchdog direct module-import",
	"ST-IMPORT parent-watchdog direct handler-ready",
	"ST-IMPORT stats-sync cli-host module-import",
	"ST-IMPORT stats-sync cli-host handler-ready",
	"ST-IMPORT stats-sync direct module-import",
	"ST-IMPORT stats-sync direct handler-ready",
	"ST-PLANTED-READ terminal-output cli-host module-import",
	"ST-PLANTED-READ terminal-output cli-host handler-ready",
	"ST-PLANTED-READ terminal-output cli-host repeated-replay",
	"ST-PLANTED-READ terminal-output direct module-import",
	"ST-PLANTED-READ terminal-output direct handler-ready",
	"ST-PLANTED-READ computer cli-host link-closed",
	"ST-PLANTED-READ js-eval direct subprocess-fallback",
	"ST-PLANTED-READ tab direct async-inline-fallback",
	"ST-PLANTED-READ subagent direct snapshot-message",
	"ST-PLANTED-PARSE terminal-output cli-host module-import",
	"ST-PLANTED-PARSE terminal-output cli-host handler-ready",
	"ST-PLANTED-PARSE terminal-output cli-host repeated-replay",
	"ST-PLANTED-PARSE terminal-output direct module-import",
	"ST-PLANTED-PARSE terminal-output direct handler-ready",
	"ST-PLANTED-PARSE computer cli-host link-closed",
	"ST-PLANTED-PARSE js-eval direct subprocess-fallback",
	"ST-PLANTED-PARSE tab direct async-inline-fallback",
	"ST-PLANTED-PARSE subagent direct snapshot-message",
	CWD_SOURCE_CLI,
	CWD_SELECTOR_CHILD,
	PRELOAD_ROW,
];

/** What a consumer observes when the event's observation regresses. */
const CONSUMER_FAILURE: Readonly<Record<ImportEvent, string>> = {
	"module-import":
		"a worker realm reads or parses startup configuration while its modules load, before it has a link to the main " +
		"thread: its text-format parsers then run locally for good (the N1-N3 failure) and its settings come from files " +
		"Bun did not read",
	"handler-ready":
		"configuration is read or parsed before the worker is ready, or the worker no longer answers a request posted " +
		"before its handler existed",
	"link-closed":
		"closing a worker's transport triggers a configuration read or a new handshake, or the worker no longer shuts down " +
		"as the product expects",
	"constructor-fallback": "a refused Worker start falls back through a realm that reads configuration",
	"async-inline-fallback":
		"the tab's inline fallback after a failed asynchronous worker start reads configuration, or no longer runs",
	"subprocess-fallback":
		"the evaluator's fallback from a failed subprocess to a Worker reads configuration, or no longer reaches the Worker",
	"repeated-replay":
		"every legacy terminal-output replay re-reads and re-parses startup configuration in its fresh worker, or a replay " +
		"worker is not terminated",
	"snapshot-message":
		"a settings snapshot travels in the subagent init message or is read in the worker, or SubagentWorker's init no " +
		"longer has the fields the worker parser and the hand-written fixtures use",
};

// ---------------------------------------------------------------------------------------------------------------
// The instrumented copy.
// ---------------------------------------------------------------------------------------------------------------

/** The entry modules that get the observer import: the CLI entry and every worker module a route loads directly. */
const INSTRUMENTED_ENTRIES: readonly string[] = [
	"packages/coding-agent/src/cli.ts",
	"packages/coding-agent/src/thread/subagent-worker-entry.ts",
	"packages/coding-agent/src/tools/browser/tab-worker-entry.ts",
	"packages/coding-agent/src/launch/terminal-output-worker.ts",
	"packages/coding-agent/src/tools/computer/worker-entry.ts",
	"packages/coding-agent/src/eval/js/worker-entry.ts",
	"packages/coding-agent/src/subprocess/parent-watchdog-worker.ts",
	"packages/stats/src/sync-worker.ts",
];

/** Top-level directories the copy holds: the packages and their installed dependencies, which the routes load. */
const COPIED_DIRECTORIES: ReadonlySet<string> = new Set(["packages", "node_modules"]);

interface InstrumentedCopy {
	readonly root: string;
	readonly observations: string;
	readonly vehicle: string;
	readonly cli: string;
	readonly fixtureCwd: string;
}

interface CopyCounts {
	linked: number;
	copied: number;
	symlinks: number;
}

/** Where a link to `destination` points in the copy: the same place, when the copy holds it; else the tree's file. */
function rebasedLink(destination: string, linkDirectory: string, root: string): string {
	const relative = path.relative(REPO_ROOT, destination);
	const copied =
		!relative.startsWith("..") && !path.isAbsolute(relative) && COPIED_DIRECTORIES.has(relative.split(path.sep)[0]);
	return copied ? path.relative(linkDirectory, path.join(root, relative)) : destination;
}

function linkOrCopy(from: string, to: string, counts: CopyCounts): void {
	try {
		fs.linkSync(from, to);
		counts.linked++;
	} catch {
		fs.copyFileSync(from, to);
		counts.copied++;
	}
}

function mirror(source: string, target: string, root: string, changed: ReadonlySet<string>, counts: CopyCounts): void {
	fs.mkdirSync(target, { recursive: true });
	for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
		const from = path.join(source, entry.name);
		const to = path.join(target, entry.name);
		if (entry.isSymbolicLink()) {
			// A workspace package's link resolves to the package's copy, so its worker modules are the copy's.
			fs.symlinkSync(rebasedLink(path.resolve(source, fs.readlinkSync(from)), target, root), to);
			counts.symlinks++;
		} else if (entry.isDirectory()) {
			mirror(from, to, root, changed, counts);
		} else if (entry.isFile() && !changed.has(from)) {
			linkOrCopy(from, to, counts);
		}
	}
}

function observerImport(entry: string): string {
	const relative = path
		.relative(path.dirname(path.join(REPO_ROOT, entry)), path.join(REPO_ROOT, FIXTURES, "observer.cjs"))
		.split(path.sep)
		.join("/");
	return `import "${relative.startsWith(".") ? relative : `./${relative}`}";`;
}

function buildCopy(): InstrumentedCopy {
	const missing = INSTRUMENTED_ENTRIES.filter(entry => !fs.existsSync(path.join(REPO_ROOT, entry)));
	if (missing.length > 0) throw new Error(`this tree lacks the instrumented entries ${missing.join(", ")}`);
	const root = fs.mkdtempSync(path.join(path.dirname(REPO_ROOT), `.${path.basename(REPO_ROOT)}-startup-routes-`));
	try {
		const changed = new Set(INSTRUMENTED_ENTRIES.map(entry => path.join(REPO_ROOT, entry)));
		const counts: CopyCounts = { linked: 0, copied: 0, symlinks: 0 };
		for (const entry of fs.readdirSync(REPO_ROOT, { withFileTypes: true })) {
			const from = path.join(REPO_ROOT, entry.name);
			if (entry.isDirectory() && COPIED_DIRECTORIES.has(entry.name))
				mirror(from, path.join(root, entry.name), root, changed, counts);
			else if (entry.isFile()) linkOrCopy(from, path.join(root, entry.name), counts);
		}
		const diff: string[] = [];
		for (const entry of INSTRUMENTED_ENTRIES) {
			const original = fs.readFileSync(path.join(REPO_ROOT, entry), "utf8");
			const line = observerImport(entry);
			const hashbang = original.startsWith("#!") ? original.indexOf("\n") + 1 : 0;
			const target = path.join(root, entry);
			// A new file, never written through a link: the tree's own file keeps its bytes.
			fs.writeFileSync(target, `${original.slice(0, hashbang)}${line}\n${original.slice(hashbang)}`, { flag: "wx" });
			if (fs.statSync(target).ino === fs.statSync(path.join(REPO_ROOT, entry)).ino) {
				throw new Error(`${entry} in the copy shares the tree's inode`);
			}
			const at = hashbang === 0 ? 0 : 1;
			diff.push(`--- a/${entry}\n+++ b/${entry}\n@@ -${at},0 +${at + 1} @@\n+${line}`);
		}
		fs.writeFileSync(path.join(root, COPY_MARKER), `instrumented copy of ${REPO_ROOT}\n`);
		fs.mkdirSync(path.join(root, OBSERVATION_DIRECTORY));
		console.info(
			JSON.stringify({
				case: `${SUITE} instrumented copy`,
				tree: REPO_ROOT,
				copy: root,
				counts,
				changed: INSTRUMENTED_ENTRIES,
			}),
		);
		console.info(diff.join("\n"));
	} catch (error) {
		fs.rmSync(root, { recursive: true, force: true });
		throw error;
	}
	return {
		root,
		observations: path.join(root, OBSERVATION_DIRECTORY),
		vehicle: path.join(root, FIXTURES, "route-vehicle.ts"),
		cli: path.join(root, "packages/coding-agent/src/cli.ts"),
		fixtureCwd: path.join(root, FIXTURES, "cli-host-cwd"),
	};
}

let copyState: InstrumentedCopy | Error | undefined;

function instrumentedCopy(): InstrumentedCopy {
	if (copyState === undefined) {
		try {
			copyState = buildCopy();
		} catch (error) {
			copyState = error instanceof Error ? error : new Error(String(error));
		}
	}
	if (copyState instanceof Error) throw new Error(`failed setup: the instrumented copy: ${copyState.message}`);
	return copyState;
}

afterAll(() => {
	if (copyState !== undefined && !(copyState instanceof Error))
		fs.rmSync(copyState.root, { recursive: true, force: true });
}, 120_000);

// ---------------------------------------------------------------------------------------------------------------
// Vehicle runs, record files and event windows.
// ---------------------------------------------------------------------------------------------------------------

interface Realm {
	readonly file: string;
	readonly header: RealmRecord;
	readonly records: readonly ObserverRecord[];
}

interface VehicleRun {
	readonly name: string;
	readonly pid: number;
	readonly exitCode: number | null;
	readonly signalCode: string | null;
	readonly stderr: string;
	readonly lines: ReadonlyArray<Record<string, unknown>>;
	readonly cuts: ReadonlyMap<string, Readonly<Record<string, number>>>;
	readonly realms: readonly Realm[];
	readonly copy: InstrumentedCopy;
}

interface WindowRecord {
	readonly realm: Realm;
	readonly record: ObserverRecord;
}

function readRealms(copy: InstrumentedCopy, pid: number): Realm[] {
	const realms: Realm[] = [];
	for (const file of fs.readdirSync(copy.observations).sort()) {
		if (!file.startsWith(`${pid}-`)) continue;
		const records = fs
			.readFileSync(path.join(copy.observations, file), "utf8")
			.split("\n")
			.filter(line => line.length > 0)
			.map(line => JSON.parse(line) as ObserverRecord);
		const header = records[0];
		if (header?.type !== "realm") throw new Error(`failed setup: record file ${file} does not start with its realm`);
		realms.push({ file, header, records });
	}
	return realms;
}

function runnerDirectory(): string {
	const cwd = process.cwd();
	for (const name of ["bunfig.toml", "tsconfig.json"]) {
		if (!fs.existsSync(path.join(cwd, name))) {
			throw new Error(`failed setup: the direct routes start in the runner's directory ${cwd}, which lacks ${name}`);
		}
	}
	return cwd;
}

const vehicleRuns = new Map<string, Promise<VehicleRun>>();

function vehicle(name: string): Promise<VehicleRun> {
	let run = vehicleRuns.get(name);
	if (!run) {
		run = runVehicle(name);
		vehicleRuns.set(name, run);
	}
	return run;
}

/** Whether the realm's ES-module `node:fs` bindings hold the observer's wrappers, so its reads are all seen. */
function isArmed(realm: Realm): boolean {
	return realm.records.some(record => record.type === "armed" && record.fs && record.fsPromises);
}

/**
 * The run, from the first attempt whose every realm the observer armed. An attempt with a realm it did not arm
 * (observer.cjs: Bun's module loader can build that realm's `node:fs` namespace first) is an incomplete
 * observation, so it is run again rather than judged; every attempt is logged.
 */
async function runVehicle(name: string): Promise<VehicleRun> {
	const unarmed: string[] = [];
	for (let attempt = 1; attempt <= VEHICLE_ATTEMPTS; attempt++) {
		const run = await runVehicleAttempt(name, attempt);
		const missed = run.realms.filter(realm => !isArmed(realm));
		if (missed.length === 0) return run;
		unarmed.push(`attempt ${attempt}: ${missed.map(realm => realmLabel(run, realm)).join(", ")}`);
	}
	throw new Error(`failed setup: vehicle run ${name}: a realm of every attempt was not armed (${unarmed.join("; ")})`);
}

async function runVehicleAttempt(name: string, attempt: number, argument?: string): Promise<VehicleRun> {
	const copy = instrumentedCopy();
	const cwd = name.includes("/cli-host") ? copy.fixtureCwd : runnerDirectory();
	const command = [process.execPath, copy.vehicle, name, ...(argument === undefined ? [] : [argument])];
	const proc = Bun.spawn(command, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		proc.kill("SIGKILL");
	}, VEHICLE_TIMEOUT_MS);
	const [stdout, stderr] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	clearTimeout(timer);
	const lines = stdout
		.split("\n")
		.filter(line => line.startsWith(VEHICLE_LINE_PREFIX))
		.map(line => JSON.parse(line.slice(VEHICLE_LINE_PREFIX.length)) as Record<string, unknown>);
	const cuts = new Map<string, Record<string, number>>();
	for (const line of lines) {
		if (typeof line.cut === "string") cuts.set(line.cut, line.files as Record<string, number>);
	}
	const run: VehicleRun = {
		name,
		pid: proc.pid,
		exitCode: proc.exitCode,
		signalCode: proc.signalCode,
		stderr,
		lines,
		cuts,
		realms: readRealms(copy, proc.pid),
		copy,
	};
	console.info(
		JSON.stringify({
			case: `${SUITE} vehicle run`,
			run: name,
			attempt,
			cwd,
			pid: run.pid,
			exitCode: run.exitCode,
			signalCode: run.signalCode,
			timedOut,
			realms: run.realms.map(realm => ({
				file: realm.file,
				...realm.header,
				armed: isArmed(realm),
				records: realm.records.length - 1,
			})),
			lines,
			stderr: stderr.slice(-4000),
		}),
	);
	const setup = lines.filter(line => typeof line.setup === "string").map(line => String(line.setup));
	if (timedOut) setup.push(`the vehicle ran past ${VEHICLE_TIMEOUT_MS} ms and was killed`);
	const watchdogRun = name.startsWith("parent-watchdog/");
	if (!watchdogRun && !lines.some(line => line.done === name)) setup.push("the vehicle did not finish its run");
	if (watchdogRun && run.signalCode !== "SIGKILL" && !lines.some(line => line.done === name)) {
		setup.push(`the vehicle neither finished nor was killed (exit ${run.exitCode}, signal ${run.signalCode})`);
	}
	if (!run.realms.some(realm => realm.header.isMainThread)) setup.push("the vehicle's own realm wrote no record file");
	for (const realm of run.realms) {
		if (realm.header.readerBeforeObserver)
			setup.push(`${realmLabel(run, realm)} evaluated the reader before the observer`);
	}
	if (setup.length > 0)
		throw new Error(`failed setup: vehicle run ${name}: ${setup.join("; ")}\n${stderr.slice(-2000)}`);
	return run;
}

function realmLabel(run: VehicleRun, realm: Realm): string {
	const main = path.relative(run.copy.root, realm.header.main) || realm.header.main;
	return `${realm.header.isMainThread ? "host" : "worker"} realm ${main}${realm.header.argv.length ? ` ${realm.header.argv.join(" ")}` : ""}`;
}

function cutOf(run: VehicleRun, label: string): Readonly<Record<string, number>> {
	const cut = run.cuts.get(label);
	if (!cut) throw new Error(`failed setup: vehicle run ${run.name} wrote no '${label}' cut`);
	return cut;
}

/** Every record of every realm of the run between two cuts; to the end of each record file without `to`. */
function slice(run: VehicleRun, from: string, to?: string): WindowRecord[] {
	const start = cutOf(run, from);
	const end = to === undefined ? undefined : cutOf(run, to);
	const out: WindowRecord[] = [];
	for (const realm of run.realms) {
		const first = start[realm.file] ?? 0;
		const last = end === undefined ? realm.records.length : (end[realm.file] ?? 0);
		for (let index = Math.max(first, 1); index < last; index++) out.push({ realm, record: realm.records[index] });
	}
	return out;
}

/** Worker realms whose record file appeared between two cuts: the realms a window started. */
function startedRealms(run: VehicleRun, from: string, to?: string): Realm[] {
	const start = cutOf(run, from);
	const end = to === undefined ? undefined : cutOf(run, to);
	return run.realms.filter(
		realm =>
			!realm.header.isMainThread &&
			start[realm.file] === undefined &&
			(end === undefined || end[realm.file] !== undefined),
	);
}

function observations(run: VehicleRun, name: string): Array<Record<string, unknown>> {
	return run.lines.filter(line => line.observation === name);
}

function observation(run: VehicleRun, name: string): Record<string, unknown> {
	const found = observations(run, name)[0];
	if (!found) throw new Error(`failed setup: vehicle run ${run.name} recorded no '${name}' observation`);
	return found;
}

function configActivity(window: readonly WindowRecord[]): WindowRecord[] {
	return window.filter(({ record }) => record.type === "read" || record.type === "parse");
}

/** A read or parse that ran as part of a module's evaluation: what the module-import observation counts. */
function duringModuleEvaluation(record: ObserverRecord): boolean {
	return (record.type === "read" || record.type === "parse") && record.moduleEvaluation;
}

function describeRecord(run: VehicleRun, { realm, record }: WindowRecord): string {
	if (record.type === "read") {
		return `${realmLabel(run, realm)}: ${record.api} ${record.path}${record.moduleEvaluation ? " during module evaluation" : ""} from ${record.caller}`;
	}
	if (record.type === "parse") {
		return `${realmLabel(run, realm)}: ${record.api} ${JSON.stringify(record.input)}${record.moduleEvaluation ? " during module evaluation" : ""} from ${record.caller}`;
	}
	return `${realmLabel(run, realm)}: ${record.type}`;
}

interface EventWindow {
	readonly label: string;
	readonly records: readonly WindowRecord[];
	/** Worker realms the window started, where the event starts one. */
	readonly started: readonly Realm[];
}

/** The window of `event` in `run`: from its "state before" barrier to its observation, over every realm of the run. */
function eventWindows(run: VehicleRun, event: ImportEvent): EventWindow[] {
	const watchdog = run.name.startsWith("parent-watchdog/");
	switch (event) {
		case "module-import":
		case "handler-ready": {
			// A watchdog never replies; its observation is this process being killed, so the window runs to the end.
			const end = watchdog ? undefined : "ready";
			return [
				{ label: "start..ready", records: slice(run, "start", end), started: startedRealms(run, "start", end) },
			];
		}
		case "link-closed":
			return [
				{
					label: "close..exited",
					records: slice(run, "close", "exited"),
					started: startedRealms(run, "close", "exited"),
				},
			];
		case "repeated-replay":
			return [2, 3].map(replay => {
				const from = `replay-${replay}-start`;
				const to = run.cuts.has(`replay-${replay}-exited`) ? `replay-${replay}-exited` : `replay-${replay}-ready`;
				return { label: `replay ${replay}`, records: slice(run, from, to), started: startedRealms(run, from, to) };
			});
		case "subprocess-fallback":
			return [
				{
					label: "fallback..ready",
					records: slice(run, "fallback", "ready"),
					started: startedRealms(run, "fallback", "ready"),
				},
			];
		case "async-inline-fallback":
			return [
				{
					label: "fallback..fallback-reached",
					records: slice(run, "fallback", "fallback-reached"),
					started: startedRealms(run, "fallback", "fallback-reached"),
				},
			];
		case "snapshot-message": {
			const marked = run.realms.find(realm =>
				realm.records.some(record => record.type === "mark" && record.label === "init-received"),
			);
			if (!marked) throw new Error(`failed setup: vehicle run ${run.name} recorded no init-received mark`);
			const markIndex = marked.records.findIndex(
				record => record.type === "mark" && record.label === "init-received",
			);
			const ready = cutOf(run, "ready");
			const records = slice(run, "start", "ready").filter(entry => entry.realm !== marked);
			for (let index = markIndex + 1; index < (ready[marked.file] ?? 0); index++) {
				records.push({ realm: marked, record: marked.records[index] });
			}
			return [{ label: "init-received..ready", records, started: [] }];
		}
		case "constructor-fallback":
			throw new Error("failed setup: constructor-fallback has no executed row");
	}
}

/** The observation of `event` beyond its window: what the product must still do. Failures are behavioural. */
function eventFailures(run: VehicleRun, row: ImportRow, windows: readonly EventWindow[]): string[] {
	const failures: string[] = [];
	const readiness = (): void => {
		if (run.name.startsWith("parent-watchdog/")) {
			const watchedGone = observations(run, "watched-process-exited").length > 0;
			if (!(watchedGone && run.signalCode === "SIGKILL")) {
				failures.push(
					`the watchdog did not kill its process after the watched pid exited (signal ${run.signalCode})`,
				);
			}
			return;
		}
		if (row.kind === "terminal-output") {
			const first = observations(run, "replay").find(line => line.replay === 1);
			const result: unknown = first?.result;
			if (typeof result !== "object" || result === null || Reflect.get(result, "ok") !== true) {
				failures.push(`the first replay gave no result: ${JSON.stringify(first ?? null)}`);
			}
			return;
		}
		const ready = observation(run, "readiness");
		if (ready.reached !== true) failures.push(`readiness changed: ${JSON.stringify(ready)}`);
	};
	switch (row.event) {
		case "module-import":
			if (windows[0].started.length === 0)
				throw new Error(`failed setup: vehicle run ${run.name} started no worker realm`);
			break;
		case "handler-ready":
			if (windows[0].started.length === 0)
				throw new Error(`failed setup: vehicle run ${run.name} started no worker realm`);
			readiness();
			break;
		case "link-closed": {
			const shutdown: Record<string, unknown> =
				(row.kind === "terminal-output"
					? observations(run, "replay").find(line => line.replay === 1)
					: observation(run, "shutdown")) ?? {};
			if (shutdown.exited !== true)
				failures.push(`the worker did not end after its transport closed: ${JSON.stringify(shutdown)}`);
			if ("closedReplies" in shutdown && shutdown.closedReplies !== 1) {
				failures.push(`expected one closed reply, got ${String(shutdown.closedReplies)}`);
			}
			const after = Array.isArray(shutdown.messagesAfterClose) ? shutdown.messagesAfterClose : [];
			if (after.length > 0) failures.push(`messages after the transport closed: ${JSON.stringify(after)}`);
			if (row.kind === "terminal-output" && shutdown.messagesAfterResult !== 0) {
				failures.push(`messages after the result: ${String(shutdown.messagesAfterResult)}`);
			}
			if (windows[0].started.length > 0) failures.push("a worker realm started after the transport closed");
			break;
		}
		case "repeated-replay": {
			const replays = observations(run, "replay");
			const first = replays.find(line => line.replay === 1);
			const seen = new Set<string>(
				startedRealms(run, "start", run.cuts.has("exited") ? "exited" : "ready").map(realm => realm.file),
			);
			for (const [index, window] of windows.entries()) {
				const replay = index + 2;
				const line = replays.find(entry => entry.replay === replay);
				if (window.started.length !== 1) {
					throw new Error(
						`failed setup: replay ${replay} started ${window.started.length} worker realms, not one`,
					);
				}
				const realm = window.started[0];
				if (seen.has(realm.file)) failures.push(`replay ${replay} reused the realm ${realm.file}`);
				seen.add(realm.file);
				if (JSON.stringify(line?.result ?? null) !== JSON.stringify(first?.result ?? null)) {
					failures.push(
						`replay ${replay} gave ${JSON.stringify(line?.result ?? null)}, replay 1 ${JSON.stringify(first?.result ?? null)}`,
					);
				}
				if (row.route === "cli-host" && line?.exited !== true)
					failures.push(`replay ${replay}'s worker was not terminated`);
			}
			break;
		}
		case "subprocess-fallback": {
			const ready = observation(run, "readiness");
			if (ready.reached !== true)
				failures.push(`the fallback Worker did not run the cell: ${JSON.stringify(ready)}`);
			const logs = Array.isArray(ready.fallbackLogs) ? ready.fallbackLogs : [];
			if (logs.length !== 1)
				failures.push(`expected the product's one spawn-fallback log, got ${JSON.stringify(logs)}`);
			if (!windows[0].started.some(realm => realm.header.main.endsWith("/src/eval/js/worker-entry.ts"))) {
				failures.push("no Worker realm on eval/js/worker-entry.ts started after the refused subprocess");
			}
			break;
		}
		case "async-inline-fallback": {
			const fallback = observation(run, "inline-fallback");
			const inline =
				fallback.acquired === true
					? fallback.mode === "inline"
					: String(fallback.error ?? "").includes("inline fallback also failed");
			if (fallback.fallbackSeen !== true || !inline)
				failures.push(`the inline fallback did not run: ${JSON.stringify(fallback)}`);
			break;
		}
		case "snapshot-message": {
			readiness();
			const mark = run.realms
				.flatMap(realm => realm.records)
				.find(record => record.type === "mark" && record.label === "init-received");
			const data = mark?.type === "mark" ? mark.data : undefined;
			const keys = typeof data === "object" && data !== null ? Reflect.get(data, "keys") : undefined;
			if (JSON.stringify(keys) !== JSON.stringify(["counter", "replyPort", "threadId", "type"])) {
				failures.push(`SubagentWorker's init carried the fields ${JSON.stringify(keys)}`);
			}
			break;
		}
		case "constructor-fallback":
			throw new Error("failed setup: constructor-fallback has no executed row");
	}
	return failures;
}

async function checkImportRow(row: ImportRow): Promise<void> {
	const run = await vehicle(row.run);
	const windows = eventWindows(run, row.event);
	const failures = eventFailures(run, row, windows);
	const violations = windows.flatMap(window =>
		configActivity(window.records)
			.filter(entry => row.event !== "module-import" || duringModuleEvaluation(entry.record))
			.map(entry => `${window.label}: ${describeRecord(run, entry)}`),
	);
	console.info(
		JSON.stringify({
			case: `${SUITE} ${importRowName(row)}`,
			run: run.name,
			windows: windows.map(window => ({
				label: window.label,
				records: window.records.length,
				started: window.started.map(realm => realmLabel(run, realm)),
			})),
			violations,
			failures,
		}),
	);
	expect({ violations, failures }, `If this regresses, ${CONSUMER_FAILURE[row.event]}.`).toEqual({
		violations: [],
		failures: [],
	});
}

function isPlanted(plant: Plant, record: ObserverRecord): boolean {
	if (plant === "read")
		return record.type === "read" && record.path.replaceAll("\\", "/").endsWith("/planted/bunfig.toml");
	return record.type === "parse" && record.input.startsWith(PLANTED_PARSE_INPUT.slice(0, 40));
}

async function checkPlantedRow(row: PlantedRow): Promise<void> {
	const run = await vehicle(row.run);
	if (row.event === "link-closed" && observation(run, "shutdown").planted !== true) {
		throw new Error(
			`failed setup: vehicle run ${run.name}: the planted realm never ran its plant after the transport closed`,
		);
	}
	const windows = eventWindows(run, row.event);
	const seen = windows.map(window => ({
		label: window.label,
		planted: window.records
			.filter(entry => isPlanted(row.plant, entry.record))
			.filter(entry => row.event !== "module-import" || duringModuleEvaluation(entry.record))
			.map(entry => describeRecord(run, entry)),
	}));
	console.info(JSON.stringify({ case: `${SUITE} ${plantedRowName(row)}`, run: run.name, seen }));
	const blind = seen.filter(window => window.planted.length === 0).map(window => window.label);
	expect(
		blind,
		`If this regresses, the ${row.event} observation misses a planted ${row.plant}, so a clean ST-IMPORT ${row.event} row ` +
			"no longer proves that no configuration was read or parsed.",
	).toEqual([]);
}

// ---------------------------------------------------------------------------------------------------------------
// ST-CWD and ST-PRELOAD: processes started by the test itself, outside the vehicle.
// ---------------------------------------------------------------------------------------------------------------

interface ProcessOutcome {
	readonly pid: number;
	readonly exitCode: number | null;
	readonly signalCode: string | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut: boolean;
}

async function settle(proc: Bun.Subprocess<"ignore", "pipe", "pipe">, timeoutMs: number): Promise<ProcessOutcome> {
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		proc.kill("SIGKILL");
	}, timeoutMs);
	const [stdout, stderr] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	clearTimeout(timer);
	return { pid: proc.pid, exitCode: proc.exitCode, signalCode: proc.signalCode, stdout, stderr, timedOut };
}

/** A shell script that enters the directory `$1`, removes it, and runs Bun with the rest of its arguments there. */
const FROM_REMOVED_DIRECTORY = 'cd "$1" && rmdir "$1" && shift && exec "$@"';

function removedDirectory(): { base: string; removed: string } {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "omp-startup-routes-cwd-"));
	const removed = path.join(base, "removed");
	fs.mkdirSync(removed);
	return { base, removed };
}

function exitRecord(realm: Realm | undefined): ObserverRecord | null {
	return realm?.records.find(record => record.type === "exit") ?? null;
}

function stringEnv(overrides: Record<string, string>): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) if (typeof value === "string") env[name] = value;
	return { ...env, ...overrides };
}

// ---------------------------------------------------------------------------------------------------------------

const registered = new Set<string>();

function row(name: string, body: () => Promise<void> | void, timeoutMs = ROW_TIMEOUT_MS): void {
	if (registered.has(name)) throw new Error(`duplicate row ${name}`);
	registered.add(name);
	it(name, body, timeoutMs);
}

describe(SUITE, () => {
	row(
		INVENTORY_NAME,
		() => {
			// If this regresses, a worker selector or startup route of the dispatcher goes without its row or recorded
			// disposition, and a startup read on that route ships unproved.
			const failures: string[] = [];
			const selectors = new Set(SELECTORS.map(entry => entry.selector));
			if (SELECTORS.length !== 20 || selectors.size !== 20)
				failures.push(`expected 20 distinct selectors, got ${selectors.size}`);
			if (new Set(SELECTORS.map(entry => entry.constant)).size !== SELECTORS.length)
				failures.push("duplicate selector constant");
			for (const entry of SELECTORS) {
				if (!isWorkerHostSelector(entry.selector))
					failures.push(`${entry.constant}: the dispatcher's gate refuses ${entry.selector}`);
			}
			const threads = SELECTORS.filter((entry): entry is ThreadSelector => entry.kind === "thread");
			const processes = SELECTORS.filter((entry): entry is ProcessSelector => entry.kind === "process");
			if (threads.length !== 7 || processes.length !== 13) {
				failures.push(`expected 7 thread and 13 process selectors, got ${threads.length} and ${processes.length}`);
			}
			const threadKinds = threads.map(entry => entry.threadKind).sort();
			if (JSON.stringify(threadKinds) !== JSON.stringify([...THREAD_KINDS].sort())) {
				failures.push(`thread selectors cover ${threadKinds.join(", ")}`);
			}
			for (const entry of processes) {
				if (entry.spawn.length === 0)
					failures.push(`${entry.constant}: no spawn site for its process-only disposition`);
			}
			if (!fs.existsSync(path.join(REPO_ROOT, FIXTURES, "route-vehicle.ts")))
				failures.push("the route vehicle fixture is missing");
			for (const kind of THREAD_KINDS) {
				for (const route of ROUTES) {
					const routeEntry = ST_TABLE.filter(entry => entry.kind === kind && entry.route === route);
					if (routeEntry.length !== 1) {
						failures.push(`${kind} ${route}: ${routeEntry.length} ST table entries`);
						continue;
					}
					if (routeEntry[0].runs.length === 0 || routeEntry[0].realms.length === 0) {
						failures.push(`${kind} ${route}: no real-route fixture run or realm`);
					}
					for (const event of EVENTS) {
						const rows = IMPORT_ROWS.filter(
							entry => entry.kind === kind && entry.route === route && entry.event === event,
						);
						const dispositions = DISPOSITIONS.filter(
							entry => entry.kind === kind && entry.route === route && entry.event === event,
						);
						if (rows.length + dispositions.length !== 1) {
							failures.push(
								`${kind} ${route} ${event}: ${rows.length} rows and ${dispositions.length} dispositions`,
							);
						}
						for (const entry of rows) {
							if (!routeEntry[0].runs.includes(entry.run))
								failures.push(`${importRowName(entry)}: run ${entry.run} not in the ST table`);
						}
					}
				}
			}
			for (const event of EVENTS) {
				if (!IMPORT_ROWS.some(entry => entry.event === event)) continue;
				for (const plant of ["read", "parse"] as const) {
					if (!PLANTED_ROWS.some(entry => entry.event === event && entry.plant === plant)) {
						failures.push(`${event}: no planted ${plant} control`);
					}
				}
			}
			for (const routeEntry of ST_TABLE) {
				for (const realm of routeEntry.realms) {
					if (realm.firstEvaluation === "never") continue;
					for (const name of realm.firstEvaluation) {
						if (!registered.has(name)) failures.push(`ST table names the unregistered row ${name}`);
					}
				}
			}
			const expected = [...FROZEN_ROWS].sort();
			const actual = [...registered].sort();
			for (const name of expected) if (!registered.has(name)) failures.push(`omitted row ${name}`);
			for (const name of actual)
				if (!FROZEN_ROWS.includes(name)) failures.push(`row not in the frozen inventory ${name}`);
			console.info(
				JSON.stringify({
					case: `${SUITE} ${INVENTORY_NAME}`,
					selectorTableCommit: SELECTOR_TABLE_COMMIT,
					selectors: SELECTORS.map(entry =>
						entry.kind === "thread" ? entry : { ...entry, disposition: PROCESS_DISPOSITION },
					),
					stTable: ST_TABLE,
					dispositions: DISPOSITIONS,
					rows: actual,
					failures,
				}),
			);
			expect(failures).toEqual([]);
		},
		30_000,
	);

	for (const entry of IMPORT_ROWS) row(importRowName(entry), () => checkImportRow(entry));
	for (const entry of PLANTED_ROWS) row(plantedRowName(entry), () => checkPlantedRow(entry));

	row(
		CWD_SOURCE_CLI,
		async () => {
			// If this regresses, omp started from a directory that was removed under it fails at startup instead of
			// recovering to an accessible directory as the rest of startup does (utils/src/dirs.ts:259-283).
			const copy = instrumentedCopy();
			const { base, removed } = removedDirectory();
			try {
				const proc = Bun.spawn(
					[
						"/bin/sh",
						"-c",
						FROM_REMOVED_DIRECTORY,
						"sh",
						removed,
						process.execPath,
						"--no-env-file",
						copy.cli,
						"--smoke-test",
					],
					{ cwd: base, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
				);
				const outcome = await settle(proc, SMOKE_TIMEOUT_MS);
				const realms = readRealms(copy, outcome.pid);
				const main = realms.find(realm => realm.header.isMainThread);
				const record = {
					case: `${SUITE} ${CWD_SOURCE_CLI}`,
					removed,
					...outcome,
					realms: realms.map(realm => ({ file: realm.file, ...realm.header })),
					recovery: exitRecord(main),
					reads: main ? configActivity(main.records.map(entry => ({ realm: main, record: entry }))).length : null,
				};
				console.info(JSON.stringify(record));
				if (outcome.timedOut) throw new Error(`failed setup: the source CLI smoke ran past ${SMOKE_TIMEOUT_MS} ms`);
				expect(
					{
						exitCode: outcome.exitCode,
						signalCode: outcome.signalCode,
						smoke: outcome.stdout.includes("smoke-test: ok"),
					},
					`stderr:\n${outcome.stderr.slice(-4000)}`,
				).toEqual({ exitCode: 0, signalCode: null, smoke: true });
			} finally {
				fs.rmSync(base, { recursive: true, force: true });
			}
		},
		SMOKE_TIMEOUT_MS + 30_000,
	);

	row(
		CWD_SELECTOR_CHILD,
		async () => {
			// If this regresses, a worker process the CLI starts (here the JS evaluator's) fails at startup when it
			// inherits a removed directory, instead of answering its parent.
			const copy = instrumentedCopy();
			const { base, removed } = removedDirectory();
			try {
				const run = await runVehicleAttempt("process/selector-child-removed-cwd", 1, base);
				const outcome = observation(run, "selector-child-outcome");
				const realms = readRealms(copy, Number(outcome.pid));
				console.info(
					JSON.stringify({
						case: `${SUITE} ${CWD_SELECTOR_CHILD}`,
						removed,
						outcome,
						realms: realms.map(realm => ({ file: realm.file, ...realm.header })),
						recovery: exitRecord(realms.find(realm => realm.header.isMainThread)),
					}),
				);
				expect({ ready: outcome.ready, closed: outcome.closed }, `stderr:\n${String(outcome.stderr)}`).toEqual({
					ready: true,
					closed: true,
				});
			} finally {
				fs.rmSync(base, { recursive: true, force: true });
			}
		},
		VEHICLE_TIMEOUT_MS + 30_000,
	);

	row(
		PRELOAD_ROW,
		async () => {
			// If this regresses, a worker that the dev launcher's CLI starts reads startup configuration in its own realm,
			// from the directory the preload moved to, before its link exists. The row also records whether Bun ran the
			// launcher's preload in each Worker realm, which it must not presume.
			const copy = instrumentedCopy();
			const launchDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-startup-routes-launch-"));
			// Each selector's realm is judged from the first attempt in which the observer armed it (observer.cjs).
			const judged = new Map<string, Realm>();
			const seen = new Set<string>();
			const setup: string[] = [];
			try {
				for (let attempt = 1; attempt <= PRELOAD_ATTEMPTS; attempt++) {
					const proc = Bun.spawn(
						["/bin/sh", path.join(copy.root, "packages/coding-agent/scripts/omp"), "--smoke-test"],
						{
							cwd: copy.fixtureCwd,
							env: stringEnv({
								PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
								OMP_DEV_LAUNCH_DIR: launchDirectory,
							}),
							stdin: "ignore",
							stdout: "pipe",
							stderr: "pipe",
						},
					);
					const outcome = await settle(proc, SMOKE_TIMEOUT_MS);
					const realms = readRealms(copy, outcome.pid);
					const host = realms.find(realm => realm.header.isMainThread);
					// The launcher's own path of the CLI entry, which Bun hands every re-entering Worker as its Bun.main.
					const workers = realms.filter(
						realm =>
							!realm.header.isMainThread && realm.header.main.endsWith("/packages/coding-agent/src/cli.ts"),
					);
					console.info(
						JSON.stringify({
							case: `${SUITE} ${PRELOAD_ROW}`,
							attempt,
							launchDirectory,
							...outcome,
							stdout: outcome.stdout.slice(-2000),
							stderr: outcome.stderr.slice(-4000),
							preload: {
								host: host ? { preloadBeforeObserver: host.header.preloadBeforeObserver } : null,
								workers: workers.map(realm => ({
									selector: realm.header.argv[0] ?? null,
									preloadBeforeObserver: realm.header.preloadBeforeObserver,
									readerBeforeObserver: realm.header.readerBeforeObserver,
									armed: isArmed(realm),
								})),
							},
						}),
					);
					if (outcome.timedOut)
						setup.push(`attempt ${attempt}: the dev launcher's smoke ran past ${SMOKE_TIMEOUT_MS} ms`);
					if (host?.header.preloadBeforeObserver !== true)
						setup.push(`attempt ${attempt}: the host realm shows no preload before cli.ts`);
					if (workers.length === 0) setup.push(`attempt ${attempt}: no Worker realm re-entered cli.ts`);
					for (const realm of workers) {
						const selector = realm.header.argv[0] ?? realm.file;
						if (realm.header.preloadBeforeObserver || realm.header.readerBeforeObserver) {
							setup.push(`attempt ${attempt}: ${selector} ran the preload or the reader before the observer`);
						}
						seen.add(selector);
						if (!judged.has(selector) && isArmed(realm)) judged.set(selector, realm);
					}
					if (setup.length > 0 || [...seen].every(selector => judged.has(selector))) break;
				}
			} finally {
				fs.rmSync(launchDirectory, { recursive: true, force: true });
			}
			const unarmed = [...seen].filter(selector => !judged.has(selector));
			if (unarmed.length > 0)
				setup.push(`the observer armed no realm of ${unarmed.join(", ")} in ${PRELOAD_ATTEMPTS} attempts`);
			if (setup.length > 0) throw new Error(`failed setup: ${setup.join("; ")}`);
			const violations = [...judged].flatMap(([selector, realm]) =>
				configActivity(realm.records.map(record => ({ realm, record }))).map(({ record }) => {
					const what =
						record.type === "read"
							? `${record.api} ${record.path}`
							: record.type === "parse"
								? record.api
								: record.type;
					return `${selector}: ${what}`;
				}),
			);
			console.info(JSON.stringify({ case: `${SUITE} ${PRELOAD_ROW}`, judged: [...judged.keys()], violations }));
			expect(violations, `If this regresses, ${CONSUMER_FAILURE["module-import"]}.`).toEqual([]);
		},
		PRELOAD_ATTEMPTS * SMOKE_TIMEOUT_MS + 30_000,
	);
});
