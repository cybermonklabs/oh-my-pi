/**
 * Child process for test/task/finished-subagent-heap.test.ts. One root `AgentSession` with the `task` tool, its
 * model the test's Anthropic Messages stub (`argv[3]`, a models.yml), runs one prompt per batch (`argv[4]`, sizes
 * such as `20,60`); the stub answers each prompt with one batched task call of that many subagents. Every subagent
 * runs its turn as a background job (async execution is on, as by default), finishes, and parks through the idle
 * TTL `argv[5]` (the lifecycle's own timer, as in production), or stays idle when the scenario is `live` (see
 * {@link scenario}). After each batch, once every subagent so far is settled, no job runs, no delivery is queued
 * and the settled job rows are evicted, it reads the JS heap after forced collections. Prints one JSON line with
 * every reading.
 */
import { heapStats } from "bun:jsc";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const [root, modelsPath, batchesArg, ttlArg, spawnArg] = process.argv.slice(2);
const batches = (batchesArg ?? "").split(",").map(Number);
const idleTtlMs = Number(ttlArg);
/** `0`: the stub answers each prompt with text and no task call, so no subagent starts (a control). */
const spawns = spawnArg !== "0";
/**
 * `OMP_TEST_FINISHED_SUBAGENT_SCENARIO`, what each batch's subagents go through before the reading: `parked`
 * (default) finish and park; `live` finish and stay idle, never parked (the test then passes the default idle TTL,
 * which outlasts it); `reads` finish and park, then the parent reads `history://<id>` and `agent://<id>` of each;
 * `messages` finish and park, then the parent messages each (`write agent://<id>`), which revives it for one more
 * turn, and it parks again; `cooldown` finish and park, then, while the model cools past `retry.maxDelayMs` (as a
 * rate limit cools it), each gets a message (its wake turn ends on a route stop, no request sent) and a second one
 * after that stop; the cooldown then ends, and the reading waits out {@link COOLDOWN_SETTLE_MS} for them to park.
 */
const scenario = Bun.env.OMP_TEST_FINISHED_SUBAGENT_SCENARIO ?? "parked";
if (!["parked", "live", "reads", "messages", "cooldown"].includes(scenario)) {
	throw new Error(`unknown scenario: ${scenario}`);
}
/** How long the model cools in `cooldown`: past the 1 s `retry.maxDelayMs` that scenario sets. */
const COOLDOWN_MS = 10_000;
/** How long after the cooldown ends `cooldown` waits for its subagents to park: many idle TTLs. */
const COOLDOWN_SETTLE_MS = 20_000;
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
/** How long one batch may take to run, finish and park. */
const BATCH_DEADLINE_MS = 600_000;
/** How long a reading waits for the settled job rows to be evicted (30 s after their result was consumed). */
const JOB_EVICTION_DEADLINE_MS = 90_000;
/** Shortest time each reading polls for the heap to stop falling; see {@link settledHeap}. */
const SETTLE_MS = 2_000;
/** How long past {@link SETTLE_MS} a reading waits for every observed subagent session to be collected. */
const RELEASE_DEADLINE_MS = 15_000;
interface HeapReading {
	/** Subagents started so far, all finished and settled (parked, or idle in `live`) when the reading is taken. */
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
}

const cwd = path.join(root, "home", "work");
await fs.mkdir(cwd, { recursive: true });

const authStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(authStorage, modelsPath);
await modelRegistry.refresh();
const model = modelRegistry.find("stub", "stub-model");
if (!model) throw new Error(`models.yml at ${modelsPath} gave no stub/stub-model`);
const settings = Settings.isolated({
	"task.agentIdleTtlMs": idleTtlMs,
	// The SDK host has no worker entry, so subagents run on this thread either way; say so.
	"task.workerThreads": 0,
	"compaction.enabled": false,
	"retry.enabled": false,
	// A background warm request would carry the parent's prompt and be answered as the parent's turn.
	"providers.cacheWarming": "off",
	"todo.enabled": false,
	"todo.reminders": false,
	"advisor.enabled": false,
	"marketplace.autoUpdate": "off",
	...(scenario === "cooldown" ? { "retry.maxDelayMs": 1_000 } : {}),
	modelRoles: { default: "stub/stub-model" },
});
const { session } = await createAgentSession({
	cwd,
	authStorage,
	modelRegistry,
	model,
	sessionManager: SessionManager.create(cwd, path.join(root, "sessions")),
	settings,
	toolNames: ["task", "read", "bash", "write"],
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	promptTemplates: [],
	rules: [],
	enableMCP: false,
	enableLsp: false,
});
// As main.ts installs it: a parked subagent revives from its transcript.
AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
	createPersistedSubagentReviverFactory({ session, authStorage, modelRegistry, settings, enableLsp: false }),
	() => idleTtlMs,
);
const rootJobs = session.asyncJobManager;
if (!rootJobs) throw new Error("the root session has no async job manager");
const jobs = rootJobs;

/** WeakRefs to each subagent's live session, taken while it ran; by id, so each is observed once. */
const observed = new Map<string, WeakRef<object>>();

function subagentRefs(): AgentRef[] {
	return AgentRegistry.global()
		.list()
		.filter(ref => ref.kind === "sub");
}

/** Observes each live subagent session not yet observed; kept out of the callers' frames. */
function observeLiveSessions(): void {
	for (const ref of subagentRefs()) {
		if (ref.session && !observed.has(ref.id)) observed.set(ref.id, new WeakRef(ref.session));
	}
}

function liveSubagentSessions(): number {
	let live = 0;
	for (const ref of observed.values()) if (ref.deref() !== undefined) live++;
	return live;
}

/** Whether `ref` is settled for the scenario: parked with its session let go, or idle in `live`. */
function isSettled(ref: AgentRef): boolean {
	return scenario === "live" ? ref.status === "idle" : ref.status === "parked" && ref.session === null;
}

/**
 * Polls until `expected` subagents exist and every one is settled ({@link isSettled}), no background job runs, no
 * delivery is queued or being delivered, and the parent is idle; observes each subagent's live session on the way.
 */
async function waitForBatch(expected: number): Promise<void> {
	const deadline = Date.now() + BATCH_DEADLINE_MS;
	for (;;) {
		observeLiveSessions();
		const subs = subagentRefs();
		if (subs.length > expected) {
			throw new Error(`${subs.length} subagents started, more than the ${expected} the prompts asked for`);
		}
		const delivery = jobs.getDeliveryState();
		if (
			subs.length === expected &&
			subs.every(isSettled) &&
			jobs.getRunningJobs().length === 0 &&
			delivery.queued === 0 &&
			!delivery.delivering &&
			!session.isStreaming
		) {
			return;
		}
		if (Date.now() > deadline) {
			const states = subs.map(ref => `${ref.id}:${ref.status}`).join(" ");
			throw new Error(
				`batch not settled within ${BATCH_DEADLINE_MS} ms: ${subs.length}/${expected} subagents (${states}), ` +
					`${jobs.getRunningJobs().length} jobs running, ${delivery.queued} deliveries queued, streaming ${session.isStreaming}`,
			);
		}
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
 * (or {@link RELEASE_DEADLINE_MS} more passed), and keeps the smallest heap seen.
 */
async function settledHeap(subagents: number): Promise<HeapReading> {
	let heapSize = Number.POSITIVE_INFINITY;
	const settleDeadline = Date.now() + SETTLE_MS;
	const releaseDeadline = settleDeadline + RELEASE_DEADLINE_MS;
	for (;;) {
		for (let round = 0; round < 4; round++) {
			await Bun.sleep(0);
			Bun.gc(true);
		}
		heapSize = Math.min(heapSize, heapStats().heapSize);
		const now = Date.now();
		if (now >= settleDeadline && (now >= releaseDeadline || liveSubagentSessions() === 0)) break;
		await Bun.sleep(250);
	}
	const stats = heapStats();
	const usage = process.memoryUsage();
	return {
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
		liveSubagentSessions: liveSubagentSessions(),
		jobRows: jobs.getAllJobs().length,
		minSubagentTranscriptBytes: await minTranscriptBytes(),
		unparked: subagentRefs().filter(ref => ref.status !== "parked").length,
	};
}

const readings: HeapReading[] = [];
/** Subagents of the batches before this one, which the parent already read or messaged. */
const visited = new Set<string>();
let started = 0;
for (const [batch, size] of batches.entries()) {
	if (spawns) started += size;
	await session.prompt(`${PARENT_MARK} set ${batch + 1}: start the subagents of this set.`);
	await waitForBatch(started);
	await session.waitForIdle();
	if (spawns && (scenario === "reads" || scenario === "messages")) {
		const ids = subagentRefs()
			.map(ref => ref.id)
			.filter(id => !visited.has(id));
		await session.prompt(`${PARENT_MARK} ${scenario} ${batch + 1}: ${ids.join(",")}`);
		if (scenario === "messages") await waitForRevival(ids);
		await waitForBatch(started);
		await session.waitForIdle();
		for (const id of ids) visited.add(id);
	}
	if (spawns && scenario === "cooldown") {
		const ids = subagentRefs()
			.map(ref => ref.id)
			.filter(id => !visited.has(id));
		const deps = { registry: AgentRegistry.global(), senderId: session.getAgentId() ?? "main" };
		const send = (message: string) =>
			Promise.all(ids.map(to => executeSend(deps, { to, message }).then(result => result.isError && result)));
		const cooledUntil = Date.now() + COOLDOWN_MS;
		modelRegistry.suppressSelector("stub/stub-model", cooledUntil, "probe: a rate limit");
		const first = await send("A first message, while the model cools.");
		await waitForRevival(ids);
		// Every wake turn has ended on its route stop once each subagent is idle again.
		const deadline = Date.now() + BATCH_DEADLINE_MS;
		while (!subagentRefs().every(ref => ref.status !== "running") && Date.now() < deadline) await Bun.sleep(20);
		const second = await send("A second message, after the route stop.");
		const failed = [...first, ...second].filter(Boolean);
		if (failed.length > 0) throw new Error(`messages failed: ${JSON.stringify(failed).slice(0, 2_000)}`);
		await Bun.sleep(Math.max(0, cooledUntil - Date.now()) + COOLDOWN_SETTLE_MS);
		for (const id of ids) visited.add(id);
		observeLiveSessions();
	}
	await waitForJobEviction();
	readings.push(await settledHeap(started));
}

await AgentLifecycleManager.global().dispose();
await session.dispose();
authStorage.close();

process.stdout.write(`${JSON.stringify({ batches, idleTtlMs, spawns, scenario, readings })}\n`);
