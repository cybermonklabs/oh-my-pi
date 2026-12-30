/**
 * Child process for test/task/finished-subagent-heap.test.ts. One root `AgentSession` with the `task` tool, its
 * model the test's Anthropic Messages stub (`argv[3]`, a models.yml), runs one prompt per batch (`argv[4]`, sizes
 * such as `20,60`); the stub answers each prompt with one batched task call of that many subagents. Every subagent
 * runs its turn as a background job (async execution is on, as by default), finishes, and parks through the idle
 * TTL `argv[5]` (the lifecycle's own timer, as in production), or stays idle when the scenario is `live` (see
 * {@link scenario}). After each batch, once every subagent so far is finished, no job runs and no delivery is
 * queued, it waits for them to park (at most {@link PARK_WAIT_MS} past the idle TTL), for the settled job rows to
 * be evicted, and reads the JS heap after forced collections. Each reading also counts the subagents not parked.
 * Prints one JSON line with every reading; when a spawn was lost (see {@link waitForFinished}), one JSON line that
 * names it instead, and exits with {@link LOST_SPAWN_EXIT}.
 */
import { heapStats } from "bun:jsc";
import { readdirSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { getCacheWarmingDelayMs } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import * as natives from "@oh-my-pi/pi-natives";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { inspectedResult } from "../helpers/job-result";
import type { ThreadCensus } from "./finished-subagent-heap-threads";

const [root, modelsPath, batchesArg, ttlArg, spawnArg] = process.argv.slice(2);
const batches = (batchesArg ?? "").split(",").map(Number);
const idleTtlMs = Number(ttlArg);
/** `0`: the stub answers each prompt with text and no task call, so no subagent starts (a control). */
const spawns = spawnArg !== "0";
/**
 * `OMP_TEST_FINISHED_SUBAGENT_SCENARIO`, what each batch's subagents go through before the reading:
 * - `parked`: finish and park (the control).
 * - `live`: finish and stay idle, never parked (the test passes the default idle TTL, which outlasts it).
 * - `reads`: finish and park, then the parent reads `history://<id>` and `agent://<id>` of each.
 * - `messages`: finish and park, then the parent messages each (`write agent://<id>`), which revives it for one
 *   more turn, and it parks again.
 * - `cooldown`: finish and park; then the model cools for {@link COOLDOWN_MS} (past `retry.maxDelayMs`, which these
 *   scenarios set to 1 s), each gets a message from the parent (its wake turn ends on a route stop, no request sent)
 *   and a second one after that stop; once every subagent parked again, while the IRC bus holds what each stop
 *   handed back (its timer armed for the cooldown's end), the batch's held reading ({@link heldHeap}); then the
 *   cooldown ends by its time, as a rate limit's does (nothing clears it), and the IRC bus's timer delivers what it
 *   held. The stub counts every request that lands before that end.
 * - `cooldown-peer` (default, the failing row): as `cooldown`, but the batch's first subagent sends both messages
 *   to each other subagent of the batch at once (a peer's messages, not the parent's), so the second reaches each
 *   while the wake turn the first started runs.
 * - `cooldown-together`: as `cooldown`, the parent sending both messages at once.
 * - `cooldown-peer-serial`: as `cooldown`, the batch's first subagent sending the messages.
 * - `warm`: `providers.cacheWarming: idle` (the production default; the other scenarios set it off). The stub's
 *   model declares a short prompt-cache lifetime, so the parent's warm requests go out every few seconds.
 * - `warm-ttl`: as `warm` with the default idle TTL (7 minutes) and a 5-minute cache lifetime, so a warm request
 *   lands inside each subagent's idle window. The probe counts the unparked subagents at the idle TTL plus a
 *   margin, and reads at the idle TTL plus the warm interval plus that margin.
 * - `compaction`: `compaction.enabled` with the `soft` method; the stub's model has a small context window, so
 *   each subagent's conversation compacts several times while it runs.
 * - `compaction-message`: as `compaction`; after each batch finishes, each subagent is compacted by hand while the
 *   stub holds the summary request, and the parent messages it meanwhile, so its wake waits on the compaction.
 * - `revived`: finish and park; then {@link REVIVE_CYCLES} times, the parent sends each an IRC message, which
 *   revives it for one turn, and it finishes and parks again.
 * - `park-rss`: finish and stay live (the default idle TTL outlasts it); the probe then takes the heap and
 *   `RssAnon` after forced collections, parks every subagent of the batch by hand, takes them again at once, and
 *   then the reading (after forced collections): what parking frees in the heap and in the resident set.
 */
const scenario = Bun.env.OMP_TEST_FINISHED_SUBAGENT_SCENARIO ?? "cooldown-peer";
/** In `revived`: how many times each subagent is revived by a message and parks again before the reading. */
const REVIVE_CYCLES = Number(Bun.env.OMP_TEST_FINISHED_SUBAGENT_REVIVE_CYCLES ?? 3);
/**
 * `OMP_TEST_FINISHED_SUBAGENT_ISOLATED=1`: every subagent runs isolated (the stub asks `isolated: true`, as production's
 * `task.isolation.enabled: true` allows), in an `rcopy` checkout of the git repository the probe makes its cwd.
 */
const isolated = Bun.env.OMP_TEST_FINISHED_SUBAGENT_ISOLATED === "1";
/**
 * `OMP_TEST_FINISHED_SUBAGENT_DIRTY_BYTES`: with `isolated`, the parent checkout carries about that many bytes of
 * uncommitted change (to its README.md), as a working tree in use does, so every isolated run's baseline holds them.
 */
const dirtyBytes = Number(Bun.env.OMP_TEST_FINISHED_SUBAGENT_DIRTY_BYTES ?? 0);
/**
 * `OMP_TEST_FINISHED_SUBAGENT_DISCOVERY=1`: extension discovery on, as in production, so the root loads the user
 * extensions the test put in the agent dir (`extensions/`); off by default.
 */
const discovery = Bun.env.OMP_TEST_FINISHED_SUBAGENT_DISCOVERY === "1";
/**
 * `OMP_TEST_FINISHED_SUBAGENT_TRIM=1`: each reading is also taken after a full trim of the native heap (see
 * {@link trimmedReading}), as `trimmed`.
 */
const TRIM = Bun.env.OMP_TEST_FINISHED_SUBAGENT_TRIM === "1";
/**
 * `OMP_TEST_FINISHED_SUBAGENT_CENSUS=1`: a worker thread names the threads each batch starts (`batchThreadCensus`,
 * see finished-subagent-heap-threads.ts).
 */
const CENSUS = Bun.env.OMP_TEST_FINISHED_SUBAGENT_CENSUS === "1";
/** Where the test's marker extension keeps its counts and a WeakRef to the marker each evaluation of it made. */
const MARKER_STATE = Symbol.for("omp.test.finished-subagent-heap-marker");
/** The class of the 1 MiB marker each evaluation of the marker extension's module holds in its scope. */
const MARKER_CLASS = "FinishedSubagentHeapMarker";
interface MarkerState {
	/** Evaluations of the marker extension's module. */
	evaluations: number;
	/** Calls of its factory: one per session it was bound to. */
	bindings: number;
	/** The distinct cwds its `session_start` handler saw. */
	cwds: Set<string>;
	markers: WeakRef<object>[];
}
const SCENARIOS = [
	"parked",
	"live",
	"reads",
	"messages",
	"cooldown",
	"cooldown-peer",
	"cooldown-together",
	"cooldown-peer-serial",
	"warm",
	"warm-ttl",
	"compaction",
	"compaction-message",
	"revived",
	"park-rss",
];
if (!SCENARIOS.includes(scenario)) throw new Error(`unknown scenario: ${scenario}`);
const cooling = scenario.startsWith("cooldown");
const warming = scenario === "warm" || scenario === "warm-ttl";
const compacting = scenario === "compaction" || scenario === "compaction-message";
if (
	!root ||
	!modelsPath ||
	batches.length < 2 ||
	!batches.every(size => Number.isInteger(size) && size > 0) ||
	!(idleTtlMs > 0)
) {
	throw new Error(
		"usage: finished-subagent-heap-probe.ts <root> <models.yml> <batch sizes, a,b,...> <idle TTL ms> [0]",
	);
}
/** In every prompt of the parent and in nothing a subagent sees; the stub tells the parent's requests by it. */
const PARENT_MARK = "FINISHED-SUBAGENT-HEAP-PARENT";
/** How long one batch may take to run and finish. */
const BATCH_DEADLINE_MS = 600_000;
/**
 * How long fewer subagents than the prompts asked for may sit finished, with no job running, no delivery queued and
 * the parent idle, before the missing ones count as lost: nothing left runs that could start them.
 */
const LOST_SPAWN_QUIET_MS = 30_000;
/** The probe's exit status when a spawn was lost; the test reads such a run as UNKNOWN. */
const LOST_SPAWN_EXIT = 3;
/** How long past the idle TTL a reading waits for every subagent to park before it reads anyway. */
const PARK_WAIT_MS = 60_000;
/** How long a reading waits for the settled job rows to be evicted (30 s after their result was consumed). */
const JOB_EVICTION_DEADLINE_MS = 90_000;
/** Shortest time each reading polls for the heap to stop falling; see {@link settledHeap}. */
const SETTLE_MS = 2_000;
/** How long past {@link SETTLE_MS} a reading waits for every observed subagent session to be collected. */
const RELEASE_DEADLINE_MS = 15_000;
interface HeapReading {
	/** Subagents started so far, all finished when the reading is taken. */
	subagents: number;
	/** The smallest `heapStats().heapSize` over the settle window. */
	heapSize: number;
	extraMemorySize: number;
	objectCount: number;
	/** `process.memoryUsage()` at the same time: heapUsed (JSC) and the whole process's resident set. */
	heapUsed: number;
	rss: number;
	Map: number;
	Function: number;
	Promise: number;
	AbortSignal: number;
	/** Subagent sessions observed while live that were still reachable at the reading. */
	liveSubagentSessions: number;
	/** Background job rows the job manager still held at the reading. */
	jobRows: number;
	/** The smallest transcript file of the subagents so far: what each one's conversation weighs on disk. */
	minSubagentTranscriptBytes: number;
	/** Subagents not parked at the reading (all parked except in `live`, or when something kept one live). */
	unparked: number;
	/** In `warm-ttl`: subagents not parked at the idle TTL plus {@link PARK_WAIT_MS}, before the warm interval. */
	unparkedEarly?: number;
	/** Subagents by registry status at the reading. */
	statuses: Record<string, number>;
	/** Unparked subagents whose live session says it still owes IRC turns (`ircWakesPending`). */
	ircWakesPending: number;
	/** Up to five unparked subagents: `id:status:ircWakesPending`. */
	unparkedSample: string[];
	/** `RssAnon` of /proc/self/status at the reading, in bytes; null when that file has none (UNKNOWN). */
	rssAnon: number | null;
	/** In `park-rss`: the batch finished and live after forced collections, then parked before any collection. */
	parkRss?: { live: MemoryPoint; parkedBeforeCollection: MemoryPoint };
	/**
	 * With {@link TRIM}: `RssAnon` once the natives' trim ran after the reading, and the trimmer's `malloc_trim` calls
	 * that returned in the meantime and those that gave memory back (see {@link trimmedReading}; null when the natives
	 * addon cannot count them: UNKNOWN).
	 */
	trimmed?: { rssAnon: number | null; trims: number | null; releasing: number | null };
	/**
	 * The test's marker extension (null when the test put none in the agent dir): its 1 MiB markers still reachable
	 * (each module evaluation makes one), the evaluations, factory calls and distinct `session_start` cwds so far.
	 */
	marker: { live: number; evaluations: number; bindings: number; cwds: number } | null;
	/** In the cooldown scenarios: the reading taken while the bus holds what the batch's stops handed back. */
	held?: HeldReading;
}

/**
 * The cooldown scenarios' second reading of a batch ({@link heldHeap}): every subagent parked, while the IRC bus still
 * holds the messages each wake turn's route stop handed back, its timer armed for the cooldown's end.
 */
interface HeldReading {
	/** Subagents started so far, as {@link HeapReading.subagents}. */
	subagents: number;
	/** The smallest `heapStats().heapSize` over the settle window. */
	heapSize: number;
	/** Subagent sessions observed while live that were still reachable at the reading. */
	liveSubagentSessions: number;
	/** The messaged subagents the bus held messages for at the reading's end; all of them, or the probe threw. */
	heldFor: number;
	/** How long before the cooldown's end the reading ended, in ms. */
	msLeft: number;
}

interface MemoryPoint {
	heapSize: number;
	rssAnon: number | null;
}

/**
 * The natives addon's idle trimmer's counts (crates/pi-natives/src/memory.rs): its `malloc_trim` calls that returned,
 * and those that returned 1, glibc's report that pages went back to the OS. Null when the addon has no such export
 * (UNKNOWN).
 */
function heapTrimCount(): { trims: number; releasing: number } | null {
	try {
		return natives.readHeapTrimCount();
	} catch {
		// An addon built before the export: `readHeapTrimCount` is missing (imported by namespace, so the probe still
		// loads) or throws.
		return null;
	}
}

/** How long {@link trimmedReading} waits after its counted job: past the natives trimmer's 5 s quiet period. */
const NATIVE_TRIM_WAIT_MS = 6_500;

/**
 * `RssAnon` after a full trim: the natives addon trims glibc (`malloc_trim(0)`, every arena) once its quiet period
 * passes after the last counted job, so one counted job and a wait past that period leave in glibc's arenas only
 * what is in use or what a trim cannot return. The trimmer's own counts before and after witness the trim itself:
 * a thread that only woke moves neither count, and a `malloc_trim` that gives nothing back moves only `trims`.
 */
async function trimmedReading(): Promise<NonNullable<HeapReading["trimmed"]>> {
	const before = heapTrimCount();
	await natives.htmlToMarkdown("<p>trim</p>");
	await Bun.sleep(NATIVE_TRIM_WAIT_MS);
	const after = heapTrimCount();
	return {
		rssAnon: rssAnon(),
		trims: before && after ? after.trims - before.trims : null,
		releasing: before && after ? after.releasing - before.releasing : null,
	};
}

/** This process's anonymous resident memory (`RssAnon`), in bytes; null when /proc/self/status has none. */
function rssAnon(): number | null {
	const match = /^RssAnon:\s+(\d+) kB$/m.exec(readFileSync("/proc/self/status", "utf8"));
	return match ? Number(match[1]) * 1024 : null;
}

const cwd = path.join(root, "home", "work");
await fs.mkdir(cwd, { recursive: true });
if (isolated) {
	// Isolation needs the cwd in a git repository; one commit gives the checkouts a base.
	const git = (...args: string[]) => {
		const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
		if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
	};
	git("init", "-q");
	await Bun.write(path.join(cwd, "README.md"), "The finished-subagent heap probe's repository.\n");
	git("add", "README.md");
	git("-c", "user.email=probe@example.invalid", "-c", "user.name=probe", "commit", "-q", "-m", "seed");
	if (dirtyBytes > 0) {
		const line = "an uncommitted line of the parent checkout\n";
		await Bun.write(
			path.join(cwd, "README.md"),
			`The finished-subagent heap probe's repository.\n${line.repeat(Math.ceil(dirtyBytes / line.length))}`,
		);
	}
}

const authStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(authStorage, modelsPath);
await modelRegistry.refresh();
const model = modelRegistry.find("stub", "stub-model");
if (!model) throw new Error(`models.yml at ${modelsPath} gave no stub/stub-model`);
/** The parent's warm interval, from the warmer's own schedule for the stub model's short cache lifetime. */
const warmIntervalMs =
	model.promptCache?.short === undefined ? undefined : getCacheWarmingDelayMs(model.promptCache.short * 1000);
if (warming && warmIntervalMs === undefined) throw new Error("the stub model declares no short cache lifetime");
const settings = Settings.isolated({
	"task.agentIdleTtlMs": idleTtlMs,
	// The SDK host has no worker entry, so subagents run on this thread either way; say so.
	"task.workerThreads": 0,
	"compaction.enabled": compacting,
	...(compacting ? { "compaction.methodOrder": ["soft"] } : {}),
	"retry.enabled": false,
	// A run that meets a cooldown longer than this ends on a route stop, as it does past the 30-minute default.
	...(cooling ? { "retry.maxDelayMs": 1_000 } : {}),
	// The stub answers a warm request (max_tokens 1) with one short text; the other scenarios send none.
	"providers.cacheWarming": warming ? "idle" : "off",
	"todo.enabled": false,
	"todo.reminders": false,
	"advisor.enabled": false,
	"marketplace.autoUpdate": "off",
	...(isolated
		? { "task.isolation.enabled": true, "isolation.backend": "rcopy", "task.isolation.merge": "patch" }
		: {}),
	modelRoles: { default: "stub/stub-model" },
});
const { session, extensionsResult } = await createAgentSession({
	cwd,
	authStorage,
	modelRegistry,
	model,
	sessionManager: SessionManager.create(cwd, path.join(root, "sessions")),
	settings,
	toolNames: ["task", "read", "bash", "write"],
	disableExtensionDiscovery: !discovery,
	skills: [],
	contextFiles: [],
	promptTemplates: [],
	rules: [],
	enableMCP: false,
	enableLsp: false,
});
/** What the root loaded of the agent dir's extensions, and what it failed to load, by file name. */
const rootExtensions = {
	loaded: extensionsResult.extensions.map(extension => path.basename(extension.path)),
	failed: extensionsResult.errors.map(({ path: file, error }) => `${path.basename(file)}: ${error}`),
};
// As main.ts installs it: a parked subagent revives from its transcript.
AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
	createPersistedSubagentReviverFactory({ session, authStorage, modelRegistry, settings, enableLsp: false }),
	() => idleTtlMs,
);
const rootJobs = session.asyncJobManager;
if (!rootJobs) throw new Error("the root session has no async job manager");
const jobs = rootJobs;

/** Tells the stub (its control path on the models.yml base URL) to count requests as cooling, or to hold summaries. */
async function stubControl(query: string): Promise<void> {
	const response = await fetch(`${model!.baseUrl}/control?${query}`);
	if (!response.ok) throw new Error(`stub control ${query}: ${response.status}`);
}

/** WeakRefs to each subagent session seen live, a revived one's too; each session is observed once. */
const observed: WeakRef<object>[] = [];
const seen = new WeakSet<object>();

function subagentRefs(): AgentRef[] {
	return AgentRegistry.global()
		.list()
		.filter(ref => ref.kind === "sub");
}

/**
 * The extension files each observed subagent session loaded, by file name, one entry a session in the order they were
 * observed. A factory that throws in a session leaves its extension out of that session's list.
 */
const subagentExtensions: string[][] = [];

/** Observes `session` unless it was observed before: a WeakRef to it, and the extension files it loaded. */
function observeSession(session: object): void {
	if (seen.has(session)) return;
	seen.add(session);
	observed.push(new WeakRef(session));
	const runner = (session as unknown as AgentSession).extensionRunner;
	subagentExtensions.push((runner?.getExtensionPaths() ?? []).map(file => path.basename(file)));
}

/** Observes each live subagent session not yet observed; kept out of the callers' frames. */
function observeLiveSessions(): void {
	for (const ref of subagentRefs()) if (ref.session) observeSession(ref.session);
}

// Each subagent session also as the registry gets it: the polls run only inside the probe's waits, and a session that
// started and parked outside them was never polled.
AgentRegistry.global().onChange(event => {
	if (event.ref.kind === "sub" && event.ref.session) observeSession(event.ref.session);
});

/** Whether no subagent is mid-turn: each wake turn a message started has ended. */
function noSubagentRunning(): boolean {
	return subagentRefs().every(ref => ref.status !== "running");
}

/**
 * Polls until `expected` subagents exist and every one is finished (idle or parked), no background job runs, no
 * delivery is queued or being delivered, and the parent is idle; observes each subagent's live session on the way.
 * When fewer exist and all the rest holds for {@link LOST_SPAWN_QUIET_MS}, a spawn was lost: the probe names it and
 * exits ({@link exitLostSpawn}).
 */
async function waitForFinished(expected: number): Promise<void> {
	const deadline = Date.now() + BATCH_DEADLINE_MS;
	let quietSince: number | undefined;
	for (;;) {
		observeLiveSessions();
		const subs = subagentRefs();
		if (subs.length > expected) {
			throw new Error(`${subs.length} subagents started, more than the ${expected} the prompts asked for`);
		}
		const delivery = jobs.getDeliveryState();
		const quiet =
			subs.every(ref => ref.status === "idle" || ref.status === "parked") &&
			jobs.getRunningJobs().length === 0 &&
			delivery.queued === 0 &&
			!delivery.delivering &&
			!session.isStreaming;
		if (quiet && subs.length === expected) return;
		quietSince = quiet ? (quietSince ?? Date.now()) : undefined;
		if (quietSince !== undefined && Date.now() - quietSince >= LOST_SPAWN_QUIET_MS) {
			await exitLostSpawn(expected, subs);
		}
		if (Date.now() > deadline) {
			const states = subs.map(ref => `${ref.id}:${ref.status}`).join(" ");
			throw new Error(
				`batch not finished within ${BATCH_DEADLINE_MS} ms: ${subs.length}/${expected} subagents (${states}), ` +
					`${jobs.getRunningJobs().length} jobs running, ${delivery.queued} deliveries queued, streaming ${session.isStreaming}`,
			);
		}
		await Bun.sleep(20);
	}
}

/** The bus on this thread, which every subagent's messages go through (`task.workerThreads: 0`). */
function bus(): IrcBus {
	const installed = IrcBus.global();
	if (!(installed instanceof IrcBus)) throw new Error("the IRC bus on this thread is a worker's proxy");
	return installed;
}

/**
 * Ends the probe on a lost spawn: prints, as one JSON line, the subagents the prompts asked for that never started,
 * and the jobs that did not complete or belong to one of them, and exits with {@link LOST_SPAWN_EXIT}. Readings over
 * fewer subagents than the batches name would measure something else.
 */
async function exitLostSpawn(expected: number, subs: readonly AgentRef[]): Promise<never> {
	const present = new Set(subs.map(ref => ref.id));
	// The stub names the subagents Sub0001 on, in the order the prompts ask for them.
	const missing = Array.from({ length: expected }, (_, index) => `Sub${String(index + 1).padStart(4, "0")}`).filter(
		id => !present.has(id),
	);
	const missingJobs = jobs
		.getAllJobs()
		.filter(job => job.status !== "completed" || (job.agentId !== undefined && missing.includes(job.agentId)))
		.map(job => ({
			id: job.id,
			agentId: job.agentId,
			status: job.status,
			errorText: inspectedResult(jobs, job)?.error?.slice(0, 1_000),
			resultText: inspectedResult(jobs, job)?.text?.slice(0, 1_000),
		}));
	const lostSpawn = { expected, started: subs.length, missing, jobs: missingJobs, quietMs: LOST_SPAWN_QUIET_MS };
	await Bun.write(Bun.stdout, `${JSON.stringify({ lostSpawn })}\n`);
	process.exit(LOST_SPAWN_EXIT);
}

/**
 * Polls until every subagent is settled (parked with its session let go, or idle in `live`) and no message waits to
 * reach one (a delivery reviving a parked one, or one the bus holds for later), or `waitMs` passed; returns how many
 * subagents are not settled.
 */
async function waitForPark(waitMs: number): Promise<number> {
	const deadline = Date.now() + waitMs;
	for (;;) {
		observeLiveSessions();
		const unsettled = subagentRefs().filter(ref =>
			scenario === "live" ? ref.status !== "idle" : ref.status !== "parked" || ref.session !== null,
		).length;
		if ((unsettled === 0 && !bus().hasPendingDeliveries()) || Date.now() > deadline) return unsettled;
		await Bun.sleep(50);
	}
}

/** Polls until `done` holds or {@link BATCH_DEADLINE_MS} passed; throws then, naming `what`. */
async function waitUntil(what: string, done: () => boolean): Promise<void> {
	const deadline = Date.now() + BATCH_DEADLINE_MS;
	while (!done()) {
		observeLiveSessions();
		if (Date.now() > deadline) throw new Error(`${what} did not happen within ${BATCH_DEADLINE_MS} ms`);
		await Bun.sleep(20);
	}
}

/** Polls until the job manager holds no job row, at most {@link JOB_EVICTION_DEADLINE_MS}. */
async function waitForJobEviction(): Promise<void> {
	const deadline = Date.now() + JOB_EVICTION_DEADLINE_MS;
	while (jobs.getAllJobs().length > 0 && Date.now() < deadline) await Bun.sleep(250);
}

/** Polls until each of `ids` has been seen awake (not parked) since the call, as a message revives it. */
async function waitForRevival(ids: readonly string[]): Promise<void> {
	const deadline = Date.now() + BATCH_DEADLINE_MS;
	const waiting = new Set(ids);
	while (waiting.size > 0) {
		observeLiveSessions();
		for (const ref of subagentRefs()) if (waiting.has(ref.id) && ref.status !== "parked") waiting.delete(ref.id);
		if (Date.now() > deadline) {
			throw new Error(`${waiting.size} messaged subagents never woke within ${BATCH_DEADLINE_MS} ms`);
		}
		await Bun.sleep(20);
	}
}

async function minTranscriptBytes(): Promise<number> {
	let min = Number.POSITIVE_INFINITY;
	for (const ref of subagentRefs()) {
		if (!ref.sessionFile) throw new Error(`subagent ${ref.id} has no transcript file`);
		min = Math.min(min, (await fs.stat(ref.sessionFile)).size);
	}
	return Number.isFinite(min) ? min : 0;
}

/**
 * Polls with forced collections, each from fresh event-loop turns so FinalizationRegistry callbacks and late
 * disposal run between them, for at least {@link SETTLE_MS} and until no observed subagent session is reachable
 * (or {@link RELEASE_DEADLINE_MS} more passed, or `releaseBy`, epoch ms, came first), and keeps the smallest heap seen.
 */
async function settledHeap(subagents: number, releaseBy = Number.POSITIVE_INFINITY): Promise<HeapReading> {
	let heapSize = Number.POSITIVE_INFINITY;
	const settleDeadline = Date.now() + SETTLE_MS;
	const releaseDeadline = Math.min(settleDeadline + RELEASE_DEADLINE_MS, releaseBy);
	for (;;) {
		for (let round = 0; round < 4; round++) {
			await Bun.sleep(0);
			Bun.gc(true);
		}
		heapSize = Math.min(heapSize, heapStats().heapSize);
		const now = Date.now();
		const released = observed.every(ref => ref.deref() === undefined);
		if (now >= settleDeadline && (now >= releaseDeadline || released)) break;
		await Bun.sleep(250);
	}
	const stats = heapStats();
	const usage = process.memoryUsage();
	const subs = subagentRefs();
	const unparked = subs.filter(ref => ref.status !== "parked");
	const statuses: Record<string, number> = {};
	for (const ref of subs) statuses[ref.status] = (statuses[ref.status] ?? 0) + 1;
	return {
		rssAnon: rssAnon(),
		subagents,
		heapSize,
		extraMemorySize: stats.extraMemorySize,
		objectCount: stats.objectCount,
		heapUsed: usage.heapUsed,
		rss: usage.rss,
		Map: stats.objectTypeCounts.Map ?? 0,
		Function: stats.objectTypeCounts.Function ?? 0,
		Promise: stats.objectTypeCounts.Promise ?? 0,
		AbortSignal: stats.objectTypeCounts.AbortSignal ?? 0,
		liveSubagentSessions: observed.filter(ref => ref.deref() !== undefined).length,
		jobRows: jobs.getAllJobs().length,
		minSubagentTranscriptBytes: await minTranscriptBytes(),
		unparked: unparked.length,
		statuses,
		ircWakesPending: unparked.filter(ref => ref.session?.ircWakesPending === true).length,
		unparkedSample: unparked.slice(0, 5).map(ref => `${ref.id}:${ref.status}:${ref.session?.ircWakesPending}`),
		marker: markerReading(),
	};
}

/** The marker extension's counts; read after forced collections, so `live` counts the markers still reachable. */
function markerReading(): HeapReading["marker"] {
	const state = Reflect.get(globalThis, MARKER_STATE) as MarkerState | undefined;
	if (!state) return null;
	return {
		live: state.markers.filter(ref => ref.deref() !== undefined).length,
		evaluations: state.evaluations,
		bindings: state.bindings,
		cwds: state.cwds.size,
	};
}

/**
 * The {@link MARKER_CLASS} objects in a JSC heap snapshot, read with the snapshot's own field layout (four fields a
 * node in an `Inspector` snapshot, seven otherwise); null when the layout does not divide its node list (UNKNOWN).
 */
function snapshotMarkers(): number | null {
	const snapshot = Bun.generateHeapSnapshot() as unknown as {
		type: string;
		nodes: number[];
		nodeClassNames: string[];
	};
	const stride = snapshot.type === "Inspector" ? 4 : 7;
	if (snapshot.nodes.length % stride !== 0) return null;
	const markerClass = snapshot.nodeClassNames.indexOf(MARKER_CLASS);
	if (markerClass < 0) return 0;
	let count = 0;
	for (let index = 2; index < snapshot.nodes.length; index += stride) {
		if (snapshot.nodes[index] === markerClass) count++;
	}
	return count;
}

/** Sends `message` to each of `ids` from `from` (an agent id); returns the failed sends. */
async function send(from: string, ids: readonly string[], message: string): Promise<unknown[]> {
	const deps = { registry: AgentRegistry.global(), senderId: from };
	const results = await Promise.all(ids.map(to => executeSend(deps, { to, message })));
	return results.filter(result => result.isError);
}

/**
 * In the cooldown scenarios: how long the model cools from the first message. Every wake turn must stop before it
 * ends, and the held reading ({@link heldHeap}) must end {@link HELD_READING_MARGIN_MS} before it.
 */
const COOLDOWN_MS = 90_000;

/** How long before the cooldown's end the held reading must end: the bus's timers deliver at that end. */
const HELD_READING_MARGIN_MS = 5_000;

/** In the peer scenarios: the subagents the batch's first one messaged, which each owe both its messages an answer. */
const messagedTo: string[] = [];

/**
 * The cooldown scenarios' held reading, before the cooldown's end: once every subagent parked, the heap after forced
 * collections, while the bus holds what each wake turn's stop handed back (its timer armed for that end). Not
 * {@link waitForPark}, which waits for the bus too, so until the end. Throws when the reading cannot end
 * {@link HELD_READING_MARGIN_MS} before the end with the bus holding messages for each of `held`: it would read
 * something else then.
 */
async function heldHeap(held: readonly string[], cooldownEnd: number): Promise<HeldReading> {
	const readBy = cooldownEnd - HELD_READING_MARGIN_MS;
	const unsettled = () => subagentRefs().filter(ref => ref.status !== "parked" || ref.session !== null);
	while (unsettled().length > 0) {
		observeLiveSessions();
		if (Date.now() >= readBy) {
			const states = unsettled().map(ref => `${ref.id}:${ref.status}`);
			throw new Error(
				`${states.length} subagents not parked before the held reading: ${states.slice(0, 10).join(" ")}`,
			);
		}
		await Bun.sleep(50);
	}
	const reading = await settledHeap(started, readBy);
	const msLeft = cooldownEnd - Date.now();
	const heldFor = held.filter(id => bus().hasPendingDeliveries(id)).length;
	if (msLeft <= 0 || heldFor !== held.length) {
		throw new Error(
			`the held reading ended with the bus holding messages for ${heldFor} of ${held.length} messaged subagents, ${msLeft} ms before the cooldown's end`,
		);
	}
	const { subagents, heapSize, liveSubagentSessions } = reading;
	return { subagents, heapSize, liveSubagentSessions, heldFor, msLeft };
}

/**
 * The `cooldown` scenarios: cools the stub model for {@link COOLDOWN_MS} (the stub counts what lands before its end),
 * sends the messages, and waits for every wake turn to end on its route stop; takes the held reading
 * ({@link heldHeap}), which it returns; then waits for the cooldown to end by its time, and until each message the IRC
 * bus held through it is delivered and answered.
 */
async function cooldown(ids: readonly string[]): Promise<HeldReading> {
	const parentId = session.getAgentId() ?? "main";
	const peer = scenario === "cooldown-peer" || scenario === "cooldown-peer-serial";
	const together = scenario === "cooldown-peer" || scenario === "cooldown-together";
	const from = peer ? ids[0]! : parentId;
	const to = peer ? ids.slice(1) : ids;
	const cooldownEnd = Date.now() + COOLDOWN_MS;
	await stubControl(`coolingUntil=${cooldownEnd}`);
	modelRegistry.suppressSelector("stub/stub-model", cooldownEnd, "probe: a rate limit");
	const failed: unknown[] = [];
	if (together) {
		// Both at once: the second reaches each subagent while the wake the first started runs.
		const [first, second] = await Promise.all([
			send(from, to, "A first message, while the model cools."),
			send(from, to, "A second message, right behind the first."),
		]);
		failed.push(...first, ...second);
		await waitForRevival(to);
	} else {
		failed.push(...(await send(from, to, "A first message, while the model cools.")));
		await waitForRevival(to);
		await Bun.sleep(1_000);
		await waitUntil("the first wake turns' route stops", noSubagentRunning);
		failed.push(...(await send(from, to, "A second message, after the route stop.")));
	}
	await Bun.sleep(2_000);
	await waitUntil("the wake turns' route stops", noSubagentRunning);
	await Bun.sleep(2_000);
	if (failed.length > 0) throw new Error(`messages failed: ${JSON.stringify(failed).slice(0, 2_000)}`);
	// A wake turn that started after the end found the route instead of stopping: the scenario did not happen.
	if (Date.now() >= cooldownEnd) throw new Error(`the wake turns outlasted the ${COOLDOWN_MS} ms cooldown`);
	if (peer) messagedTo.push(...to);
	const held = await heldHeap(to, cooldownEnd);
	// At the end, the bus's timer delivers what each stop handed back: each subagent that held a message revives and
	// answers it, and its answer may revive the sender.
	await Bun.sleep(cooldownEnd - Date.now());
	await waitUntil("the held messages' delivery", () => !bus().hasPendingDeliveries());
	await Bun.sleep(1_000);
	await waitUntil("the answers after the cooldown", () => noSubagentRunning() && !bus().hasPendingDeliveries());
	return held;
}

/**
 * `compaction-message`: compacts each live subagent by hand while the stub holds every summary request, and
 * meanwhile the parent messages it, so its wake waits on the compaction (`#ircWakesAwaitingCompaction`).
 */
async function compactionMessage(ids: readonly string[]): Promise<void> {
	const parentId = session.getAgentId() ?? "main";
	const live = ids.filter(id => AgentRegistry.global().get(id)?.session);
	if (live.length !== ids.length) {
		throw new Error(`${ids.length - live.length} of ${ids.length} subagents parked before the compaction`);
	}
	await stubControl("holdSummaryMs=5000");
	const compactions = live.map(id =>
		(AgentRegistry.global().get(id)!.session as unknown as AgentSession).compact().then(
			() => undefined,
			error => `${id}: ${error instanceof Error ? error.message : String(error)}`,
		),
	);
	await Bun.sleep(1_000);
	const failed = await send(parentId, live, "A message while you compact: yield again.");
	const compactionErrors = (await Promise.all(compactions)).filter(Boolean);
	await stubControl("holdSummaryMs=0");
	if (failed.length > 0) throw new Error(`messages failed: ${JSON.stringify(failed).slice(0, 2_000)}`);
	if (compactionErrors.length > 0)
		throw new Error(`compactions failed: ${compactionErrors.join("; ").slice(0, 2_000)}`);
	await Bun.sleep(2_000);
	await waitUntil("the wake turns after the compaction", noSubagentRunning);
}

const readings: HeapReading[] = [];
/** Subagents of the batches before this one, which the parent already read or messaged. */
const visited = new Set<string>();
let started = 0;
/** Each batch's wall time, from the parent's prompt to every subagent of the batch finished and the parent idle. */
const batchMs: number[] = [];
/**
 * Each batch's thread starts: the threads of this process seen while the batch ran (sampled every 50 ms, so a thread
 * that lives under 50 ms may be missed) that were not there as it began; -1 (UNKNOWN) when no thread could be listed.
 */
const batchThreadStarts: number[] = [];
/** The ids of this process's threads now; none when /proc/self/task cannot be read. */
function threadIds(): string[] {
	try {
		return readdirSync("/proc/self/task");
	} catch {
		return [];
	}
}
/**
 * This process's threads now, by name (`<gone>` for one that ended between the listing and the read); null when
 * /proc/self/task cannot be listed (UNKNOWN).
 */
function threadNames(): Record<string, number> | null {
	let tids: string[];
	try {
		tids = readdirSync("/proc/self/task");
	} catch {
		return null;
	}
	const names: Record<string, number> = {};
	for (const tid of tids) {
		let name = "<gone>";
		try {
			name = readFileSync(`/proc/self/task/${tid}/comm`, "utf8").trim();
		} catch {
			// The thread ended after the listing.
		}
		names[name] = (names[name] ?? 0) + 1;
	}
	return names;
}
/** With {@link CENSUS}: the worker that names the threads each batch starts. */
const censusWorker = CENSUS ? new Worker(new URL("./finished-subagent-heap-threads.ts", import.meta.url)) : undefined;
/** Sends `message` to the census worker and waits for its answer. */
function censusCall(worker: Worker, message: "begin" | "end"): Promise<unknown> {
	const answer = Promise.withResolvers<unknown>();
	worker.once("message", answer.resolve);
	worker.once("error", answer.reject);
	worker.postMessage(message);
	return answer.promise.finally(() => worker.off("error", answer.reject));
}
/** With {@link CENSUS}: each batch's {@link ThreadCensus}. */
const batchThreadCensus: ThreadCensus[] = [];
for (const [batch, size] of batches.entries()) {
	if (spawns) started += size;
	const batchStart = performance.now();
	const threadsBefore = new Set(threadIds());
	const threadsStarted = new Set<string>();
	const sampleThreads = () => {
		for (const tid of threadIds()) if (!threadsBefore.has(tid)) threadsStarted.add(tid);
	};
	const threadSampler = setInterval(sampleThreads, 50);
	if (censusWorker) await censusCall(censusWorker, "begin");
	try {
		await session.prompt(`${PARENT_MARK} set ${batch + 1}: start the subagents of this set.`);
		await waitForFinished(started);
		await session.waitForIdle();
	} finally {
		clearInterval(threadSampler);
	}
	sampleThreads();
	if (censusWorker) batchThreadCensus.push((await censusCall(censusWorker, "end")) as ThreadCensus);
	batchMs.push(Math.round(performance.now() - batchStart));
	batchThreadStarts.push(threadsBefore.size === 0 ? -1 : threadsStarted.size);
	const ids = subagentRefs()
		.map(ref => ref.id)
		.filter(id => !visited.has(id));
	if (spawns && (scenario === "reads" || scenario === "messages")) {
		// Parked first, as the scenario says.
		await waitForPark(idleTtlMs + PARK_WAIT_MS);
		await session.prompt(`${PARENT_MARK} ${scenario} ${batch + 1}: ${ids.join(",")}`);
		if (scenario === "messages") await waitForRevival(ids);
		await waitForFinished(started);
		await session.waitForIdle();
	}
	let held: HeldReading | undefined;
	if (spawns && cooling) {
		await waitForPark(idleTtlMs + PARK_WAIT_MS);
		held = await cooldown(ids);
	}
	if (spawns && scenario === "compaction-message") await compactionMessage(ids);
	if (spawns && scenario === "revived") {
		const parentId = session.getAgentId() ?? "main";
		for (let cycle = 1; cycle <= REVIVE_CYCLES; cycle++) {
			// Parked first: each message revives the subagent from its transcript.
			const unparked = await waitForPark(idleTtlMs + PARK_WAIT_MS);
			if (unparked > 0) throw new Error(`${unparked} subagents not parked before revive cycle ${cycle}`);
			const failed = await send(parentId, ids, `Revive cycle ${cycle}: yield again.`);
			if (failed.length > 0) throw new Error(`messages failed: ${JSON.stringify(failed).slice(0, 2_000)}`);
			await waitForRevival(ids);
			await Bun.sleep(1_000);
			await waitUntil(`the wake turns of revive cycle ${cycle}`, noSubagentRunning);
			await waitForFinished(started);
		}
	}
	for (const id of ids) visited.add(id);
	let parkRss: { live: MemoryPoint; parkedBeforeCollection: MemoryPoint } | undefined;
	if (spawns && scenario === "park-rss") {
		for (let round = 0; round < 4; round++) {
			await Bun.sleep(0);
			Bun.gc(true);
		}
		const live = { heapSize: heapStats().heapSize, rssAnon: rssAnon() };
		await Promise.all(ids.map(id => AgentLifecycleManager.global().park(id)));
		parkRss = { live, parkedBeforeCollection: { heapSize: heapStats().heapSize, rssAnon: rssAnon() } };
	}
	let unparkedEarly: number | undefined;
	if (scenario === "warm-ttl") {
		// Past the idle TTL, before a warm request could have moved any park; then past one warm interval more.
		const finishedAt = Date.now();
		unparkedEarly = await waitForPark(idleTtlMs + PARK_WAIT_MS);
		await Bun.sleep(Math.max(0, finishedAt + idleTtlMs + warmIntervalMs! + PARK_WAIT_MS - Date.now()));
	} else {
		await waitForPark(idleTtlMs + PARK_WAIT_MS);
	}
	await waitForJobEviction();
	const reading = await settledHeap(started);
	readings.push({
		...reading,
		...(unparkedEarly === undefined ? {} : { unparkedEarly }),
		...(parkRss === undefined ? {} : { parkRss }),
		...(TRIM ? { trimmed: await trimmedReading() } : {}),
		...(held === undefined ? {} : { held }),
	});
}
await censusWorker?.terminate();
// Every subagent parked and the last trim done: the threads still alive, by name. A per-call helper thread has ended
// by now; a fixed pool's threads remain.
const liveThreadNames = threadNames();
// After the last reading, so the snapshot's own allocations move none of them: the markers a heap snapshot holds
// with every subagent parked, counted beside the WeakRef count of the same moment.
const lastMarker = markerReading();
const finalMarkers = lastMarker ? { snapshot: snapshotMarkers(), live: lastMarker.live } : null;

await AgentLifecycleManager.global().dispose();
await session.dispose();
authStorage.close();

process.stdout.write(
	`${JSON.stringify({ batches, idleTtlMs, spawns, scenario, isolated, dirtyBytes, discovery, warmIntervalMs, reviveCycles: REVIVE_CYCLES, rootExtensions, subagentExtensions, messagedTo, readings, batchMs, batchThreadStarts, batchThreadCensus, liveThreadNames, finalMarkers })}\n`,
);
