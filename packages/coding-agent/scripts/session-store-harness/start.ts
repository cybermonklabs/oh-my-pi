/**
 * One start of Oh My Pi, measured: copy the fixture into a run database with
 * `log_statement = 'all'`, start the build (`--mode rpc`) in the role
 * project's directory against the mock provider, through the counting proxy
 * and with the counters preload, send one prompt whose answer runs one
 * subagent, close stdin, and collect every count once the process and its
 * connections are gone. The result is one JSON object (see {@link StartResult});
 * a count with no source reads "not measured", never 0.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	classifyDir,
	classifyStatement,
	type DirOwner,
	type OwnerContext,
	type Phase,
	type PhaseName,
	type RowAreaPhase,
	RowOwnerTally,
	type RowOwnerSummary,
	type StatementSummary,
	StatementTally,
} from "./classify";
import {
	assertSafeDsn,
	cleanEnv,
	connect,
	databaseDsn,
	dropHarnessDatabase,
	FIXTURE_DIR_PREFIX,
	type FixtureMeta,
	HarnessError,
	PRELOAD,
	readFixtureMeta,
	treePaths,
	treeRevision,
} from "./common";
import { MOCK_MODEL, MOCK_PROVIDER, PARENT_PROMPT, startMockProvider, writeModelsYml } from "./mock-provider";
import type { CounterDump, ListingRecord } from "./preload";
import { type CountingProxy, type ProxyCounts, startCountingProxy } from "./proxy";
import { logSize, readStatements } from "./statement-log";

export const START_CASES = [
	"new-id",
	"resume-stored",
	"session-id-stored",
	"resume-other-project",
	"session-id-current",
	"resume-current",
] as const;
export type StartCase = (typeof START_CASES)[number];
export const DEFAULT_CASES: StartCase[] = [
	"new-id",
	"resume-stored",
	"session-id-stored",
	"resume-other-project",
	"session-id-current",
];

/** What a count with no source reads, in the JSON and in the report. */
export const NOT_MEASURED = "not measured";
export type NotMeasured = typeof NOT_MEASURED;

/** The store's tables whose scan counters a start reads. */
const STORE_TABLES = [
	"omp_session_files",
	"omp_session_files_parts",
	"omp_session_files_blobs",
	"omp_session_files_refs",
	"omp_session_files_ids",
	"omp_session_leases",
];
/** Statements of the harness's own that `pg_stat_statements` holds for the run database, left out of its count. */
const HARNESS_STATEMENTS = /pg_stat_statements|pg_stat_user_tables|pg_stat_user_indexes|pg_stat_activity/;

export interface StartOptions {
	tree: string;
	adminDsn: string;
	fixture: string;
	case: StartCase;
	label?: string;
	serverLog?: string;
	maxRssMb: number;
	timeoutSec: number;
	keep: boolean;
}

interface CasePlan {
	flags: string[];
	env: Record<string, string>;
	id: string;
	expectedPath?: string;
	expectedDir?: string;
}

interface ScanCounts {
	seq_scan: number;
	seq_tup_read: number;
	idx_scan: number;
	idx_tup_fetch: number;
	n_tup_ins: number;
	n_tup_upd: number;
	n_tup_del: number;
}

interface IndexCounts {
	table: string;
	idx_scan: number;
	idx_tup_read: number;
	idx_tup_fetch: number;
}

interface ListingSummary {
	calls: number;
	keysVisited: number;
	keysVisitedByHelpers: number;
	results: number;
}

/** A count, or "not measured" when the hook it reads was not installed in the build. */
export type Measured = number | NotMeasured;

export interface MemorySummary {
	processes: number;
	/** How a subagent's calls count: it runs in the parent's process, so with the parent's. */
	subagent: "counted with the parent (same process)";
	/** The hooks the preload installed in this build, and those a count below needs that it did not find. */
	hooks: string[];
	missingHooks: string[];
	refresh: { unscoped: Measured; scoped: Measured; scopes: Record<string, number> };
	wholeLoads: Measured;
	wholeLoadRows: Measured;
	scopedLoads: Measured;
	scopedLoadRows: Measured;
	scopedLoadArgs: Record<string, number>;
	listings: {
		total: Measured;
		rootWalks: Measured;
		/** Items the index's Map and Set iterators gave while listings were open. */
		keysVisited: Measured;
		/** The same, as the per-key helpers counted them: a cross-check where both apply. */
		keysVisitedByHelpers: Measured;
		maxKeysOneListing: Measured;
		byMethod: Record<"listFilesSync" | "listDirsSync" | "listAllSync", Measured>;
		/** `<method> <where the directory is> <pattern>` → calls, keys visited, paths returned. */
		byPattern: Record<string, ListingSummary>;
		each: Array<
			[method: string, dir: DirOwner, pattern: string, keysVisited: number, byHelpers: number, results: number]
		>;
	};
	existsSync: { total: Measured; byDir: Partial<Record<DirOwner, number>> };
	statSync: { total: Measured; byDir: Partial<Record<DirOwner, number>> };
	backendReads: Record<string, Partial<Record<DirOwner, number>>> | NotMeasured;
	/** Calls of each method of the hooked classes, by `<class>.<method>`; a class not found has none. */
	methodCalls: Record<string, number>;
	/** `refresh` and `load*` calls by where in the tree they came from. */
	callers: Record<string, number>;
	maxRssKb: number;
}

export interface StartResult {
	build: { label: string; tree: string; revision: string };
	fixture: { database: string; files: number; directories: number; schema: FixtureMeta["schema"] };
	case: StartCase;
	flags: string[];
	env: Record<string, string>;
	requested: { id: string; expectedPath?: string; expectedDir?: string };
	opened: { sessionId?: string; sessionFile?: string };
	rightSession: boolean;
	notFound: boolean;
	exitCode: number | null;
	killed?: string;
	error?: string;
	stderrTail: string;
	timing: { readyMs?: number; promptMs?: number; exitMs?: number; totalMs: number };
	peakRssMb: number;
	mock: { requests: number; taskCalls: number; subagentRequests: number };
	roundTrips: {
		total: number;
		connections: number;
		clientMessages: Record<string, number>;
		clientMessageTotal: number;
		rows: number;
		/** Simple queries and executes: the statements as the proxy and the server log count them. */
		statements: number;
		simpleQueries: number;
		executes: number;
		/** CommandComplete messages: each statement of a simple query apart, as `pg_stat_statements` counts calls. */
		completedStatements: number;
		perConnection: Array<{
			id: number;
			backendPid?: number;
			readyForQuery: number;
			clientMessages: number;
			rows: number;
			statements: number;
			completedStatements: number;
		}>;
	};
	/** Calls `pg_stat_statements` recorded for the run database during the start, the harness's own left out. */
	pgStatStatements: { calls: number; entries: number } | NotMeasured;
	proxyStatements: StatementSummary;
	statementLog: (StatementSummary & { logBytes: number; logLines: number }) | NotMeasured;
	/** Rows of `omp_session_files` the start read, by whose they are, from the `path` of each row (proxy). */
	sessionRows: RowOwnerSummary;
	/** The plan of each distinct read of `omp_session_files_ids` the start made, from `EXPLAIN` after it. */
	idsExplain: Array<{ sql: string; plan: string[] }> | "no read of omp_session_files_ids";
	scans: Record<string, ScanCounts>;
	/** `pg_stat_user_indexes` of the store's tables, by index: what the start added. */
	indexes: Record<string, IndexCounts>;
	memory: MemorySummary | NotMeasured;
	/** When the turn began: the first chat-completions request the mock provider received, in ms from the spawn. */
	turn: { started: boolean; atMs?: number; logOffset?: number };
	/** Each count split up to the turn and during it; statements by phase are in `proxyStatements.phases` and `statementLog.phases`. */
	phases: Record<PhaseName, PhaseCounts>;
	/**
	 * How the planned sequential scans of `phases` were found: the distinct
	 * statements planned, those planned by their generic plan, those `EXPLAIN`
	 * failed on (a few of them in `failedSamples`), and the runs no plan covers.
	 */
	seqScanPlans: {
		statements: number;
		explainFailed: number;
		executionsNotExplained: number;
		generic: number;
		failedSamples: Array<{ sql: string; error: string }>;
		/** The first statements whose plan scans a store table: the plan's scan lines and the runs in each phase. */
		scanning: Array<{ sql: string; executions: [number, number]; plan: string[] }>;
	};
}

/** The counts of one phase of a start. */
export interface PhaseCounts {
	/** The proxy's counts as they stood at the turn's mark, and what came after it. */
	roundTrips:
		| {
				total: number;
				newConnections: number;
				clientMessageTotal: number;
				rows: number;
				statements: number;
				completedStatements: number;
		  }
		| NotMeasured;
	/** Rows of `omp_session_files` by area (proxy). */
	rows: RowAreaPhase;
	/**
	 * Sequential scans of each store table the statements of the phase planned:
	 * the `EXPLAIN` of each distinct statement after the start times its
	 * executions in the phase, a parallel scan counted once per planned process
	 * (leader and workers) as the server counts it. `scans` holds the server's
	 * own total, which their sum should equal.
	 */
	plannedSeqScans: Record<string, number>;
	memory: MemorySummary | NotMeasured;
}

function planCase(meta: FixtureMeta, name: StartCase): CasePlan {
	const exclusive = { OMP_SESSION_EXCLUSIVE: "1" };
	switch (name) {
		case "new-id": {
			const id = meta.newId ?? Bun.randomUUIDv7();
			return { flags: ["--session-id", id], env: {}, id, expectedDir: meta.roleDir };
		}
		case "resume-stored":
			return {
				flags: ["--resume", meta.roleStored.id],
				env: exclusive,
				id: meta.roleStored.id,
				expectedPath: meta.roleStored.path,
			};
		case "session-id-stored":
			return {
				flags: ["--session-id", meta.roleStored.id],
				env: {},
				id: meta.roleStored.id,
				expectedPath: meta.roleStored.path,
			};
		case "resume-other-project":
			return {
				flags: ["--resume", meta.otherStored.id],
				env: exclusive,
				id: meta.otherStored.id,
				expectedPath: meta.otherStored.path,
			};
		case "session-id-current":
			return {
				flags: ["--session-id", meta.roleCurrent.id],
				env: {},
				id: meta.roleCurrent.id,
				expectedPath: meta.roleCurrent.path,
			};
		case "resume-current":
			return {
				flags: ["--resume", meta.roleCurrent.id],
				env: exclusive,
				id: meta.roleCurrent.id,
				expectedPath: meta.roleCurrent.path,
			};
	}
}

async function readScans(
	dsn: string,
): Promise<{ tables: Record<string, ScanCounts>; indexes: Record<string, IndexCounts> }> {
	const client = connect(dsn);
	try {
		const rows = (await client.unsafe(
			"SELECT relname, seq_scan, seq_tup_read, coalesce(idx_scan, 0) AS idx_scan, coalesce(idx_tup_fetch, 0) AS idx_tup_fetch, " +
				"n_tup_ins, n_tup_upd, n_tup_del FROM pg_stat_user_tables WHERE schemaname = 'public' AND relname = ANY($1::text[])",
			[STORE_TABLES],
		)) as Array<Record<string, string | number>>;
		const tables: Record<string, ScanCounts> = {};
		for (const row of rows) {
			tables[String(row.relname)] = {
				seq_scan: Number(row.seq_scan),
				seq_tup_read: Number(row.seq_tup_read),
				idx_scan: Number(row.idx_scan),
				idx_tup_fetch: Number(row.idx_tup_fetch),
				n_tup_ins: Number(row.n_tup_ins),
				n_tup_upd: Number(row.n_tup_upd),
				n_tup_del: Number(row.n_tup_del),
			};
		}
		const indexRows = (await client.unsafe(
			"SELECT indexrelname, relname, idx_scan, idx_tup_read, idx_tup_fetch FROM pg_stat_user_indexes " +
				"WHERE schemaname = 'public' AND relname = ANY($1::text[])",
			[STORE_TABLES],
		)) as Array<Record<string, string | number>>;
		const indexes: Record<string, IndexCounts> = {};
		for (const row of indexRows) {
			indexes[String(row.indexrelname)] = {
				table: String(row.relname),
				idx_scan: Number(row.idx_scan),
				idx_tup_read: Number(row.idx_tup_read),
				idx_tup_fetch: Number(row.idx_tup_fetch),
			};
		}
		return { tables, indexes };
	} finally {
		await client.close();
	}
}

function scanDelta(before: Record<string, ScanCounts>, after: Record<string, ScanCounts>): Record<string, ScanCounts> {
	const out: Record<string, ScanCounts> = {};
	for (const [table, counts] of Object.entries(after)) {
		const was = before[table];
		out[table] = Object.fromEntries(
			Object.entries(counts).map(([key, value]) => [key, value - (was?.[key as keyof ScanCounts] ?? 0)]),
		) as unknown as ScanCounts;
	}
	return out;
}

function indexDelta(
	before: Record<string, IndexCounts>,
	after: Record<string, IndexCounts>,
): Record<string, IndexCounts> {
	const out: Record<string, IndexCounts> = {};
	for (const [index, counts] of Object.entries(after)) {
		const was = before[index];
		out[index] = {
			table: counts.table,
			idx_scan: counts.idx_scan - (was?.idx_scan ?? 0),
			idx_tup_read: counts.idx_tup_read - (was?.idx_tup_read ?? 0),
			idx_tup_fetch: counts.idx_tup_fetch - (was?.idx_tup_fetch ?? 0),
		};
	}
	return out;
}

/**
 * Make `pg_stat_statements` readable in the run database and empty its
 * entries for it, and those of databases that no longer exist (earlier
 * runs'), which would otherwise fill its table until it evicts entries of
 * this run. Answers how many evictions the server had made so far, or
 * undefined when the extension cannot be used.
 */
async function resetStatementStats(dsn: string): Promise<number | undefined> {
	const client = connect(dsn);
	try {
		await client.unsafe("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
		await client.unsafe(
			"SELECT pg_stat_statements_reset(0, d.dbid, 0) FROM (SELECT DISTINCT dbid FROM pg_stat_statements " +
				"WHERE dbid NOT IN (SELECT oid FROM pg_database)) d",
		);
		await client.unsafe(
			"SELECT pg_stat_statements_reset(0, (SELECT oid FROM pg_database WHERE datname = current_database()), 0)",
		);
		const [{ dealloc }] = (await client.unsafe("SELECT dealloc FROM pg_stat_statements_info")) as Array<{
			dealloc: string | number;
		}>;
		return Number(dealloc);
	} catch {
		return undefined;
	} finally {
		await client.close();
	}
}

/** The run database's calls, the harness's own left out; "not measured" when the server evicted entries meanwhile. */
async function readStatementStats(dsn: string, deallocBefore: number): Promise<StartResult["pgStatStatements"]> {
	const client = connect(dsn);
	try {
		const [{ dealloc }] = (await client.unsafe("SELECT dealloc FROM pg_stat_statements_info")) as Array<{
			dealloc: string | number;
		}>;
		if (Number(dealloc) !== deallocBefore) return NOT_MEASURED;
		const rows = (await client.unsafe(
			"SELECT query, calls FROM pg_stat_statements WHERE toplevel AND dbid = (SELECT oid FROM pg_database WHERE datname = current_database())",
		)) as Array<{ query: string; calls: string | number }>;
		const ours = rows.filter(row => !HARNESS_STATEMENTS.test(row.query));
		return { calls: ours.reduce((sum, row) => sum + Number(row.calls), 0), entries: ours.length };
	} finally {
		await client.close();
	}
}

/** `EXPLAIN` of each sampled read, with the values it was run with. */
export async function explainReads(
	dsn: string,
	samples: Array<{ sql: string; params: (string | null)[] }>,
): Promise<Array<{ sql: string; plan: string[] }>> {
	const client = connect(dsn);
	try {
		const out: Array<{ sql: string; plan: string[] }> = [];
		for (const sample of samples) {
			try {
				const rows = (await client.unsafe(`EXPLAIN ${sample.sql}`, sample.params)) as Array<Record<string, string>>;
				out.push({ sql: sample.sql, plan: rows.map(row => row["QUERY PLAN"] ?? Object.values(row)[0]) });
			} catch (err) {
				out.push({ sql: sample.sql, plan: [`EXPLAIN failed: ${(err as Error).message}`] });
			}
		}
		return out;
	} finally {
		await client.close();
	}
}

/** Wait until no backend of `database` is left, so its statistics are flushed; then a little longer. */
async function awaitBackendsGone(adminDsn: string, database: string): Promise<void> {
	const client = connect(adminDsn);
	try {
		const until = Date.now() + 20_000;
		while (Date.now() < until) {
			const [{ n }] = (await client.unsafe(
				"SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
				[database],
			)) as Array<{ n: number }>;
			if (n === 0) break;
			await Bun.sleep(200);
		}
	} finally {
		await client.close();
	}
	await Bun.sleep(500);
}

function readRss(pid: number): number {
	try {
		const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
		const match = /^VmRSS:\s+(\d+) kB/m.exec(status);
		return match ? Number(match[1]) : 0;
	} catch {
		return 0;
	}
}

/** Newline-delimited JSON frames of an RPC child, with waits that end at a deadline or when the child exits. */
class RpcChannel {
	readonly frames: Array<Record<string, unknown>> = [];
	readonly #waiters: Array<{
		match: (frame: Record<string, unknown>) => boolean;
		resolve: (frame: Record<string, unknown>) => void;
		reject: (err: Error) => void;
	}> = [];
	#ended: Error | undefined;

	constructor(
		readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">,
		readonly deadline: number,
	) {
		void this.#read();
	}

	async #read(): Promise<void> {
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			for await (const chunk of this.proc.stdout) {
				buffer += decoder.decode(chunk, { stream: true });
				for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
					const line = buffer.slice(0, newline).trim();
					buffer = buffer.slice(newline + 1);
					if (!line) continue;
					let frame: Record<string, unknown>;
					try {
						frame = JSON.parse(line) as Record<string, unknown>;
					} catch {
						continue;
					}
					this.#take(frame);
				}
			}
		} finally {
			this.#end(new Error("the process closed its output"));
		}
	}

	#take(frame: Record<string, unknown>): void {
		this.frames.push(frame);
		// A dialog would wait for an answer that never comes: cancel it, as a host without a UI would.
		if (
			frame.type === "extension_ui_request" &&
			["select", "confirm", "input", "editor", "ask"].includes(String(frame.method))
		) {
			this.send({ type: "extension_ui_response", id: frame.id, cancelled: true });
		}
		for (let i = this.#waiters.length - 1; i >= 0; i--) {
			const waiter = this.#waiters[i];
			if (!waiter.match(frame)) continue;
			this.#waiters.splice(i, 1);
			waiter.resolve(frame);
		}
	}

	#end(error: Error): void {
		this.#ended ??= error;
		for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
	}

	send(frame: Record<string, unknown>): void {
		try {
			this.proc.stdin.write(`${JSON.stringify(frame)}\n`);
			this.proc.stdin.flush();
		} catch {
			// The process is gone: the next wait reports it.
		}
	}

	wait(match: (frame: Record<string, unknown>) => boolean, what: string): Promise<Record<string, unknown>> {
		const found = this.frames.find(match);
		if (found) return Promise.resolve(found);
		if (this.#ended) return Promise.reject(new Error(`${what}: ${this.#ended.message}`));
		const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
		const timer = setTimeout(() => reject(new Error(`${what}: timed out`)), Math.max(0, this.deadline - Date.now()));
		this.#waiters.push({
			match,
			resolve: frame => {
				clearTimeout(timer);
				resolve(frame);
			},
			reject: err => {
				clearTimeout(timer);
				reject(new Error(`${what}: ${err.message}`));
			},
		});
		return promise;
	}

	async request(frame: Record<string, unknown>, what: string): Promise<Record<string, unknown>> {
		this.send(frame);
		return await this.wait(candidate => candidate.type === "response" && candidate.id === frame.id, what);
	}
}

function bumpOwner(map: Partial<Record<DirOwner, number>>, owner: DirOwner, by: number): void {
	map[owner] = (map[owner] ?? 0) + by;
}

export function summarizeCounters(
	dumps: CounterDump[],
	mainPid: number,
	context: OwnerContext,
): MemorySummary | NotMeasured {
	const main = dumps.find(dump => dump.pid === mainPid) ?? dumps[0];
	if (!main) return NOT_MEASURED;
	const hooks = main.hooks ?? {};
	const missing = new Set<string>();
	// `value` when every hook it reads was installed, else "not measured".
	const need = (value: number, ...names: string[]): Measured => {
		const absent = names.filter(name => !hooks[name]);
		for (const name of absent) missing.add(name);
		return absent.length === 0 ? value : NOT_MEASURED;
	};
	const LISTING_HOOKS = [
		"IndexedSessionStorage.listFilesSync",
		"IndexedSessionStorage.listDirsSync",
		"IndexedSessionStorage.listAllSync",
	];
	const byPattern: Record<string, ListingSummary> = {};
	const methodCounts = { listFilesSync: 0, listDirsSync: 0, listAllSync: 0 };
	const each: MemorySummary["listings"]["each"] = [];
	let rootWalks = 0;
	let keysVisited = 0;
	let keysVisitedByHelpers = 0;
	let maxKeys = 0;
	for (const listing of main.listings as ListingRecord[]) {
		const owner = listing.dir === undefined ? "sessionsRoot" : classifyDir(listing.dir, context);
		const segments = listing.pattern?.split("/").length ?? 1;
		const rootWalk =
			listing.method === "listAllSync" ||
			(owner === "sessionsRoot" && (listing.method === "listDirsSync" || segments >= 2));
		if (rootWalk) rootWalks++;
		keysVisited += listing.keysVisited;
		keysVisitedByHelpers += listing.keysVisitedByHelpers;
		maxKeys = Math.max(maxKeys, listing.keysVisited);
		methodCounts[listing.method]++;
		const key = `${listing.method} ${owner} ${listing.pattern ?? ""}`.trim();
		const group = (byPattern[key] ??= { calls: 0, keysVisited: 0, keysVisitedByHelpers: 0, results: 0 });
		group.calls++;
		group.keysVisited += listing.keysVisited;
		group.keysVisitedByHelpers += listing.keysVisitedByHelpers;
		group.results += listing.results;
		each.push([
			listing.method,
			owner,
			listing.pattern ?? "",
			listing.keysVisited,
			listing.keysVisitedByHelpers,
			listing.results,
		]);
	}
	const byDir = (counts: Record<string, number>, hook: string) => {
		const out: Partial<Record<DirOwner, number>> = {};
		let total = 0;
		for (const [dir, count] of Object.entries(counts)) {
			bumpOwner(out, classifyDir(dir, context), count);
			total += count;
		}
		return { total: need(total, hook), byDir: out };
	};
	const backendReads: Record<string, Partial<Record<DirOwner, number>>> = {};
	for (const [method, dirs] of Object.entries(main.readsByMethodAndDir)) {
		backendReads[method] = byDir(dirs, "SqlSessionStorageBackend").byDir;
	}
	const summary: MemorySummary = {
		processes: dumps.length,
		subagent: "counted with the parent (same process)",
		hooks: Object.keys(hooks).sort(),
		missingHooks: [],
		refresh: {
			unscoped: need(main.refresh.unscoped, "IndexedSessionStorage.refresh"),
			scoped: need(main.refresh.scoped, "IndexedSessionStorage.refresh"),
			scopes: main.refresh.scopes,
		},
		wholeLoads: need(main.wholeLoads, "SqlSessionStorageBackend.loadIndex"),
		wholeLoadRows: need(main.wholeLoadRows, "SqlSessionStorageBackend.loadIndex"),
		scopedLoads: need(main.scopedLoads, "SqlSessionStorageBackend"),
		scopedLoadRows: need(main.scopedLoadRows, "SqlSessionStorageBackend"),
		scopedLoadArgs: main.scopedLoadArgs,
		listings: {
			total: need(main.listings.length + main.listingsDropped, ...LISTING_HOOKS),
			rootWalks: need(rootWalks, ...LISTING_HOOKS),
			keysVisited: need(keysVisited, ...LISTING_HOOKS),
			keysVisitedByHelpers: need(keysVisitedByHelpers, ...LISTING_HOOKS, "childKeyName", "childDirNames"),
			maxKeysOneListing: need(maxKeys, ...LISTING_HOOKS),
			byMethod: {
				listFilesSync: need(methodCounts.listFilesSync, "IndexedSessionStorage.listFilesSync"),
				listDirsSync: need(methodCounts.listDirsSync, "IndexedSessionStorage.listDirsSync"),
				listAllSync: need(methodCounts.listAllSync, "IndexedSessionStorage.listAllSync"),
			},
			byPattern,
			each,
		},
		existsSync: byDir(main.existsByDir, "IndexedSessionStorage.existsSync"),
		statSync: byDir(main.statByDir, "IndexedSessionStorage.statSync"),
		backendReads: hooks.SqlSessionStorageBackend ? backendReads : NOT_MEASURED,
		methodCalls: main.methodCalls,
		callers: main.callers,
		maxRssKb: main.maxRssKb,
	};
	if (!hooks.SqlSessionStorageBackend) missing.add("SqlSessionStorageBackend");
	summary.missingHooks = [...missing].sort();
	return summary;
}

function roundTrips(counts: ProxyCounts): StartResult["roundTrips"] {
	return {
		total: counts.total.readyForQuery,
		connections: counts.total.connections,
		clientMessages: counts.total.clientMessages,
		clientMessageTotal: counts.total.clientMessageTotal,
		rows: counts.total.rows,
		statements: counts.total.statements,
		simpleQueries: counts.total.simpleQueries,
		executes: counts.total.executes,
		completedStatements: counts.total.completedStatements,
		perConnection: counts.connections.map(connection => ({
			id: connection.id,
			backendPid: connection.backendPid,
			readyForQuery: connection.readyForQuery,
			clientMessages: connection.clientMessageTotal,
			rows: connection.rows,
			statements: connection.statementsSeen,
			completedStatements: connection.completedStatements,
		})),
	};
}

/** The proxy's totals up to the turn, from its counts at the mark, and during it, the rest. */
function roundTripPhases(
	final: ProxyCounts,
	atTurn: ProxyCounts | undefined,
	turnStarted: boolean,
): Record<PhaseName, PhaseCounts["roundTrips"]> {
	const pick = (counts: ProxyCounts) => ({
		total: counts.total.readyForQuery,
		newConnections: counts.total.connections,
		clientMessageTotal: counts.total.clientMessageTotal,
		rows: counts.total.rows,
		statements: counts.total.statements,
		completedStatements: counts.total.completedStatements,
	});
	if (!atTurn) return { upToTurn: turnStarted ? NOT_MEASURED : pick(final), duringTurn: NOT_MEASURED };
	const before = pick(atTurn);
	const after = pick(final);
	return {
		upToTurn: before,
		duringTurn: {
			total: after.total - before.total,
			newConnections: after.newConnections - before.newConnections,
			clientMessageTotal: after.clientMessageTotal - before.clientMessageTotal,
			rows: after.rows - before.rows,
			statements: after.statements - before.statements,
			completedStatements: after.completedStatements - before.completedStatements,
		},
	};
}

function subtractCounts(
	after: Record<string, number>,
	before: Record<string, number> | undefined,
): Record<string, number> {
	const out: Record<string, number> = {};
	for (const [key, value] of Object.entries(after)) {
		const difference = value - (before?.[key] ?? 0);
		if (difference !== 0) out[key] = difference;
	}
	return out;
}

/** What the counters of `after` added to those of `before`: the turn's part of a process's counters. */
export function diffDumps(after: CounterDump, before: CounterDump): CounterDump {
	return {
		...after,
		methodCalls: subtractCounts(after.methodCalls, before.methodCalls),
		refresh: {
			unscoped: after.refresh.unscoped - before.refresh.unscoped,
			scoped: after.refresh.scoped - before.refresh.scoped,
			scopes: subtractCounts(after.refresh.scopes, before.refresh.scopes),
		},
		wholeLoads: after.wholeLoads - before.wholeLoads,
		wholeLoadRows: after.wholeLoadRows - before.wholeLoadRows,
		scopedLoads: after.scopedLoads - before.scopedLoads,
		scopedLoadRows: after.scopedLoadRows - before.scopedLoadRows,
		scopedLoadArgs: subtractCounts(after.scopedLoadArgs, before.scopedLoadArgs),
		listings: after.listings.slice(before.listings.length),
		listingsDropped: after.listingsDropped - before.listingsDropped,
		keyVisits: after.keyVisits - before.keyVisits,
		keyVisitsByHelpers: after.keyVisitsByHelpers - before.keyVisitsByHelpers,
		keyVisitsByHelpersOutsideListings:
			after.keyVisitsByHelpersOutsideListings - before.keyVisitsByHelpersOutsideListings,
		existsByDir: subtractCounts(after.existsByDir, before.existsByDir),
		statByDir: subtractCounts(after.statByDir, before.statByDir),
		readsByMethodAndDir: Object.fromEntries(
			Object.entries(after.readsByMethodAndDir).map(([method, dirs]) => [
				method,
				subtractCounts(dirs, before.readsByMethodAndDir[method]),
			]),
		),
		callers: subtractCounts(after.callers, before.callers),
		beforeTurn: undefined,
	};
}

/** The in-memory counts up to the turn (the preload's copy at SIGUSR2) and during it (the rest). */
function memoryPhases(
	dumps: CounterDump[],
	mainPid: number,
	context: OwnerContext,
	turnStarted: boolean,
): Record<PhaseName, MemorySummary | NotMeasured> {
	const main = dumps.find(dump => dump.pid === mainPid) ?? dumps[0];
	if (!main) return { upToTurn: NOT_MEASURED, duringTurn: NOT_MEASURED };
	if (!main.beforeTurn) {
		return {
			upToTurn: turnStarted ? NOT_MEASURED : summarizeCounters([main], main.pid, context),
			duringTurn: NOT_MEASURED,
		};
	}
	return {
		upToTurn: summarizeCounters([main.beforeTurn], main.pid, context),
		duringTurn: summarizeCounters([diffDumps(main, main.beforeTurn)], main.pid, context),
	};
}

/** A statement the planned scan count can `EXPLAIN`: one DML or query statement naming a store table. */
const STORE_TABLE_NAME = /\bomp_session_(?:files(?:_parts|_blobs|_refs|_ids)?|leases)\b/;
const EXPLAINABLE = /^\s*(?:SELECT|WITH|INSERT|UPDATE|DELETE)\b/i;
/** Most distinct statement texts planned; the executions of any later one are counted as not explained. */
const MAX_PLANNED_STATEMENTS = 2000;

interface PlannedStatement {
	params: (string | null)[];
	/** The parameter type OIDs of the client's Parse message (0: left to the server). */
	paramTypes: number[];
	executions: [number, number];
}

function literal(value: string | null | undefined): string {
	return value === null || value === undefined ? "NULL" : `'${value.replaceAll("'", "''")}'`;
}

interface ScanPlan {
	/** Sequential scans by table, counted as `pg_stat_user_tables` counts them. */
	scans: Record<string, number>;
	/** The plan's scan lines and its `Workers Planned` line. */
	lines: string[];
}

/**
 * The sequential scans of an `EXPLAIN` output by table. `pg_stat_user_tables`
 * counts a parallel scan once in each process that runs it, so a `Parallel Seq
 * Scan` counts 1 (the leader) plus the workers its `Gather` planned.
 */
function seqScansOf(rows: Array<Record<string, string>>): ScanPlan {
	const scans: Record<string, number> = {};
	const lines: string[] = [];
	let workers = 0;
	for (const row of rows) {
		const line = row["QUERY PLAN"] ?? String(Object.values(row)[0]);
		const planned = /Workers Planned: (\d+)/.exec(line);
		if (planned) {
			workers = Number(planned[1]);
			lines.push(line.trim());
			continue;
		}
		const match = /(Parallel )?Seq Scan on (?:"?public"?\.)?"?(\w+)"?/.exec(line);
		if (!match) continue;
		scans[match[2]] = (scans[match[2]] ?? 0) + (match[1] ? 1 + workers : 1);
		lines.push(line.trim());
	}
	return { scans, lines };
}

/**
 * The planned sequential scans of the store's tables in each phase (see
 * {@link PhaseCounts.plannedSeqScans}). Each statement is prepared with the
 * parameter types its client's Parse gave (`unknown` where it left one to the
 * server, so the server infers it as it did then) and planned by `EXPLAIN
 * EXECUTE` with the values of its first run (a custom plan, as the server makes
 * for a statement's first runs), or, when a value was sent in binary or the
 * custom plan fails, by its generic plan (`plan_cache_mode =
 * force_generic_plan`, every value NULL).
 */
async function planSeqScans(
	dsn: string,
	plans: ReadonlyMap<string, PlannedStatement>,
	executionsNotExplained: number,
): Promise<{ perPhase: [Record<string, number>, Record<string, number>]; meta: StartResult["seqScanPlans"] }> {
	const perPhase: [Record<string, number>, Record<string, number>] = [{}, {}];
	const meta: StartResult["seqScanPlans"] = {
		statements: plans.size,
		explainFailed: 0,
		executionsNotExplained,
		generic: 0,
		failedSamples: [],
		scanning: [],
	};
	const typeNames = new Map<number, string>([[0, "unknown"]]);
	// One connection (`max: 1`), so a statement's PREPARE, EXPLAIN EXECUTE and DEALLOCATE share it.
	const client = connect(dsn);
	const typeName = async (oid: number): Promise<string> => {
		let name = typeNames.get(oid);
		if (name === undefined) {
			const [row] = (await client.unsafe("SELECT format_type($1::oid, NULL) AS name", [oid])) as Array<{
				name: string;
			}>;
			name = row.name;
			typeNames.set(oid, name);
		}
		return name;
	};
	try {
		let index = 0;
		for (const [sql, entry] of plans) {
			let plan: ScanPlan;
			const name = `harness_plan_${index++}`;
			try {
				if (/;\s*\S/.test(sql)) throw new Error("more than one statement");
				const count = Math.max(
					entry.paramTypes.length,
					entry.params.length,
					...[...sql.matchAll(/\$(\d+)/g)].map(match => Number(match[1])),
				);
				if (count === 0) {
					plan = seqScansOf(await client.unsafe(`EXPLAIN ${sql}`));
				} else {
					const types: string[] = [];
					for (let i = 0; i < count; i++) types.push(await typeName(entry.paramTypes[i] ?? 0));
					await client.unsafe(`PREPARE ${name} (${types.join(", ")}) AS ${sql}`);
					try {
						const binary = entry.params.some(value => value?.startsWith("<binary "));
						let custom: ScanPlan | undefined;
						if (!binary) {
							const values = Array.from({ length: count }, (_, i) => literal(entry.params[i]));
							custom = await client
								.unsafe(`EXPLAIN EXECUTE ${name} (${values.join(", ")})`)
								.then(seqScansOf, () => undefined);
						}
						if (custom) plan = custom;
						else {
							await client.unsafe("SET plan_cache_mode = force_generic_plan");
							try {
								plan = seqScansOf(
									await client.unsafe(`EXPLAIN EXECUTE ${name} (${Array(count).fill("NULL").join(", ")})`),
								);
							} finally {
								await client.unsafe("RESET plan_cache_mode");
							}
							meta.generic++;
						}
					} finally {
						await client.unsafe(`DEALLOCATE ${name}`);
					}
				}
			} catch (err) {
				meta.explainFailed++;
				meta.executionsNotExplained += entry.executions[0] + entry.executions[1];
				if (meta.failedSamples.length < 5) {
					meta.failedSamples.push({ sql: sql.slice(0, 300), error: (err as Error).message });
				}
				continue;
			}
			if (Object.keys(plan.scans).some(table => STORE_TABLE_NAME.test(table)) && meta.scanning.length < 10) {
				meta.scanning.push({ sql: sql.slice(0, 300), executions: entry.executions, plan: plan.lines });
			}
			for (const phase of [0, 1] as const) {
				for (const [table, count] of Object.entries(plan.scans)) {
					perPhase[phase][table] = (perPhase[phase][table] ?? 0) + count * entry.executions[phase];
				}
			}
		}
	} finally {
		await client.close();
	}
	return { perPhase, meta };
}

/** The counts of each phase, from each source's split. */
function phaseCounts(parts: {
	roundTrips: Record<PhaseName, PhaseCounts["roundTrips"]>;
	rows: Record<PhaseName, RowAreaPhase>;
	plannedSeqScans: [Record<string, number>, Record<string, number>];
	memory: Record<PhaseName, MemorySummary | NotMeasured>;
}): Record<PhaseName, PhaseCounts> {
	const one = (name: PhaseName, index: Phase): PhaseCounts => ({
		roundTrips: parts.roundTrips[name],
		rows: parts.rows[name],
		plannedSeqScans: parts.plannedSeqScans[index],
		memory: parts.memory[name],
	});
	return { upToTurn: one("upToTurn", 0), duringTurn: one("duringTurn", 1) };
}

/** Take the fixture's lock file for the length of a start: two starts must not share its HOME. */
function lockFixture(meta: FixtureMeta): () => void {
	const lock = path.join(meta.dir, "run.lock");
	try {
		fs.writeFileSync(lock, `${process.pid}\n`, { flag: "wx" });
	} catch {
		throw new HarnessError(
			`fixture ${meta.database} is in use (${lock} exists); remove that file if no start is running`,
		);
	}
	return () => fs.rmSync(lock, { force: true });
}

/** Empty the fixture's HOME, which only the harness writes, and point its models.yml at the mock provider. */
function resetHome(meta: FixtureMeta, port: number): void {
	if (!path.basename(meta.dir).startsWith(FIXTURE_DIR_PREFIX) || meta.home !== path.join(meta.dir, "home")) {
		throw new HarnessError(`fixture ${meta.database} names a HOME the harness did not make: ${meta.home}`);
	}
	fs.rmSync(meta.home, { recursive: true, force: true });
	fs.mkdirSync(meta.home, { recursive: true });
	writeModelsYml(path.join(meta.home, ".omp", "agent"), port);
}

export async function runStart(options: StartOptions): Promise<StartResult> {
	const started = performance.now();
	const tree = treePaths(options.tree);
	const admin = assertSafeDsn(options.adminDsn, "--admin-dsn");
	const meta = await readFixtureMeta(admin, options.fixture);
	const plan = planCase(meta, options.case);
	const unlock = lockFixture(meta);
	const runDb = `omp_harness_run_${crypto.getRandomValues(new Uint32Array(1))[0].toString(16).padStart(8, "0")}`;
	const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-store-run-"));
	const turn: StartResult["turn"] = { started: false };
	let countsAtTurn: ProxyCounts | undefined;
	let markTurn: (() => void) | undefined;
	const mock = startMockProvider({
		onChatRequest: index => {
			if (index === 0) markTurn?.();
		},
	});
	const adminClient = connect(admin.href);
	let proxy: CountingProxy | undefined;
	let proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
	try {
		await adminClient.unsafe(`CREATE DATABASE ${runDb} TEMPLATE ${meta.database} STRATEGY FILE_COPY`);
		await adminClient.unsafe(`ALTER DATABASE ${runDb} SET log_statement = 'all'`);
		const runDsn = databaseDsn(admin, runDb);
		resetHome(meta, mock.port);
		const sessionsRoot = meta.sessionsRoot;
		const tally = new StatementTally(sessionsRoot);
		const rowOwners = new RowOwnerTally(meta.roleDir);
		// The first few distinct reads of the id table, with their values, for EXPLAIN after the start.
		const idSamples: Array<{ sql: string; params: (string | null)[] }> = [];
		// Each distinct statement on a store table, with its executions by phase, for the planned scans.
		const plans = new Map<string, PlannedStatement>();
		let executionsNotPlanned = 0;
		proxy = await startCountingProxy({
			upstreamHost: admin.hostname === "localhost" ? "127.0.0.1" : admin.hostname,
			upstreamPort: Number(admin.port || 5432),
			onStatement: statement => {
				tally.add(statement.sql, statement.params, statement.rows, statement.phase);
				if (EXPLAINABLE.test(statement.sql) && STORE_TABLE_NAME.test(statement.sql)) {
					let entry = plans.get(statement.sql);
					if (!entry && plans.size < MAX_PLANNED_STATEMENTS) {
						entry = { params: statement.params, paramTypes: statement.paramTypes, executions: [0, 0] };
						plans.set(statement.sql, entry);
					}
					if (entry) entry.executions[statement.phase]++;
					else executionsNotPlanned++;
				}
				const kind = classifyStatement(statement.sql);
				if (
					(kind === "idsKeyed" || kind === "idsOtherRead") &&
					idSamples.length < 3 &&
					!idSamples.some(sample => sample.sql === statement.sql)
				) {
					idSamples.push({ sql: statement.sql, params: statement.params });
				}
			},
			keepStatements: 0,
			rowDecoder: (sql, params, phase) => rowOwners.decoder(sql, params, phase),
		});
		const proxied = new URL(runDsn);
		proxied.hostname = "127.0.0.1";
		proxied.port = String(proxy.port);
		const dsnFile = path.join(runDir, "dsn");
		fs.writeFileSync(dsnFile, assertSafeDsn(proxied.href, "the proxy DSN").href, { mode: 0o600 });
		const outDir = path.join(runDir, "counters");
		const tmp = path.join(runDir, "tmp");
		fs.mkdirSync(tmp);
		const scansBefore = await readScans(runDsn);
		const deallocBefore = await resetStatementStats(runDsn);
		const logFrom = options.serverLog ? logSize(options.serverLog) : 0;
		const env = cleanEnv(meta.home, tmp, {
			OMP_SESSION_STORAGE: "sql",
			OMP_SESSION_SQL_DSN_FILE: dsnFile,
			OMP_STORE_HARNESS_OUT: outDir,
			...plan.env,
		});
		const deadline = Date.now() + options.timeoutSec * 1000;
		const spawnedAt = performance.now();
		proc = Bun.spawn(
			[
				process.execPath,
				"--preload",
				PRELOAD,
				tree.cli,
				"--mode",
				"rpc",
				"--model",
				`${MOCK_PROVIDER}/${MOCK_MODEL}`,
				"--no-extensions",
				"--no-skills",
				"--no-rules",
				"--no-lsp",
				...plan.flags,
			],
			{ cwd: meta.roleCwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
		);
		const child = proc;
		// The turn begins as the mock provider hears the first model request: the proxy's statements from then on,
		// the server log from its size then, and the preload's counters from its copy at SIGUSR2 are the turn's.
		markTurn = () => {
			turn.started = true;
			turn.atMs = Math.round(performance.now() - spawnedAt);
			proxy?.markTurn();
			countsAtTurn = proxy?.counts();
			if (options.serverLog) turn.logOffset = logSize(options.serverLog);
			try {
				child.kill("SIGUSR2");
			} catch {
				// Gone already: its counters then hold no copy, and the turn's in-memory counts read "not measured".
			}
		};
		const stderrText = new Response(child.stderr).text();
		let peakRssKb = 0;
		let killed: string | undefined;
		const monitor = setInterval(() => {
			peakRssKb = Math.max(peakRssKb, readRss(child.pid));
			if (peakRssKb > options.maxRssMb * 1024 && !killed) {
				killed = `peak RSS over ${options.maxRssMb} MB`;
				child.kill("SIGKILL");
			}
			if (Date.now() > deadline && !killed) {
				killed = `still running after ${options.timeoutSec} s`;
				child.kill("SIGKILL");
			}
		}, 250);
		const rpc = new RpcChannel(child, deadline);
		const timing: StartResult["timing"] = { totalMs: 0 };
		let state: Record<string, unknown> | undefined;
		let error: string | undefined;
		try {
			await rpc.wait(frame => frame.type === "ready", "ready");
			timing.readyMs = Math.round(performance.now() - spawnedAt);
			state = (await rpc.request({ id: "state-1", type: "get_state" }, "get_state")).data as Record<string, unknown>;
			const promptAt = performance.now();
			const ack = await rpc.request({ id: "prompt-1", type: "prompt", message: PARENT_PROMPT }, "prompt");
			if (ack.success !== true) throw new Error(`prompt refused: ${String(ack.error)}`);
			const result = await rpc.wait(
				frame => frame.type === "prompt_result" && frame.id === "prompt-1",
				"prompt_result",
			);
			if (result.sessionSettled !== true)
				await rpc.wait(frame => frame.type === "session_settled", "session_settled");
			timing.promptMs = Math.round(performance.now() - promptAt);
			if (result.status !== "completed") error = `prompt ended ${String(result.status)}`;
			state =
				((await rpc.request({ id: "state-2", type: "get_state" }, "get_state")).data as Record<string, unknown>) ??
				state;
		} catch (err) {
			error = (err as Error).message;
		}
		const exitAt = performance.now();
		try {
			child.stdin.end();
		} catch {
			// Already closed.
		}
		const exitCode = await Promise.race([
			child.exited,
			Bun.sleep(Math.max(1000, deadline - Date.now())).then(() => null),
		]);
		if (exitCode === null) {
			killed ??= `no exit within ${options.timeoutSec} s`;
			child.kill("SIGKILL");
			await child.exited;
		}
		timing.exitMs = Math.round(performance.now() - exitAt);
		clearInterval(monitor);
		const stderr = await stderrText;
		await awaitBackendsGone(admin.href, runDb);
		// The slice ends before the harness's own reads after the start, which the run database logs too.
		const logTo = options.serverLog ? logSize(options.serverLog) : 0;
		const pgStatStatements =
			deallocBefore === undefined ? NOT_MEASURED : await readStatementStats(runDsn, deallocBefore);
		const scansAfter = await readScans(runDsn);
		const idsExplain =
			idSamples.length > 0 ? await explainReads(runDsn, idSamples) : "no read of omp_session_files_ids";
		const seqScans = await planSeqScans(runDsn, plans, executionsNotPlanned);
		const counts = proxy.counts();
		const sessionFile = typeof state?.sessionFile === "string" ? state.sessionFile : undefined;
		const sessionId = typeof state?.sessionId === "string" ? state.sessionId : undefined;
		const context: OwnerContext = {
			sessionsRoot,
			roleDir: meta.roleDir,
			openedFile: sessionFile,
			idNamed: rowOwners.idNamed,
		};
		let statementLog: StartResult["statementLog"] = NOT_MEASURED;
		if (options.serverLog) {
			const logTally = new StatementTally(sessionsRoot);
			const pids = new Set(
				counts.connections.map(connection => connection.backendPid).filter(pid => pid !== undefined),
			);
			// Up to the turn: the log up to its size at the mark; the turn: the rest.
			const turnOffset = Math.min(turn.logOffset ?? logTo, logTo);
			let bytes = 0;
			let lines = 0;
			for (const [phase, range] of [
				[0, { from: logFrom, to: turnOffset }],
				[1, { from: turnOffset, to: logTo }],
			] as const) {
				const read = readStatements(options.serverLog, range, { database: runDb, pids }, statement =>
					logTally.add(statement.sql, statement.params, undefined, phase as Phase),
				);
				bytes += read.bytes;
				lines += read.lines;
			}
			statementLog = { ...logTally.summary(context), logBytes: bytes, logLines: lines };
		}
		const dumps = fs.existsSync(outDir)
			? fs
					.readdirSync(outDir)
					.filter(name => name.startsWith("counters-"))
					.map(name => JSON.parse(fs.readFileSync(path.join(outDir, name), "utf8")) as CounterDump)
			: [];
		const rightSession =
			sessionId === plan.id &&
			sessionFile !== undefined &&
			(plan.expectedPath
				? path.resolve(sessionFile) === path.resolve(plan.expectedPath)
				: path.dirname(path.resolve(sessionFile)) === path.resolve(plan.expectedDir ?? "") &&
					path.basename(sessionFile).endsWith(`_${plan.id}.jsonl`));
		timing.totalMs = Math.round(performance.now() - started);
		return {
			build: {
				label: options.label ?? path.basename(tree.tree),
				tree: tree.tree,
				revision: treeRevision(tree.tree),
			},
			fixture: {
				database: meta.database,
				files: meta.counts.files,
				directories: meta.counts.directories,
				schema: meta.schema,
			},
			case: options.case,
			flags: plan.flags,
			env: { OMP_SESSION_STORAGE: "sql", ...plan.env },
			requested: { id: plan.id, expectedPath: plan.expectedPath, expectedDir: plan.expectedDir },
			opened: { sessionId, sessionFile },
			rightSession,
			notFound: /Session "[^"]*" not found/.test(stderr),
			exitCode: exitCode ?? child.exitCode,
			killed,
			error,
			stderrTail: stderr.slice(-1500),
			timing,
			peakRssMb: Math.round(peakRssKb / 1024),
			mock: {
				requests: mock.requests.length,
				taskCalls: mock.requests.filter(request => request.answer === "task").length,
				subagentRequests: mock.requests.filter(request => request.role === "child").length,
			},
			roundTrips: roundTrips(counts),
			pgStatStatements,
			proxyStatements: tally.summary(context),
			statementLog,
			sessionRows: rowOwners.summary(),
			idsExplain,
			scans: scanDelta(scansBefore.tables, scansAfter.tables),
			indexes: indexDelta(scansBefore.indexes, scansAfter.indexes),
			memory: summarizeCounters(dumps, child.pid, context),
			turn,
			phases: phaseCounts({
				roundTrips: roundTripPhases(counts, countsAtTurn, turn.started),
				rows: rowOwners.areaSummary(sessionFile),
				plannedSeqScans: seqScans.perPhase,
				memory: memoryPhases(dumps, child.pid, context, turn.started),
			}),
			seqScanPlans: seqScans.meta,
		};
	} finally {
		if (proc && proc.exitCode === null && proc.signalCode === null) {
			proc.kill("SIGKILL");
			await proc.exited;
		}
		mock.stop();
		await proxy?.close();
		try {
			if (!options.keep) await dropHarnessDatabase(admin, adminClient, runDb);
		} finally {
			await adminClient.close();
			if (!options.keep) fs.rmSync(runDir, { recursive: true, force: true });
			unlock();
		}
	}
}
