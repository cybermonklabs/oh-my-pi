/**
 * Stall measurement, ported from DUXAGENTS' stall check (LINUX-4043) to a test the harness can run.
 *
 * One omp from source, in its terminal UI (so its LoopWatchdog runs), pinned with `taskset` to two CPUs, on the
 * SQL session store (PostgreSQL), starts 15 subagents that keep calling tools against a scripted model. In the
 * "load" case the test starts 24 busy processes at nice 0 on the same two CPUs for the load window. It reads omp's
 * own log afterwards and prints, per case: the share of the load window the main loop was blocked
 * (`ui.loop-blocked`), the longest block, 25P03 errors, how many subagent placements ran on main ("subagent runs
 * inline") and how many log lines came from worker threads, and omp's CPU per minute.
 *
 * Message wait (OMP_TEST_STALL_MSGWAIT=1): measured on the in-process IRC bus (`IrcBus`, the bus `agent://` sends
 * use), not on Envoy and NATS, which the harness does not run (see MSGWAIT below).
 *
 * Opt-in: OMP_TEST_STALL_CHECK=1 and OMP_TEST_SQL_POSTGRES_URL. The only assertion is that the instrument saw
 * something: every subagent made model requests and omp wrote its log. A run that saw nothing fails as UNKNOWN.
 */
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SQL } from "bun";

const PG_URL = process.env.OMP_TEST_SQL_POSTGRES_URL ?? "";
const ENABLED = process.env.OMP_TEST_STALL_CHECK === "1" && PG_URL !== "";
const SUBAGENTS = Number(process.env.OMP_TEST_STALL_SUBAGENTS ?? 15);
const BASE_S = Number(process.env.OMP_TEST_STALL_BASE_S ?? 30);
const LOAD_S = Number(process.env.OMP_TEST_STALL_LOAD_S ?? 180);
const AFTER_S = Number(process.env.OMP_TEST_STALL_AFTER_S ?? 20);
// Calibration knobs (one change at a time): busy loops per CPU, CPUs in the box, the scripted model's delays, cases.
const PER_CPU = Number(process.env.OMP_TEST_STALL_LOAD_PER_CPU ?? 12);
const NCPU = Number(process.env.OMP_TEST_STALL_CPUS ?? 2);
const FIRST_MS = Number(process.env.OMP_TEST_STALL_FIRST_MS ?? 3_000);
const JITTER_MS = Number(process.env.OMP_TEST_STALL_JITTER_MS ?? 4_000);
const DELTAS = Number(process.env.OMP_TEST_STALL_DELTAS ?? 30);
const DELTA_MS = Number(process.env.OMP_TEST_STALL_DELTA_MS ?? 100);
const CASES = (process.env.OMP_TEST_STALL_CASES ?? "noload,load")
	.split(",")
	.filter(c => c === "noload" || c === "load") as ("noload" | "load")[];
// DUXAGENTS' extension set (pi-envoy and knives), staged under test/stall/ext with the nats-server and knives binaries.
const EXT = process.env.OMP_TEST_STALL_EXT === "1";
// Row 2 (main blocked): an extension on omp's main thread alone blocks it with Atomics.wait for ROW2_BLOCK_MS. The
// scripted model holds every subagent's first request until all have arrived, writes the trigger file, and once main
// says it is blocked answers each with a `read` of the subagent's own notes file, which holds a token found nowhere else:
// subagent i after (i - 1) * ROW2_STAGGER_MS, so the answers to one worker's subagents reach it one after another.
// The test polls the case's database for each token. The pool puts runs on a worker only from SUBAGENT_WORKER_THRESHOLD
// (9) runs in flight, and still keeps some on main, so run 9 or more: a worker-hosted subagent makes and stores its
// tool-result entry inside the block; a main-hosted one only after it (the control: main really was blocked). Each
// worker-hosted subagent then goes on with its turn; a synchronous call to main there would park the whole worker until
// the release, so the entries of its later-answered subagents would land after it. Green: at least one entry committed
// inside the block and at least one after it, and the entries inside the block at least ROW2_STAGGER_MS / 2 apart (two
// turns ran there, one after the other's entry). A block that never began, or a token never seen, is UNKNOWN, not a
// pass. OMP_TEST_STALL_EXPECT_ROW2=1 asserts it. Each subagent's next model request is recorded, not asserted: it waits
// for main's auth storage (an asynchronous call to main for the credential).
const ROW2 = process.env.OMP_TEST_STALL_ROW2 === "1";
// RPC diagnostic (OMP_TEST_STALL_RPC_DIAG=1): needs the patched src/thread/rpc.ts staged over the checkout's.
const RPC_DIAG = process.env.OMP_TEST_STALL_RPC_DIAG === "1";
/** A worker-side call counts as waiting for main's release when its reply lands inside the block and its wait spans it. */
const RPC_DIAG_EDGE_MS = 100;
/** A wait this long names a call the row cares about, whatever its count: it is kept in the table. */
const RPC_DIAG_SLOW_MS = 500;
const ROW2_BLOCK_MS = Number(process.env.OMP_TEST_STALL_ROW2_BLOCK_MS ?? 6_000);
const ROW2_STAGGER_MS = Number(process.env.OMP_TEST_STALL_ROW2_STAGGER_MS ?? 400);
/**
 * The fixture's bound on a subagent's first model request: row 2 holds the first requests until every subagent's has
 * come or this long has passed, and the freeze checks (OMP_TEST_STALL_EXPECT_FREEZE) require every subagent's first
 * request within this long of the scripted model's answer to main's `task` call.
 */
const FIRST_REQUEST_BOUND_MS = 60_000;
/** The pool's log line for a run kept on main because the session store cannot reach a worker (freeze check a). */
const CANNOT_CROSS_LINE = "Session storage cannot cross the worker boundary; subagent runs inline";
/** The yield queue's error for an entry it dropped before it dispatched it (freeze check b). */
const CLEARED_BEFORE_DISPATCH = "Yield queue entry cleared before dispatch";
/**
 * Freeze check (b)'s bound on one subagent's finished result: the ms from the scripted model's last answer to that
 * subagent (the answer that carries its RESULT marker) to the first main request whose body holds the marker, so it
 * covers the subagent's turn end, the delivery to main's yield queue, and main's next request.
 *
 * Measured on row 3's shape (30 subagents, task.workerThreads 2, two CPUs; cases noload and load, the load case with
 * main blocked 75-91% of its window): at b125c567cf3217824f0941041194b9eea90d5d17, 270 results over nine cases, every
 * one delivered, 437 to 1162 ms (runs 20261229T180019Z-b125c567-2ede and -f295, 20261229T180857Z-b125c567-c04c and
 * -f85e, 20261229T180856Z-b125c567-b33d); with this check in place, 60 more over two cases, 440 to 1607 ms, the
 * slowest in the load case with main blocked 88% (run 20261229T182106Z-0af36054-0bc0). The results come after the
 * load window, so the load does not stretch them; the harness's shared nodes do: the slowest grew from 878 to 1607 ms
 * across the runs. The bound, 10 s, is about 6.2 times the slowest of the 330; the freeze the row looks for (main
 * blocked for minutes) is far beyond it.
 */
const RESULT_DELAY_BOUND_MS = 10_000;
// Message wait: an extension on omp's main thread alone sends a progress note on the in-process IRC bus (`IrcBus`)
// from a probe sender to the main session (MAIN_AGENT_ID) every MSGWAIT_EVERY_MS of the load window, on a fixed grid
// of due times, and writes when each was due and when its receipt came back (the main session took it). The wait is
// receipt minus due time: how long a message that came in at its due time waited for main's loop, plus the delivery.
// A progress note does not interrupt a busy session. A window with no note taken is UNKNOWN.
const MSGWAIT = process.env.OMP_TEST_STALL_MSGWAIT === "1";
const MSGWAIT_EVERY_MS = Number(process.env.OMP_TEST_STALL_MSGWAIT_EVERY_MS ?? 500);
// SUBAGENT_WORKER_THRESHOLD of src/thread/subagent-worker.ts: concurrent runs below which every placement stays on main.
const SUBAGENT_WORKER_THRESHOLD = 9;
/** `task.workerThreads` for the run (the pool's `maxWorkers`); unset leaves the product default (4). */
const WORKER_THREADS = Number(process.env.OMP_TEST_STALL_WORKER_THREADS ?? 4);
/**
 * Where the pool's own rule puts `n` runs placed one after another while none of them ends, with `maxWorkers` worker
 * threads: a transcription of `SubagentWorkerPool.#select` and `allowedSubagentWorkers`
 * (src/thread/subagent-worker.ts). 0 worker slots below SUBAGENT_WORKER_THRESHOLD runs in flight, then one slot per
 * doubling; ties go to an existing worker over main, and to main over starting a worker.
 * 12 runs with 4 threads: 8 on main, 4 on one worker. 30 with 2: 10 on main, 20 over two workers.
 */
function expectedPlacements(n: number, maxWorkers: number): { main: number; worker: number } {
	let mainRuns = 0;
	const workers: number[] = [];
	for (let i = 0; i < n; i++) {
		const inFlight = mainRuns + workers.reduce((a, b) => a + b, 0) + 1;
		const slots =
			inFlight < SUBAGENT_WORKER_THRESHOLD
				? 0
				: Math.min(maxWorkers, Math.floor(Math.log2(inFlight / SUBAGENT_WORKER_THRESHOLD)) + 1);
		let least = -1;
		for (let slot = 0; slot < Math.min(slots, workers.length); slot++) {
			if (least < 0 || workers[slot] < workers[least]) least = slot;
		}
		let fewest = least < 0 ? Number.POSITIVE_INFINITY : workers[least];
		let onMain = false;
		if (mainRuns < fewest) {
			onMain = true;
			fewest = mainRuns;
		}
		if (workers.length < slots && fewest > 0) {
			workers.push(1);
			continue;
		}
		if (onMain) mainRuns++;
		else workers[least]++;
	}
	return { main: mainRuns, worker: n - mainRuns };
}
/**
 * Every EXPECT_ block that armed itself in the case now running, and the marker it printed. Each case starts it
 * empty: a block one case armed says nothing about the next (a later case that skipped its block once passed on the
 * first case's marker, run 20261229T142638Z-0a0edb4d-3649).
 */
const armedExpectations: string[] = [];
function armExpectation(name: string): void {
	armedExpectations.push(name);
	console.log(`STALL-EXPECT ${name} armed`);
}
const EXPECT_ENVS: Record<string, string> = {
	WORKERS: "OMP_TEST_STALL_EXPECT_WORKERS",
	ROW2: "OMP_TEST_STALL_EXPECT_ROW2",
	NO_WRITE_25P03: "OMP_TEST_STALL_EXPECT_NO_WRITE_25P03",
	FREEZE: "OMP_TEST_STALL_EXPECT_FREEZE",
};
/** The checks each EXPECT_ block holds, named in the UNKNOWN a case reports when the block did not arm. */
const EXPECT_CHECKS: Record<string, string> = {
	WORKERS: "the placement count",
	ROW2: "row 2's four criteria",
	NO_WRITE_25P03: "the write classes' 25P03 count",
	FREEZE: "(a) cannot cross, (b) results reach main, (c) first request within the bound",
};
const FREEZE = process.env.OMP_TEST_STALL_EXPECT_FREEZE === "1";
const EXT_DIR = path.resolve(import.meta.dir, "ext");
const CASE_TIMEOUT_MS = (BASE_S + LOAD_S + AFTER_S + 300) * 1000;
const cliEntry = path.resolve(import.meta.dir, "../../src/cli.ts");
const enc = new TextEncoder();

function freePort(): number {
	const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
	const port = s.port;
	s.stop(true);
	return port;
}

/** Every process whose environment names this run's HOME (omp's detached daemons included), by PID. */
function processesWithHome(home: string): number[] {
	const found: number[] = [];
	for (const name of fs.readdirSync("/proc")) {
		if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
		try {
			if (fs.readFileSync(`/proc/${name}/environ`, "utf8").split("\0").includes(`HOME=${home}`))
				found.push(Number(name));
		} catch {}
	}
	return found;
}

/**
 * 25P03 by class, from the harness PostgreSQL's own log (`log_statement = all`, prefix `%m pid=%p app=%a code=%e`,
 * `log/server.log` in its data directory, read through the admin URL). Each idle-in-transaction termination is joined
 * by backend pid to that backend's last logged statement, and classed as the agent pods' Cloud SQL reading was.
 */
const PG_LOG = "log/server.log";
const P25_CLASSES = [
	"opening",
	"heartbeat",
	"append",
	"read-only check",
	"fence",
	"delete parts",
	"insert ids",
	"other",
] as const;
const P25_WRITE_CLASSES = ["append", "fence", "delete parts", "insert ids"];
function p25Class(statement: string): (typeof P25_CLASSES)[number] {
	if (/WITH\s+size\s+AS\s+MATERIALIZED/i.test(statement)) return "append";
	if (/UPDATE\b[\s\S]*heartbeat_at/i.test(statement)) return "heartbeat";
	if (/\bFOR\s+SHARE\b/i.test(statement)) return "fence";
	if (/DELETE\s+FROM\s+\S*omp_session_files_parts/i.test(statement)) return "delete parts";
	if (/INSERT\s+INTO\s+\S*omp_session_files_ids/i.test(statement)) return "insert ids";
	if (/^\s*(BEGIN|SET\s+LOCAL)\b/i.test(statement)) return "opening";
	if (/default_transaction_read_only/i.test(statement)) return "read-only check";
	return "other";
}
async function pgLogSize(admin: SQL): Promise<number> {
	const [row] = await admin.unsafe(`SELECT (pg_catalog.pg_stat_file('${PG_LOG}')).size AS size`);
	return Number(row.size);
}
async function pgLogSince(admin: SQL, offset: number): Promise<string> {
	const end = await pgLogSize(admin);
	const parts: string[] = [];
	const CHUNK = 8 * 1024 * 1024;
	for (let at = offset; at < end; at += CHUNK) {
		const [row] = await admin.unsafe(
			`SELECT pg_catalog.pg_read_binary_file('${PG_LOG}', ${at}, ${Math.min(CHUNK, end - at)}) AS data`,
		);
		parts.push(Buffer.from(row.data as Uint8Array).toString("utf8"));
	}
	return parts.join("");
}
interface P25Reading {
	byApp: Record<string, Record<string, number>>;
	records: number;
}
function p25Classes(text: string): P25Reading {
	const head = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)? \S+ pid=(\d+) app=(.*?) code=(\w*) (\w+):\s+(.*)$/;
	const last = new Map<string, string>();
	const byApp: Record<string, Record<string, number>> = {};
	let records = 0;
	let current: { pid: string; statement: string } | undefined;
	for (const line of text.split("\n")) {
		const m = head.exec(line);
		if (!m) {
			if (current) current.statement += `\n${line}`;
			continue;
		}
		if (current) last.set(current.pid, current.statement);
		current = undefined;
		records++;
		const [, pid, app, code, level, rest] = m;
		const stmt = /^(?:statement|execute [^:]*):\s+([\s\S]*)$/.exec(rest);
		if (level === "LOG" && stmt) current = { pid, statement: stmt[1] };
		else if (code === "25P03" && level === "FATAL") {
			const cls = p25Class(last.get(pid) ?? "");
			const key = app || "(none)";
			byApp[key] ??= {};
			byApp[key][cls] = (byApp[key][cls] ?? 0) + 1;
		}
	}
	return { byApp, records };
}
/** A planted stalled transaction: its last statement is a fence-class `FOR SHARE`, then it idles past its own bound. */
async function plantStalledTransaction(dsn: string): Promise<void> {
	const sql = new SQL(dsn);
	try {
		await sql.unsafe("CREATE TABLE IF NOT EXISTS stall_control (x integer); INSERT INTO stall_control VALUES (1)");
		const reserved = await sql.reserve();
		try {
			await reserved.unsafe(
				"BEGIN; SET LOCAL application_name = 'stall-control'; SET LOCAL idle_in_transaction_session_timeout = '200ms'; SELECT x FROM stall_control FOR SHARE",
			);
			await Bun.sleep(1_500);
			await reserved.unsafe("COMMIT").catch(() => {});
		} finally {
			reserved.release();
		}
	} finally {
		await sql.end().catch(() => {});
	}
}

function allowedCpus(): number[] {
	const status = fs.readFileSync("/proc/self/status", "utf8");
	const list = /Cpus_allowed_list:\s*(\S+)/.exec(status)?.[1] ?? "";
	return list.split(",").flatMap(part => {
		const [a, b] = part.split("-").map(Number);
		if (b === undefined) return [a];
		return Array.from({ length: b - a + 1 }, (_, i) => a + i);
	});
}

function cgroupCpuMax(): string {
	try {
		return fs.readFileSync("/sys/fs/cgroup/cpu.max", "utf8").trim();
	} catch {
		return "unreadable";
	}
}

function procCpuSeconds(pid: number): number | undefined {
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return (Number(fields[11]) + Number(fields[12])) / 100;
	} catch {
		return undefined;
	}
}

const sse = (name: string, data: unknown): Uint8Array =>
	enc.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);

type Tool = { name: string; input: Record<string, unknown> };

function stream(id: string, text: string, tool: Tool | undefined, firstMs: number, deltas: number, deltaMs: number) {
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			await Bun.sleep(firstMs);
			controller.enqueue(
				sse("message_start", {
					type: "message_start",
					message: {
						id,
						type: "message",
						role: "assistant",
						model: "claude-sonnet-4-5",
						content: [],
						stop_reason: null,
						stop_sequence: null,
						usage: { input_tokens: 5, output_tokens: 1 },
					},
				}),
			);
			controller.enqueue(
				sse("content_block_start", {
					type: "content_block_start",
					index: 0,
					content_block: { type: "text", text: "" },
				}),
			);
			for (let i = 0; i < deltas; i++) {
				controller.enqueue(
					sse("content_block_delta", {
						type: "content_block_delta",
						index: 0,
						delta: { type: "text_delta", text: i === 0 ? text : ` and then part ${i} of the reasoning` },
					}),
				);
				await Bun.sleep(deltaMs);
			}
			controller.enqueue(sse("content_block_stop", { type: "content_block_stop", index: 0 }));
			if (tool) {
				controller.enqueue(
					sse("content_block_start", {
						type: "content_block_start",
						index: 1,
						content_block: { type: "tool_use", id: `toolu_${id}`, name: tool.name, input: {} },
					}),
				);
				controller.enqueue(
					sse("content_block_delta", {
						type: "content_block_delta",
						index: 1,
						delta: { type: "input_json_delta", partial_json: JSON.stringify(tool.input) },
					}),
				);
				controller.enqueue(sse("content_block_stop", { type: "content_block_stop", index: 1 }));
			}
			controller.enqueue(
				sse("message_delta", {
					type: "message_delta",
					delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null },
					usage: { output_tokens: deltas },
				}),
			);
			controller.enqueue(sse("message_stop", { type: "message_stop" }));
			controller.close();
		},
	});
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

interface CaseResult {
	scenario: string;
	cpus: string;
	cpuMax: string;
	loadProcesses: number;
	subRoles: number;
	subRequests: number;
	mainFinished: boolean;
	logLines: number;
	blocks: number;
	blockedShareLoad: number;
	blockedShareBase: number;
	longestBlockMs: number;
	p25P03: number;
	inlinePlacements: number;
	workerThreadLines: number;
	ompCpuPerMinLoad: number | undefined;
	blocksOver1s: number;
	daemonsEnded: number;
	ext: boolean;
	envoyRegistered: boolean;
	knobs: Record<string, number>;
	serverLogRecords: number;
	p25ByClass: Record<string, number>;
	p25OtherApps: Record<string, Record<string, number>>;
	controlCounted: Record<string, number>;
	/**
	 * One record per subagent placement from omp's own log ("Subagent run placed", `where`): the runs the pool put on
	 * main and on a worker. No record at all is UNKNOWN (the pool never placed, or the debug record never reached the
	 * log), not 0.
	 */
	placements: {
		records: number;
		main: number;
		worker: number;
		byWhere: Record<string, number>;
		/** What the pool's rule gives for this run's subagent count and `task.workerThreads`. */
		expected: { main: number; worker: number };
	};
	/**
	 * The freeze checks, from a field reading of main blocked with about 21 SQL subagents live: (a) the pool's
	 * "cannot cross the worker boundary" lines; (b) the yield queue's "cleared before dispatch" errors, with the
	 * subagents whose finished result reached main's model (the marker each one's last answer carries), which is the
	 * control that delivery was seen at all; (c) each subagent's first model request, in ms after the scripted model
	 * answered main's `task` call (`taskAnsweredAt` undefined is UNKNOWN).
	 */
	freeze: {
		cannotCross: number;
		/**
		 * Each "cleared before dispatch" line, with its log time and whether it came before the case began to end omp
		 * (`teardownAt`): a line after it is omp's own shutdown dropping what it had not yet delivered.
		 */
		cleared: { jobId: unknown; error: unknown; at: number; beforeTeardown: boolean | "UNKNOWN" }[];
		resultsAtMain: string[];
		taskAnsweredAt: number | undefined;
		firstRequestMs: Record<string, number>;
		/** Per subagent: ms from its final answer (the one carrying its RESULT marker) to main's model first seeing it. */
		resultDelayMs: Record<string, number>;
		/** When the case began to end omp (SIGTERM); `undefined` if omp had already exited. */
		teardownAt: number | undefined;
	};
	/**
	 * RPC calls the worker threads made (OMP_TEST_STALL_RPC_DIAG=1; `tid != 0` rows of the patched rpc.ts's
	 * diagnostic file), by name. `inBlock` is the calls main answered while it was blocked; `waitedRelease` is the
	 * calls that were already waiting when the block ended and were answered at the release. `records: 0` is UNKNOWN.
	 */
	rpcDiag?: {
		records: number;
		workerRecords: number;
		/** Functions the links exported while the run went on (the `fn#N` names resolve through these). */
		exports: number;
		blockKnown: boolean;
		/** Subagent turns the sync reading could place a call in (a worker-hosted turn that ran inside the block). */
		turnsKnown: number;
		byName: Record<
			string,
			{
				count: number;
				waitP50: number;
				waitMax: number;
				inBlock: number;
				waitedRelease: number;
				links: string[];
				/** For a `fn#N` name: the function the other side exported as N, and where it made it. */
				exportName?: string;
				exportSite?: string;
				exportTid?: number;
			}
		>;
		/**
		 * The worker's synchronous calls alone (they park the worker until main answers), with the ones answered
		 * inside main's block, the ones that waited for its release, and the ones inside a subagent's turn.
		 */
		syncByName: Record<
			string,
			{
				count: number;
				waitP50: number;
				waitMax: number;
				inBlock: number;
				waitedRelease: number;
				inTurn: number;
				turnRoles: string[];
				/** The RPC links the calls went over: main's link, or the session storage thread's. */
				links: string[];
			}
		>;
	};
	/** Row 2: when main's block began and ended (written by main itself), and when each subagent's tool result landed. */
	row2?: {
		triggeredAt: number;
		/** Subagents whose first request had arrived when the block was triggered. */
		arrived: number;
		blockedAt?: number;
		releasedAt?: number;
		/** Per subagent role: when the test first saw its tool-result entry (by its token) in the case's database. */
		committed: Record<string, number>;
		/** Of those, committed inside the block, and after it. */
		inBlock?: number;
		afterBlock?: number;
		/** From the first entry committed inside the block to the last. */
		inBlockSpanMs?: number;
		/** Per subagent role: when its next model request (the one after the tool result) arrived. */
		nextRequest: Record<string, number>;
		/** Per subagent role: when the scripted model sent the answer to its first request (the staggered `read`). */
		answeredAt: Record<string, number>;
		/** Of the roles that committed inside the block, the span of the answer times the model sent them. */
		answerSpanInBlockMs?: number;
		/** Commits inside the block the criterion needs: a majority of the runs the pool placed on a worker. */
		inBlockNeeded?: number;
		/** Of those, arrived inside the block. */
		nextInBlock?: number;
		/** Per subagent role: when its tool result committed and when its next model request arrived. */
		perSub?: Record<
			string,
			{ committedAt?: number; nextRequestAt?: number; committedInBlock: boolean; nextRequestInBlock: boolean }
		>;
		/**
		 * The roles that committed their tool-result entry inside the block but whose next model request did NOT
		 * arrive inside it: each waited for main's release. Empty is the green reading.
		 */
		nextWaitedForRelease?: string[];
	};
	/**
	 * Message wait on the in-process IRC bus (MSGWAIT): notes due in the load window, notes whose receipt came back,
	 * of those taken by the main session, receipts by outcome, and the wait (receipt minus due time) of those taken.
	 */
	msgWait?: {
		due: number;
		answered: number;
		taken: number;
		outcomes: Record<string, number>;
		p50Ms?: number;
		p95Ms?: number;
		maxMs?: number;
	};
}

const results: CaseResult[] = [];

/**
 * Row 2: poll the case's database every 50 ms, for up to 60 s, for a stored line holding each token (any column named
 * `content`, text or bytea), and record when each is first seen. The poll can only see a commit late, never early.
 */
async function watchCommitted(
	dsn: string,
	tokens: ReadonlyMap<string, string>,
	into: Record<string, number>,
): Promise<void> {
	const db = new SQL(dsn);
	try {
		const deadline = Date.now() + 60_000;
		while (Object.keys(into).length < tokens.size && Date.now() < deadline) {
			const tables = (await db`SELECT table_name, data_type FROM information_schema.columns
				WHERE table_schema = current_schema() AND column_name = 'content' AND data_type IN ('text', 'bytea')`) as {
				table_name: string;
				data_type: string;
			}[];
			for (const [role, token] of tokens) {
				if (into[role] !== undefined) continue;
				for (const { table_name, data_type } of tables) {
					const match =
						data_type === "bytea"
							? `position(convert_to('${token}', 'UTF8') in content) > 0`
							: `content LIKE '%${token}%'`;
					const hit = await db.unsafe(`SELECT 1 FROM "${table_name}" WHERE ${match} LIMIT 1`);
					if (hit.length > 0) {
						into[role] = Date.now();
						break;
					}
				}
			}
			if (Object.keys(into).length < tokens.size) await Bun.sleep(50);
		}
	} catch (err) {
		console.log(`stall row 2: UNKNOWN: the database watch failed: ${String(err)}`);
	} finally {
		await db.end().catch(() => {});
	}
}

async function runCase(scenario: "noload" | "load"): Promise<CaseResult> {
	const cpus = allowedCpus().slice(0, NCPU);
	if (cpus.length < NCPU) throw new Error(`UNKNOWN: fewer than ${NCPU} CPUs allowed (${cpus.join(",")})`);
	const CPUS = cpus.join(",");
	const taskset = Bun.which("taskset");
	if (!taskset) throw new Error("UNKNOWN: no taskset on PATH; the CPU box cannot be made");
	const root = fs.mkdtempSync(path.join(os.tmpdir(), `stall-${scenario}-`));
	const home = path.join(root, "home");
	const workspace = path.join(root, "ws");
	const sessions = path.join(root, "sessions");
	for (const dir of [home, workspace, sessions, path.join(root, "tmp"), path.join(home, ".omp", "agent")]) {
		fs.mkdirSync(dir, { recursive: true });
	}
	fs.writeFileSync(
		path.join(workspace, "notes.txt"),
		Array.from({ length: 200 }, (_, i) => `line ${i} of the notes`).join("\n"),
	);
	// Row 2: one notes file per subagent, whose token only that file holds, so the database shows its tool result.
	const row2Tokens = new Map<string, string>();
	if (ROW2) {
		const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
		for (let i = 1; i <= SUBAGENTS; i++) {
			const role = `sub${String(i).padStart(2, "0")}`;
			row2Tokens.set(role, `rowtwotoken${stamp}${role}`);
			fs.writeFileSync(path.join(workspace, `notes-${role}.txt`), `${row2Tokens.get(role)}\nthe ${role} notes\n`);
		}
	}
	fs.writeFileSync(
		path.join(home, ".omp", "agent", "config.yml"),
		`task:\n  maxConcurrency: ${SUBAGENTS + 1}\n  workerThreads: ${WORKER_THREADS}\ntodo:\n  reminders: false\nretry:\n  enabled: false\n`,
	);

	// A fresh database for the case.
	const dbName = `stall_${scenario}_${Date.now().toString(36)}`;
	const admin = new SQL(PG_URL);
	await admin.unsafe(`CREATE DATABASE ${dbName}`);
	let logOffset: number | undefined;
	try {
		logOffset = await pgLogSize(admin);
	} catch (err) {
		console.log(`stall ${scenario}: UNKNOWN: the server log ${PG_LOG} is unreadable: ${String(err)}`);
	}
	await admin.end();
	const dsn = new URL(PG_URL);
	dsn.pathname = `/${dbName}`;
	const dsnFile = path.join(root, "dsn");
	fs.writeFileSync(dsnFile, dsn.toString(), { mode: 0o600 });

	let T0 = 0;
	const loadAt = () => T0 + BASE_S * 1000;
	const loadEnd = () => loadAt() + LOAD_S * 1000;
	const workEnd = () => loadEnd() + AFTER_S * 1000;
	let mainTaskSent = false;
	let mainFinished = false;
	let firstMain = false;
	let envoyRegistered = false;
	let controlPlanted: Promise<void> | undefined;
	let daemonsEnded = 0;
	const subRequests = new Map<string, number>();
	const steps = new Map<string, number>();
	// The freeze checks' own measurements: when the model answered main's `task` call, each subagent's first request
	// after it, and the finished results main's model was shown (each subagent's last answer carries its own marker).
	let taskAnsweredAt: number | undefined;
	const firstRequestMs: Record<string, number> = {};
	const resultsAtMain = new Set<string>();
	// Check (b)'s timing: when each subagent's final answer went out (`doneAt`) and when main's model first saw its
	// marker (`resultAt`); `teardownAt` is when the case began to end omp, which places each "cleared" line.
	const doneAt: Record<string, number> = {};
	const resultAt: Record<string, number> = {};
	let teardownAt: number | undefined;
	let requestIndex = 0;
	const bodyText = (body: Record<string, unknown>) => JSON.stringify(body.messages ?? []);
	const roleOf = (body: Record<string, unknown>) => /ROLE:([A-Za-z0-9]+)/.exec(bodyText(body))?.[1] ?? "none";
	const nextTool = (role: string): Tool => {
		const n = steps.get(role) ?? 0;
		steps.set(role, n + 1);
		switch (n % 3) {
			case 0:
				return { name: "bash", input: { command: `echo ${role} step ${n} && ls -la && date -u` } };
			case 1:
				return { name: "read", input: { path: path.join(workspace, "notes.txt") } };
			default:
				return { name: "grep", input: { pattern: `line ${n % 200} `, path: path.join(workspace, "notes.txt") } };
		}
	};

	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		idleTimeout: 0,
		async fetch(req) {
			const url = new URL(req.url);
			if (url.pathname.endsWith("/v1/messages") && req.method === "POST") {
				const body = (await req.json()) as Record<string, unknown>;
				const id = `msg_${requestIndex++}`;
				const role = roleOf(body);
				const tools = Array.isArray(body.tools) && body.tools.length > 0;
				const now = Date.now();
				if (!tools) return stream(id, "ok", undefined, 50, 1, 10);
				if (role === "main") {
					firstMain = true;
					if (mainTaskSent) {
						for (const [, seen] of bodyText(body).matchAll(/RESULT:(sub\d+)/g)) {
							resultsAtMain.add(seen);
							resultAt[seen] ??= now;
						}
					}
					if (!mainTaskSent) {
						mainTaskSent = true;
						const tasks = Array.from({ length: SUBAGENTS }, (_, i) => {
							const n = String(i + 1).padStart(2, "0");
							return {
								name: `Sub${n}`,
								task: `ROLE:sub${n} Work through the notes.`,
								solutionSpace: "scripted",
							};
						});
						taskAnsweredAt = Date.now();
						return stream(
							id,
							"Starting the subagents.",
							{ name: "task", input: { context: "# Goal\nStall check.", tasks } },
							200,
							2,
							60,
						);
					}
					if (T0 > 0 && now >= workEnd()) mainFinished = true;
					return stream(id, "Noted.", undefined, 300, 2, 60);
				}
				if (role.startsWith("sub")) {
					subRequests.set(role, (subRequests.get(role) ?? 0) + 1);
					if (subRequests.get(role) === 1 && taskAnsweredAt !== undefined) {
						firstRequestMs[role] ??= now - taskAnsweredAt;
					}
					if (ROW2 && subRequests.get(role) === 2 && row2) row2.nextRequest[role] ??= Date.now();
					if (ROW2 && subRequests.get(role) === 1) {
						// Hold each first request until every subagent's has come (or 60 s passed): then block main, and
						// once main says it is blocked, answer each with a read of its own notes file, one every
						// ROW2_STAGGER_MS in role order.
						row2Arrived.add(role);
						if (row2Arrived.size === SUBAGENTS) row2Trigger_();
						else row2Fallback ??= setTimeout(row2Trigger_, FIRST_REQUEST_BOUND_MS);
						await row2Gate.promise;
						await Bun.sleep((Number(role.slice(3)) - 1) * ROW2_STAGGER_MS);
						// When this answer actually went out: the spacing the criteria use is this measurement, not the
						// ROW2_STAGGER_MS knob (the answers are staggered by a sleep, which the load can stretch).
						if (row2) row2.answeredAt[role] ??= Date.now();
						return stream(
							id,
							"Reading the notes.",
							{ name: "read", input: { path: path.join(workspace, `notes-${role}.txt`) } },
							50,
							1,
							10,
						);
					}
					// The marker is the freeze checks' control that a finished result reached main's model: it is in the
					// subagent's last answer, so it reaches main only through the delivery of that subagent's result.
					if (T0 > 0 && now >= workEnd()) {
						doneAt[role] ??= now;
						return stream(id, `Done with the notes. RESULT:${role}`, undefined, 300, 2, 60);
					}
					return stream(
						id,
						`Step for ${role}`,
						nextTool(role),
						FIRST_MS + Math.floor(Math.random() * JITTER_MS),
						DELTAS,
						DELTA_MS,
					);
				}
				return stream(id, "ok", undefined, 100, 1, 10);
			}
			if (url.pathname.startsWith("/v1/") && url.pathname.includes("messages")) return Response.json({ data: [] });
			// Envoy and Dispatch stand-in for pi-envoy (as DUXAGENTS' driver answers them, without card deliveries).
			if (url.pathname === "/api/v1/asks/open") return new Response("unavailable", { status: 503 });
			const answers = /^\/api\/v1\/agents\/([^/]+)\/answers$/.exec(url.pathname);
			if (answers?.[1] !== undefined) {
				return Response.json({
					session_id: decodeURIComponent(answers[1]),
					since: new Date(Date.now() - 72 * 3_600_000).toISOString(),
					total: 0,
					items: [],
				});
			}
			let body: Record<string, unknown> = {};
			try {
				body = (await req.json()) as Record<string, unknown>;
			} catch {}
			const sid = typeof body.session_id === "string" ? body.session_id : "";
			if (url.pathname === "/v1/interests/subscribe" && sid) envoyRegistered = true;
			if (EXT)
				return Response.json({ session_id: sid, machine_id: "stall-check", dir: workspace, topics: [], data: [] });
			return Response.json({ data: [] });
		},
	});

	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
		HOME: home,
		USERPROFILE: home,
		TMPDIR: path.join(root, "tmp"),
		TERM: "xterm-256color",
		OMP_SKIP_SETUP: "1",
		ANTHROPIC_API_KEY: "test-key",
		ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
		OMP_SESSION_STORAGE: "sql",
		OMP_SESSION_SQL_DSN_FILE: dsnFile,
		OMP_SESSION_EXCLUSIVE: "1",
		TOKIO_WORKER_THREADS: "4",
		RAYON_NUM_THREADS: "4",
		PI_WALK_WORKERS: "4",
		UV_THREADPOOL_SIZE: "4",
	};
	if (process.env.LD_LIBRARY_PATH) env.LD_LIBRARY_PATH = process.env.LD_LIBRARY_PATH;
	// Mutant M1: OMP_SESSION_STORAGE_THREAD=0 keeps the SQL store, and so every SQL subagent, on omp's main thread. The
	// test preload removes every OMP_ name but OMP_TEST_ ones (scripts/test-env.ts), so the knob is OMP_TEST_STALL_STORAGE_THREAD.
	const storageThread = process.env.OMP_TEST_STALL_STORAGE_THREAD;
	if (storageThread) env.OMP_SESSION_STORAGE_THREAD = storageThread;
	console.log(`stall ${scenario}: OMP_SESSION_STORAGE_THREAD=${env.OMP_SESSION_STORAGE_THREAD ?? "(unset)"}`);
	// RPC diagnostic: the patched src/thread/rpc.ts writes one JSON line per call reply to OMP_RPC_DIAG. The preload
	// strips OMP_ names but OMP_TEST_ ones from this process, so the knob is OMP_TEST_STALL_RPC_DIAG and the child's
	// own environment (built here) carries OMP_RPC_DIAG.
	const rpcDiagFile = path.join(root, "rpc-diag.jsonl");
	if (RPC_DIAG) env.OMP_RPC_DIAG = rpcDiagFile;
	const extArgs: string[] = [];
	const row2Trigger = path.join(root, "row2-trigger");
	let row2: CaseResult["row2"];
	let row2Watch: Promise<void> | undefined;
	const row2Arrived = new Set<string>();
	const row2Gate = Promise.withResolvers<void>();
	let row2Fallback: ReturnType<typeof setTimeout> | undefined;
	const row2Trigger_ = () => {
		if (row2) return;
		if (row2Fallback) clearTimeout(row2Fallback);
		const r2: NonNullable<CaseResult["row2"]> = {
			triggeredAt: Date.now(),
			arrived: row2Arrived.size,
			committed: {},
			nextRequest: {},
			answeredAt: {},
		};
		row2 = r2;
		fs.writeFileSync(row2Trigger, "block");
		void (async () => {
			for (let i = 0; i < 500 && !fs.existsSync(`${row2Trigger}.blocked`); i++) await Bun.sleep(20);
			row2Watch = watchCommitted(dsn.toString(), row2Tokens, r2.committed);
			row2Gate.resolve();
		})();
	};
	if (ROW2) {
		const blocker = path.join(root, "row2-block.ts");
		fs.writeFileSync(
			blocker,
			[
				'import * as fs from "node:fs";',
				'import { isMainThread } from "node:worker_threads";',
				"// Row 2: on omp's main thread alone, block it (Atomics.wait) once the trigger file appears.",
				"export default function row2Block(): void {",
				"\tif (!isMainThread) return;",
				`\tconst trigger = ${JSON.stringify(row2Trigger)};`,
				"\tconst timer = setInterval(() => {",
				"\t\tif (!fs.existsSync(trigger)) return;",
				"\t\tclearInterval(timer);",
				"\t\t// One block per trigger, whichever loaded copy of this extension sees it first.",
				"\t\ttry {",
				"\t\t\tfs.rmSync(trigger);",
				"\t\t} catch {",
				"\t\t\treturn;",
				"\t\t}",
				"\t\tfs.writeFileSync(`${trigger}.blocked`, String(Date.now()));",
				`\t\tAtomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ROW2_BLOCK_MS});`,
				"\t\tfs.writeFileSync(`${trigger}.released`, String(Date.now()));",
				"\t}, 20);",
				"}",
				"",
			].join("\n"),
		);
		extArgs.push("-e", blocker);
	}
	const msgWaitDir = path.join(root, "msgwait");
	let msgWaitStart: number | undefined;
	let msgWaitStop: number | undefined;
	if (MSGWAIT) {
		fs.mkdirSync(msgWaitDir, { recursive: true });
		const probe = path.join(root, "msgwait-probe.ts");
		const src = path.resolve(import.meta.dir, "../../src");
		fs.writeFileSync(
			probe,
			[
				'import * as fs from "node:fs";',
				'import { isMainThread } from "node:worker_threads";',
				`import { IrcBus } from ${JSON.stringify(path.join(src, "irc/bus.ts"))};`,
				`import { MAIN_AGENT_ID } from ${JSON.stringify(path.join(src, "registry/agent-registry.ts"))};`,
				"// Message wait: on omp's main thread alone, one progress note to the main session per due time.",
				"export default function msgWaitProbe(): void {",
				"\tif (!isMainThread) return;",
				`\tconst dir = ${JSON.stringify(msgWaitDir)};`,
				"\t// One prober, whichever loaded copy of this extension claims it first.",
				"\ttry {",
				"\t\tfs.writeFileSync(`${dir}/claim`, String(process.pid), { flag: 'wx' });",
				"\t} catch {",
				"\t\treturn;",
				"\t}",
				"\tlet next: number | undefined;",
				"\tlet n = 0;",
				"\tconst write = (record: object) => fs.appendFileSync(`${dir}/notes.jsonl`, `${JSON.stringify(record)}\\n`);",
				"\tconst timer = setInterval(() => {",
				"\t\tif (next === undefined) {",
				"\t\t\tif (!fs.existsSync(`${dir}/start`)) return;",
				"\t\t\tnext = Number(fs.readFileSync(`${dir}/start`, 'utf8'));",
				"\t\t}",
				"\t\tif (fs.existsSync(`${dir}/stop`)) {",
				"\t\t\tclearInterval(timer);",
				"\t\t\treturn;",
				"\t\t}",
				"\t\t// Every note due by now goes out now: each waited from its due time.",
				"\t\tfor (const now = Date.now(); next <= now; next += " + String(MSGWAIT_EVERY_MS) + ") {",
				"\t\t\tconst note = { n: n++, due: next };",
				"\t\t\tIrcBus.global()",
				"\t\t\t\t.send({ from: 'stall-probe', to: MAIN_AGENT_ID, body: `stall probe ${note.n}`, progress: true })",
				"\t\t\t\t.then(",
				"\t\t\t\t\treceipt => write({ ...note, at: Date.now(), outcome: receipt.outcome, error: receipt.error }),",
				"\t\t\t\t\terror => write({ ...note, at: Date.now(), outcome: 'threw', error: String(error) }),",
				"\t\t\t\t);",
				"\t\t}",
				"\t}, 10);",
				"}",
				"",
			].join("\n"),
		);
		extArgs.push("-e", probe);
	}
	let nats: Bun.Subprocess | undefined;
	if (EXT) {
		const natsBin = path.join(EXT_DIR, "nats-server");
		const knivesBin = path.join(EXT_DIR, "knives-bin");
		for (const bin of [natsBin, knivesBin]) {
			if (!fs.existsSync(bin)) throw new Error(`UNKNOWN: ${bin} is not staged`);
			fs.chmodSync(bin, 0o755);
		}
		const natsPort = freePort();
		nats = Bun.spawn([natsBin, "-a", "127.0.0.1", "-p", String(natsPort), "-js", "-sd", path.join(root, "nats")], {
			stdout: "ignore",
			stderr: "ignore",
		});
		env.ENVOY_URL = `http://127.0.0.1:${server.port}`;
		env.ENVOY_NATS_URL = `nats://127.0.0.1:${natsPort}`;
		env.DISPATCH_URL = `http://127.0.0.1:${server.port}`;
		env.DISPATCH_TOKEN = `dsp_${"0".repeat(8)}`;
		env.KNIVES_BIN = knivesBin;
		for (const file of [
			path.join(EXT_DIR, "envoy.js"),
			path.join(EXT_DIR, "knives", "omp", "extensions", "knives.ts"),
		]) {
			if (!fs.existsSync(file)) throw new Error(`UNKNOWN: ${file} is not staged`);
			extArgs.push("-e", file);
		}
	}
	const args = [
		"--no-extensions",
		...extArgs,
		"--no-skills",
		"--no-rules",
		"--no-lsp",
		"--no-title",
		"--session-dir",
		sessions,
		"--cwd",
		workspace,
		"--provider",
		"anthropic",
		"--model",
		"claude-sonnet-4-5",
	];
	let tail = "";
	const terminal = new Bun.Terminal({
		cols: 160,
		rows: 50,
		data(_t: unknown, data: Uint8Array | string) {
			tail = (tail + (typeof data === "string" ? data : new TextDecoder().decode(data))).slice(-50_000);
		},
	});
	const child = Bun.spawn([taskset, "-c", CPUS, process.execPath, cliEntry, ...args], {
		cwd: workspace,
		env,
		terminal,
	});
	const pid = child.pid;
	let load: Bun.Subprocess[] = [];
	const killLoad = () => {
		for (const p of load) p.kill("SIGKILL");
		load = [];
	};
	let cpuAtLoad: number | undefined;
	let cpuAtLoadEnd: number | undefined;
	try {
		// Type the prompt until the scripted model sees main's first request.
		for (let attempt = 0; attempt < 12 && !firstMain; attempt++) {
			await Bun.sleep(attempt === 0 ? 8_000 : 10_000);
			if (child.exitCode !== null) throw new Error(`omp exited early (${child.exitCode}): ${tail.slice(-2000)}`);
			if (firstMain) break;
			T0 = Date.now();
			terminal.write("ROLE:main Start the subagents and wait for them.");
			await Bun.sleep(400);
			terminal.write("\r");
			for (let i = 0; i < 40 && !firstMain; i++) await Bun.sleep(250);
		}
		if (!firstMain) throw new Error(`UNKNOWN: the main prompt never reached the model: ${tail.slice(-2000)}`);
		while (Date.now() < loadAt()) await Bun.sleep(250);
		cpuAtLoad = procCpuSeconds(pid);
		if (MSGWAIT) {
			msgWaitStart = Date.now();
			fs.writeFileSync(path.join(msgWaitDir, "start"), String(msgWaitStart));
		}
		// The control: one planted stalled transaction in this case's database, which the class count must see.
		// OMP_TEST_STALL_CONTROL=0 plants nothing: the negative control, whose run must fail the assertion below.
		controlPlanted = (
			process.env.OMP_TEST_STALL_CONTROL === "0" ? Promise.resolve() : plantStalledTransaction(dsn.toString())
		).catch(err => {
			console.log(`stall ${scenario}: the planted stalled transaction failed: ${String(err)}`);
		});
		if (scenario === "load") {
			for (let i = 0; i < PER_CPU * cpus.length; i++) {
				load.push(
					// taskset execs sh, so the spawned pid is the loop itself and a SIGKILL ends it; it also ends by itself.
					Bun.spawn(
						[
							taskset,
							"-c",
							CPUS,
							"sh",
							"-c",
							`end=$(($(date +%s)+${LOAD_S})); while [ "$(date +%s)" -lt "$end" ]; do i=0; while [ $i -lt 100000 ]; do i=$((i+1)); done; done`,
						],
						{
							stdout: "ignore",
							stderr: "ignore",
						},
					),
				);
			}
		}
		while (Date.now() < loadEnd()) await Bun.sleep(250);
		cpuAtLoadEnd = procCpuSeconds(pid);
		if (MSGWAIT) {
			msgWaitStop = Date.now();
			fs.writeFileSync(path.join(msgWaitDir, "stop"), String(msgWaitStop));
		}
		killLoad();
		while (Date.now() < workEnd()) await Bun.sleep(250);
		const deadline = Date.now() + 180_000;
		// The freeze checks read the subagents' finished results where main's model sees them, so the case waits for
		// them as it waits for main: no longer than the same deadline, and a short wait is not a verdict (a run that
		// collected none says UNKNOWN below). Without FREEZE the case ends at main's first request after the work
		// window, while most results are still on their way: omp's shutdown then drops them from main's yield queue,
		// and the log's "cleared before dispatch" lines for them come after `teardownAt`.
		while ((!mainFinished || (FREEZE && resultsAtMain.size < SUBAGENTS)) && Date.now() < deadline) {
			await Bun.sleep(500);
		}
	} finally {
		killLoad();
		if (child.exitCode === null) {
			teardownAt = Date.now();
			child.kill("SIGTERM");
			await Promise.race([child.exited, Bun.sleep(20_000)]);
			if (child.exitCode === null) child.kill("SIGKILL");
		}
		await child.exited;
		terminal.close();
		// omp leaves detached helpers (its daemons under ~/.omp/run): end every process with this run's HOME, by PID,
		// as DUXAGENTS' driver does, so none outlives the case or adds to the next case's CPU.
		for (const signal of ["SIGTERM", "SIGKILL"] as const) {
			const left = processesWithHome(home);
			if (left.length === 0) break;
			daemonsEnded += left.length;
			console.log(
				`stall ${scenario}: ${signal} to ${left.length} process(es) with this run's HOME: ${left.join(" ")}`,
			);
			for (const p of left) {
				try {
					process.kill(p, signal);
				} catch {}
			}
			for (let i = 0; i < 50 && processesWithHome(home).length > 0; i++) await Bun.sleep(100);
		}
		nats?.kill("SIGKILL");
		server.stop(true);
	}

	// omp's own log.
	const entries: Record<string, unknown>[] = [];
	const logs = path.join(home, ".omp", "logs");
	const walk = (dir: string) => {
		if (!fs.existsSync(dir)) return;
		for (const name of fs.readdirSync(dir)) {
			const full = path.join(dir, name);
			if (fs.statSync(full).isDirectory()) walk(full);
			else if (name.endsWith(".log")) {
				for (const line of fs.readFileSync(full, "utf8").split("\n")) {
					if (!line.startsWith("{")) continue;
					try {
						const entry = JSON.parse(line) as Record<string, unknown>;
						if (entry.pid === pid && typeof entry.timestamp === "string") entries.push(entry);
					} catch {}
				}
			}
		}
	};
	walk(logs);
	const at = (e: Record<string, unknown>) => Date.parse(String(e.timestamp));
	const blocks = entries.filter(e => e.message === "ui.loop-blocked");
	const blockedIn = (from: number, to: number) =>
		blocks.filter(e => at(e) >= from && at(e) < to).reduce((s, e) => s + Number(e.blockedMs ?? 0), 0);
	await controlPlanted;
	let p25: P25Reading | undefined;
	if (logOffset !== undefined) {
		const reader = new SQL(PG_URL);
		try {
			p25 = p25Classes(await pgLogSince(reader, logOffset));
		} catch (err) {
			console.log(`stall ${scenario}: UNKNOWN: reading ${PG_LOG} failed: ${String(err)}`);
		} finally {
			await reader.end().catch(() => {});
		}
	}
	await row2Watch;
	let msgWait: CaseResult["msgWait"];
	if (MSGWAIT) {
		const file = path.join(msgWaitDir, "notes.jsonl");
		const notes = (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n") : [])
			.filter(line => line.startsWith("{"))
			.map(line => JSON.parse(line) as { due: number; at: number; outcome: string });
		const outcomes: Record<string, number> = {};
		for (const note of notes) outcomes[note.outcome] = (outcomes[note.outcome] ?? 0) + 1;
		const taken = notes.filter(note => ["injected", "woken", "revived"].includes(note.outcome));
		const waits = taken.map(note => note.at - note.due).sort((a, b) => a - b);
		const quantile = (q: number) => waits[Math.min(waits.length - 1, Math.floor(q * waits.length))];
		msgWait = {
			due:
				msgWaitStart !== undefined && msgWaitStop !== undefined
					? Math.ceil((msgWaitStop - msgWaitStart) / MSGWAIT_EVERY_MS)
					: 0,
			answered: notes.length,
			taken: taken.length,
			outcomes,
			p50Ms: quantile(0.5),
			p95Ms: quantile(0.95),
			maxMs: waits.at(-1),
		};
	}
	if (row2) {
		const marker = (suffix: string) => {
			try {
				return Number(fs.readFileSync(`${row2Trigger}.${suffix}`, "utf8"));
			} catch {
				return undefined;
			}
		};
		row2.blockedAt = marker("blocked");
		row2.releasedAt = marker("released");
		const { blockedAt, releasedAt } = row2;
		if (blockedAt !== undefined && releasedAt !== undefined) {
			const times = Object.values(row2.committed);
			const inBlock = times.filter(t => t >= blockedAt && t < releasedAt);
			row2.inBlock = inBlock.length;
			row2.afterBlock = times.filter(t => t >= releasedAt).length;
			row2.inBlockSpanMs = inBlock.length > 0 ? Math.max(...inBlock) - Math.min(...inBlock) : 0;
			row2.nextInBlock = Object.values(row2.nextRequest).filter(t => t >= blockedAt && t < releasedAt).length;
			const inBlockAt = (t: number | undefined) => t !== undefined && t >= blockedAt && t < releasedAt;
			row2.perSub = Object.fromEntries(
				[...row2Tokens.keys()].map(role => [
					role,
					{
						committedAt: row2?.committed[role],
						nextRequestAt: row2?.nextRequest[role],
						committedInBlock: inBlockAt(row2?.committed[role]),
						nextRequestInBlock: inBlockAt(row2?.nextRequest[role]),
					},
				]),
			);
			// The new row-2 criterion: a subagent that committed its tool result inside the block went on with its turn
			// inside the block too. One that committed inside and whose next model request only came after the release
			// waited for main (the credential lookup on main's auth storage).
			row2.nextWaitedForRelease = Object.entries(row2.perSub)
				.filter(([, v]) => v.committedInBlock && !v.nextRequestInBlock)
				.map(([role]) => role);
			// The spacing the span criterion uses: the span of the answers the scripted model actually sent to the
			// subagents whose entries committed inside the block, measured in this run.
			const answersInBlock = Object.entries(row2.perSub)
				.filter(([, v]) => v.committedInBlock)
				.map(([role]) => row2?.answeredAt[role])
				.filter((t): t is number => t !== undefined);
			row2.answerSpanInBlockMs =
				answersInBlock.length > 1 ? Math.max(...answersInBlock) - Math.min(...answersInBlock) : 0;
		}
	}
	// Placements from omp's own log: one debug record per placement ("Subagent run placed", `where`), written by
	// SubagentWorkerPool.place on main. No record is UNKNOWN, which the assertion below reads, not 0.
	const placementRecords = entries.filter(e => e.message === "Subagent run placed");
	const byWhere: Record<string, number> = {};
	for (const e of placementRecords) {
		const where = String(e.where ?? "(none)");
		byWhere[where] = (byWhere[where] ?? 0) + 1;
	}
	const placements = {
		records: placementRecords.length,
		main: byWhere.main ?? 0,
		worker: placementRecords.length - (byWhere.main ?? 0),
		byWhere,
		expected: expectedPlacements(SUBAGENTS, WORKER_THREADS),
	};
	// The freeze checks' log readings: the pool's "cannot cross" line (a) and the yield queue's dropped entries (b).
	// `placements.records === 0` already says the log was unread; these counts are read from the same entries.
	const freeze = {
		cannotCross: entries.filter(e => String(e.message ?? "").includes(CANNOT_CROSS_LINE)).length,
		cleared: entries
			.filter(e => JSON.stringify(e).includes(CLEARED_BEFORE_DISPATCH))
			.map(e => ({
				jobId: e.jobId,
				error: e.error ?? e.message,
				at: at(e),
				beforeTeardown: teardownAt === undefined ? ("UNKNOWN" as const) : at(e) < teardownAt,
			})),
		resultsAtMain: [...resultsAtMain].sort(),
		taskAnsweredAt,
		firstRequestMs,
		resultDelayMs: Object.fromEntries(
			Object.entries(resultAt)
				.filter(([role]) => doneAt[role] !== undefined)
				.map(([role, seenAt]) => [role, seenAt - doneAt[role]]),
		),
		teardownAt,
	};
	let rpcDiag: CaseResult["rpcDiag"];
	if (RPC_DIAG) {
		const lines = fs.existsSync(rpcDiagFile) ? fs.readFileSync(rpcDiagFile, "utf8").split("\n") : [];
		const rows = lines
			.filter(line => line.startsWith("{"))
			.map(
				line =>
					JSON.parse(line) as {
						kind: string;
						name: string;
						link: string;
						tid: number;
						at: number;
						waitMs: number;
					},
			);
		const worker = rows.filter(row => row.tid !== 0);
		// Every function a link exported, by the link pair and the export id: a worker-side `fn#N` call names the
		// function main exported as N on that same link. The link's two sides name it in opposite order
		// ("w1<->main" and "main<->w1"), so the key sorts the two ends.
		const linkKey = (link: string) => link.split("\u2194").sort().join("\u2194");
		const exported = new Map<string, { name: string; site: string; tid: number }>();
		for (const row of rows) {
			const e = row as unknown as {
				kind: string;
				link: string;
				id?: number;
				name: string;
				site?: string;
				tid: number;
			};
			if (e.kind !== "export" || e.id === undefined) continue;
			exported.set(`${linkKey(e.link)}#${e.id}`, { name: e.name, site: e.site ?? "", tid: e.tid });
		}
		const blockedAt = row2?.blockedAt;
		const releasedAt = row2?.releasedAt;
		// Two readings per name, both only when the block's own markers were read:
		// - inBlock: the reply landed inside the block, so main answered this call while it was blocked (nobody on
		//   main's loop had to run for it).
		// - waitedRelease: the call was already waiting when the block ended and its reply landed at the release
		//   (within RPC_DIAG_EDGE_MS): it waited for main. A call that waited for the release cannot be answered
		//   inside the block, so the two never count the same row.
		const blockKnown = blockedAt !== undefined && releasedAt !== undefined;
		const byName: Record<
			string,
			{
				count: number;
				waitP50: number;
				waitMax: number;
				inBlock: number;
				waitedRelease: number;
				links: string[];
				exportName?: string;
				exportSite?: string;
				exportTid?: number;
			}
		> = {};
		const waits = new Map<string, number[]>();
		for (const row of worker) {
			const entry = (byName[row.name] ??= {
				count: 0,
				waitP50: 0,
				waitMax: 0,
				inBlock: 0,
				waitedRelease: 0,
				links: [],
			});
			entry.count++;
			if (!entry.links.includes(row.link)) entry.links.push(row.link);
			const id = /^fn#(\d+)$/.exec(row.name)?.[1];
			if (id !== undefined && entry.exportName === undefined) {
				const found = exported.get(`${linkKey(row.link)}#${id}`);
				if (found) {
					entry.exportName = found.name || "(anonymous)";
					entry.exportSite = found.site;
					entry.exportTid = found.tid;
				}
			}
			entry.waitMax = Math.max(entry.waitMax, Math.round(row.waitMs));
			(waits.get(row.name) ?? waits.set(row.name, []).get(row.name) ?? []).push(row.waitMs);
			if (blockKnown && blockedAt !== undefined && releasedAt !== undefined) {
				if (row.at >= blockedAt && row.at < releasedAt) entry.inBlock++;
				if (
					row.at - row.waitMs < releasedAt - RPC_DIAG_EDGE_MS &&
					row.at >= releasedAt - RPC_DIAG_EDGE_MS &&
					row.at - row.waitMs >= blockedAt - RPC_DIAG_EDGE_MS - 60_000
				) {
					entry.waitedRelease++;
				}
			}
		}
		for (const [name, list] of waits) {
			list.sort((a, b) => a - b);
			byName[name].waitP50 = Math.round(list[Math.floor(list.length / 2)]);
		}
		// A worker's synchronous calls (kind 'sync'): they park the whole worker until main answers. `inTurn` counts
		// the ones whose reply landed between the scripted model's answer to a subagent's first request and that
		// subagent's tool-result commit, so inside that subagent's turn. The turns read are the ones that ran on a
		// worker while main was blocked (their entry committed inside the block); a main-hosted subagent's turn spans
		// the whole block, so its window would swallow every call and name nothing.
		const turns = Object.entries(row2?.perSub ?? {})
			.filter(([, v]) => v.committedInBlock)
			.map(([role, v]) => ({ role, from: row2?.answeredAt[role], to: v.committedAt }))
			.filter((t): t is { role: string; from: number; to: number } => t.from !== undefined && t.to !== undefined);
		const syncByName: Record<
			string,
			{
				count: number;
				waitP50: number;
				waitMax: number;
				inBlock: number;
				waitedRelease: number;
				inTurn: number;
				turnRoles: string[];
				links: string[];
			}
		> = {};
		const syncWaits = new Map<string, number[]>();
		for (const row of worker.filter(r => r.kind === "sync")) {
			const entry = (syncByName[row.name] ??= {
				count: 0,
				waitP50: 0,
				waitMax: 0,
				inBlock: 0,
				waitedRelease: 0,
				inTurn: 0,
				turnRoles: [],
				links: [],
			});
			entry.count++;
			if (!entry.links.includes(row.link)) entry.links.push(row.link);
			entry.waitMax = Math.max(entry.waitMax, Math.round(row.waitMs));
			(syncWaits.get(row.name) ?? syncWaits.set(row.name, []).get(row.name) ?? []).push(row.waitMs);
			if (blockKnown && blockedAt !== undefined && releasedAt !== undefined) {
				if (row.at >= blockedAt && row.at < releasedAt) entry.inBlock++;
				if (row.at - row.waitMs < releasedAt - RPC_DIAG_EDGE_MS && row.at >= releasedAt - RPC_DIAG_EDGE_MS) {
					entry.waitedRelease++;
				}
			}
			for (const turn of turns) {
				if (row.at >= turn.from && row.at <= turn.to) {
					entry.inTurn++;
					if (!entry.turnRoles.includes(turn.role)) entry.turnRoles.push(turn.role);
					break;
				}
			}
		}
		for (const [name, entry] of Object.entries(syncByName)) {
			const list = (syncWaits.get(name) ?? []).slice().sort((a, b) => a - b);
			entry.waitP50 = list.length > 0 ? Math.round(list[Math.floor(list.length / 2)]) : 0;
		}
		rpcDiag = {
			records: rows.length,
			workerRecords: worker.length,
			exports: exported.size,
			blockKnown: blockedAt !== undefined && releasedAt !== undefined,
			turnsKnown: turns.length,
			// The 40 busiest names, and every name with a wait over RPC_DIAG_SLOW_MS however rare it is: a call that
			// waits on main once is the one the row is looking for, and the count order hides it.
			byName: Object.fromEntries(
				Object.entries(byName)
					.sort((a, b) => b[1].count - a[1].count)
					.filter(([, v], index) => index < 40 || v.waitMax > RPC_DIAG_SLOW_MS),
			),
			syncByName,
		};
		if (rows.length === 0) {
			console.log(`stall ${scenario}: UNKNOWN: the RPC diagnostic file ${rpcDiagFile} is absent or empty`);
		}
	}
	const result: CaseResult = {
		row2,
		placements,
		freeze,
		rpcDiag,
		scenario,
		cpus: CPUS,
		cpuMax: cgroupCpuMax(),
		loadProcesses: scenario === "load" ? PER_CPU * cpus.length : 0,
		subRoles: subRequests.size,
		subRequests: [...subRequests.values()].reduce((a, b) => a + b, 0),
		mainFinished,
		logLines: entries.length,
		blocks: blocks.length,
		blockedShareLoad: blockedIn(loadAt(), loadEnd()) / (LOAD_S * 1000),
		blockedShareBase: blockedIn(T0, loadAt()) / (BASE_S * 1000),
		longestBlockMs: blocks.reduce((m, e) => Math.max(m, Number(e.blockedMs ?? 0)), 0),
		p25P03: entries.filter(e => e.sqlstate === "25P03" || /25P03|idle-in-transaction/.test(JSON.stringify(e))).length,
		inlinePlacements: entries.filter(e => String(e.message ?? "").includes("subagent runs inline")).length,
		workerThreadLines: entries.filter(e => "thread" in e).length,
		ompCpuPerMinLoad:
			cpuAtLoad !== undefined && cpuAtLoadEnd !== undefined ? (cpuAtLoadEnd - cpuAtLoad) / (LOAD_S / 60) : undefined,
		blocksOver1s: blocks.filter(e => Number(e.blockedMs ?? 0) >= 1000).length,
		daemonsEnded,
		ext: EXT,
		envoyRegistered,
		knobs: { PER_CPU, NCPU, SUBAGENTS, FIRST_MS, JITTER_MS, DELTAS, DELTA_MS },
		serverLogRecords: p25?.records ?? 0,
		p25ByClass: p25?.byApp["omp-session-store"] ?? {},
		p25OtherApps: Object.fromEntries(
			Object.entries(p25?.byApp ?? {}).filter(([app]) => app !== "omp-session-store" && app !== "stall-control"),
		),
		controlCounted: p25?.byApp["stall-control"] ?? {},
		msgWait,
	};
	console.log(`STALL-RESULT ${JSON.stringify(result)}`);
	fs.rmSync(root, { recursive: true, force: true });
	return result;
}

describe.skipIf(!ENABLED)(`stall check: ${SUBAGENTS} SQL subagents beside a CPU load`, () => {
	afterAll(() => {
		const rows = results.map(
			r =>
				`| ${r.scenario} | ${(100 * r.blockedShareLoad).toFixed(0)}% | ${(100 * r.blockedShareBase).toFixed(0)}% | ${(r.longestBlockMs / 1000).toFixed(1)} s | ${r.p25P03} | ${r.placements.records === 0 ? "UNKNOWN" : `${r.placements.main}/${r.placements.records}`} | ${r.placements.records === 0 ? "UNKNOWN" : r.placements.worker} | ${r.ompCpuPerMinLoad?.toFixed(1) ?? "?"} s | ${r.subRoles}/${r.subRequests} | ${r.cpus} (${r.cpuMax}) |`,
		);
		console.log(
			[
				// The inline and worker columns are placements, from the pool's own per-placement record
				// ("Subagent run placed", `where`; src/thread/subagent-worker.ts), not log lines with a `thread` field:
				// a run with every subagent forced onto main still forwards worker log lines.
				"| case | main loop blocked (load window) | blocked (base) | longest block | 25P03 | runs placed on main | runs placed on a worker | omp CPU/min (load) | subagents/requests | CPUs (cpu.max) |",
				"|---|---|---|---|---|---|---|---|---|---|",
				...rows,
				...results.map(r =>
					r.msgWait
						? `Message wait (in-process IRC bus, ${r.scenario}): ${r.msgWait.taken}/${r.msgWait.due} notes taken; p50 ${r.msgWait.p50Ms} ms, p95 ${r.msgWait.p95Ms} ms, max ${r.msgWait.maxMs} ms.`
						: `Message wait (${r.scenario}): not measured (OMP_TEST_STALL_MSGWAIT unset).`,
				),
			].join("\n"),
		);
	});

	for (const scenario of CASES) {
		test(
			scenario,
			async () => {
				armedExpectations.length = 0;
				const result = await runCase(scenario);
				results.push(result);
				// The instrument saw something: every subagent ran, and omp wrote its log.
				expect(result.subRoles).toBe(SUBAGENTS);
				expect(result.logLines).toBeGreaterThan(0);
				// The message-wait instrument saw something: at least one note taken by the main session.
				if (MSGWAIT && !result.msgWait?.taken) {
					throw new Error(`UNKNOWN: no message-wait note was taken: ${JSON.stringify(result.msgWait)}`);
				}
				// The 25P03 class count can see a stall: the planted transaction reads exactly once, as a fence.
				expect(result.serverLogRecords).toBeGreaterThan(0);
				expect(result.controlCounted).toEqual({ fence: 1 });
				// OMP_TEST_STALL_EXPECT_WORKERS=1 (row 1 on PostgreSQL): the pool placed every SQL subagent where its own
				// rule puts it, and none inline on main. The count is of placements, from the pool's own debug record
				// ("Subagent run placed"), not of log lines that carry a `thread` field: a run with all 12 subagents
				// forced onto main still forwards worker log lines (run 20261229T074044Z-04c9d40a-3233 read
				// workerThreadLines 2 with 12 main placements), so that reading cannot fail here.
				// The pool's rule (src/thread/subagent-worker.ts): `#select` places a run on the main thread while the
				// runs in flight stay under SUBAGENT_WORKER_THRESHOLD (9) — `allowedSubagentWorkers` gives 0 worker
				// slots there — so the first 8 of a concurrent batch go to main, the 9th opens the one slot that
				// [9,18) allows, and every later one goes to that worker (ties go to the worker over main).
				if (process.env.OMP_TEST_STALL_EXPECT_WORKERS === "1") {
					armExpectation("WORKERS");
					expect(result.inlinePlacements).toBe(0);
					if (result.placements.records === 0) {
						throw new Error("UNKNOWN: omp's log holds no 'Subagent run placed' record, so no placement was read");
					}
					const expected = result.placements.expected;
					expect({
						records: result.placements.records,
						main: result.placements.main,
						worker: result.placements.worker,
					}).toEqual({ records: SUBAGENTS, main: expected.main, worker: expected.worker });
				}
				// Row 2: main was blocked once (its own markers, the block length apart); worker-hosted subagents'
				// tool-result entries were committed inside the block, one turn after another, and a main-hosted one's
				// after it (the control). A block that never began, or a tool result never seen, is UNKNOWN, not a pass.
				if (process.env.OMP_TEST_STALL_EXPECT_ROW2 === "1") {
					armExpectation("ROW2");
					const r2 = result.row2;
					if (r2?.blockedAt === undefined || r2.releasedAt === undefined) {
						throw new Error("UNKNOWN: row 2's block never began; the extension did not run on main");
					}
					const seen = Object.keys(r2.committed).length;
					if (r2.arrived < SUBAGENTS || seen < SUBAGENTS) {
						throw new Error(
							`UNKNOWN: row 2 saw ${r2.arrived} first requests and ${seen} tool results of ${SUBAGENTS} subagents`,
						);
					}
					const length = r2.releasedAt - r2.blockedAt;
					expect(length).toBeGreaterThanOrEqual(ROW2_BLOCK_MS - 200);
					expect(length).toBeLessThan(ROW2_BLOCK_MS + 1_000);
					// The criteria. Three are round 4's, read harder:
					// - committedInBlock: a majority of the runs the pool placed on a worker committed their
					//   tool-result entry inside the block, not "at least one". A main-placed run cannot commit
					//   there (main is blocked; that is the control below), so the bound is over the worker-placed
					//   runs the pool's own records name, never over SUBAGENTS.
					// - committedAfterBlock: a main-placed run's entry landed after the release (the control).
					// - laterTurnInBlock: the in-block entries are spread at least half as wide as the answers the
					//   scripted model actually sent those same subagents (measured in this run), so more than one
					//   turn ran there. The ROW2_STAGGER_MS knob is not used as the criterion.
					// And the new one:
					// - nextRequestWaitedForRelease: no subagent that committed inside the block had to wait for the
					//   release to send its next model request.
					if (result.placements.records === 0) {
						throw new Error("UNKNOWN: omp's log holds no 'Subagent run placed' record; placement unread");
					}
					const workerRuns = result.placements.worker;
					if (workerRuns === 0) {
						throw new Error(
							`UNKNOWN: the pool placed no run on a worker (${JSON.stringify(result.placements)}), so no entry could commit inside the block`,
						);
					}
					// A majority of EVERY subagent's entry committed inside the block. A run the pool placed on main
					// cannot commit there, so the row needs a shape whose placements are mostly on workers
					// (OMP_TEST_STALL_SUBAGENTS=30 with OMP_TEST_STALL_WORKER_THREADS=2 gives 10 on main and 20 on
					// workers; the 12-subagent shape gives 8 on main and 4 on workers and cannot reach the majority).
					const needed = Math.floor(SUBAGENTS / 2) + 1;
					const answerSpan = r2.answerSpanInBlockMs ?? 0;
					const reading = `inBlock ${r2.inBlock} of ${SUBAGENTS} subagents, ${workerRuns} worker-placed (need ${needed}), afterBlock ${r2.afterBlock}, span ${r2.inBlockSpanMs} ms of the ${answerSpan} ms the model's own answers spanned`;
					expect({
						committedInBlock: (r2.inBlock ?? 0) >= needed,
						committedAfterBlock: (r2.afterBlock ?? 0) > 0,
						laterTurnInBlock:
							answerSpan > 0
								? (r2.inBlockSpanMs ?? 0) >= answerSpan / 2
								: "UNKNOWN: the model's answers to the in-block subagents spanned no time",
						nextRequestWaitedForRelease: r2.nextWaitedForRelease ?? ["UNKNOWN: the block was never read"],
						reading,
					}).toEqual({
						committedInBlock: true,
						committedAfterBlock: true,
						laterTurnInBlock: true,
						nextRequestWaitedForRelease: [],
						reading,
					});
				}
				// The write classes of the production reading (append, fence, delete parts, insert ids) read 0.
				if (process.env.OMP_TEST_STALL_EXPECT_NO_WRITE_25P03 === "1") {
					armExpectation("NO_WRITE_25P03");
					const writes = ["append", "fence", "delete parts", "insert ids"].map(k => result.p25ByClass[k] ?? 0);
					expect(writes).toEqual([0, 0, 0, 0]);
				}
				// The freeze checks (a field reading: main blocked 91% of 108 minutes with about 21 SQL subagents live):
				// (a) no run stays on main because the session store cannot reach a worker; (b) no finished result is
				// dropped from main's yield queue before dispatch, and every subagent's result reaches main's model
				// within RESULT_DELAY_BOUND_MS of its last answer;
				// (c) every subagent sends its first model request within FIRST_REQUEST_BOUND_MS of the model's answer
				// to main's `task` call. A reading that saw nothing is UNKNOWN, not a pass.
				if (FREEZE) {
					armExpectation("FREEZE");
					const f = result.freeze;
					// The pool writes a placement record per run it places, and the "cannot cross" line for a run it keeps
					// on main: a tree that keeps every run on main writes no placement record at all, so neither reading
					// alone says the log was read. Both empty is UNKNOWN.
					if (result.placements.records === 0 && f.cannotCross === 0) {
						throw new Error(
							"UNKNOWN: omp's log holds neither a 'Subagent run placed' record nor a 'cannot cross' line",
						);
					}
					if (f.taskAnsweredAt === undefined) {
						throw new Error("UNKNOWN: the scripted model never answered main's task call");
					}
					if (f.resultsAtMain.length === 0 && f.cleared.length === 0) {
						throw new Error("UNKNOWN: no subagent's finished result reached main's model, and none was dropped");
					}
					const roles = Array.from({ length: SUBAGENTS }, (_, i) => `sub${String(i + 1).padStart(2, "0")}`);
					const firstRequestOverBound = roles
						.filter(role => !(role in f.firstRequestMs) || f.firstRequestMs[role] > FIRST_REQUEST_BOUND_MS)
						.map(role => `${role}: ${role in f.firstRequestMs ? f.firstRequestMs[role] : "never"}`);
					const resultOverBound = roles
						.filter(role => !(role in f.resultDelayMs) || f.resultDelayMs[role] > RESULT_DELAY_BOUND_MS)
						.map(role => `${role}: ${role in f.resultDelayMs ? f.resultDelayMs[role] : "never"}`);
					const slowest = Math.max(...Object.values(f.firstRequestMs));
					const slowestResult = Math.max(...Object.values(f.resultDelayMs));
					const reading = `slowest first request ${slowest} ms after the task call (bound ${FIRST_REQUEST_BOUND_MS} ms); slowest result ${slowestResult} ms after its last answer (bound ${RESULT_DELAY_BOUND_MS} ms); results at main: ${f.resultsAtMain.join(" ")}`;
					expect({
						cannotCrossLines: f.cannotCross,
						clearedBeforeDispatch: f.cleared,
						resultsReachedMain: f.resultsAtMain.length,
						resultOverBound,
						firstRequestOverBound,
						reading,
					}).toEqual({
						cannotCrossLines: 0,
						clearedBeforeDispatch: [],
						resultsReachedMain: SUBAGENTS,
						resultOverBound: [],
						firstRequestOverBound: [],
						reading,
					});
				}
				// Every EXPECT_ block the environment asked for ran in THIS case and said so ("STALL-EXPECT <name>
				// armed"). A block that did not arm is UNKNOWN, named with its checks, and fails the file: a skipped
				// check is never a pass.
				const armed = new Set(armedExpectations);
				const unarmed = Object.entries(EXPECT_ENVS)
					.filter(([key, name]) => process.env[name] === "1" && !armed.has(key))
					.map(([key, name]) => `${key} (${name}=1: ${EXPECT_CHECKS[key]})`);
				if (unarmed.length > 0) {
					throw new Error(`UNKNOWN: case ${scenario} did not arm ${unarmed.join("; ")}`);
				}
			},
			CASE_TIMEOUT_MS,
		);
	}
});
