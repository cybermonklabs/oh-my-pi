/**
 * Each background job of a batch `task` call keeps what it was given (its widget inputs, its progress sink) on its job
 * row until the row goes, and a row can be held after its eviction (a widget, a delivery, a stale pointer). Such a row
 * must reach its own subagent run and no other run of its batch. A row that closes over the call's scope, which lists
 * every spawn with the run it adopted from the speculative launch, keeps the whole finished batch and its subagents'
 * tool-output taps alive for as long as any one row is held. Two more holders outlive the call: the task tool keeps a
 * sink for each spawned agent's later turns while the registry knows the agent, and an inline run keeps its progress
 * sink while the run lives, which a kept-alive agent's session can make the session's lifetime. Neither may close
 * over the call's scope, nor over the scope that runs the call's inline spawns, which lists each of them with its run.
 *
 * Each case runs a two-item batch whose runs started while the call streamed and lets the job rows settle and be
 * evicted, and waits until the job manager no longer holds an evicted row for its temporary artifacts (the manager
 * holds each row's own run that long, which is not the call's doing). It then holds one holder (the first row, the
 * tool, or an inline agent's session) and only a weak reference to the tool tap of a run that holder must not reach,
 * and requires full collections to free that tap. A collection
 * sees every strong reference, those a `Map` holds included, which a heap snapshot of this runtime does not show (a
 * `Map` there has no edge to its entries). When the tap stays, the case reads a heap snapshot for a path from the
 * holder to it, over strong edges and outside the classes in {@link NOT_ENTERED}, and logs it to name the holder.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import type { AgentToolCall, AgentToolResult, SpeculativeLaunchAuthorizer } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { TaskLaunchSession } from "@oh-my-pi/pi-coding-agent/task/speculative-launch";
import { SpawnRun } from "@oh-my-pi/pi-coding-agent/task/spawn-run";
import type { TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { COLLECT_DEADLINE_MS, collected } from "../helpers/gc";
import { collectGarbage, HeapGraph, takeV8HeapSnapshot } from "../helpers/heap-snapshot";
import { mockDiscovery, taskResult, taskSession, testAgent } from "../helpers/Ucodingagen10";

/** A case's limit: the fixture, a collection deadline of {@link COLLECT_DEADLINE_MS} and a diagnostic snapshot. */
const PROBE_TIMEOUT_MS = 30_000;

const authorizer: SpeculativeLaunchAuthorizer = { authorizeLaunch: async () => ({ allowed: true }) };
const toolCall: AgentToolCall = { type: "toolCall", id: "tc-batch-row", name: "task", arguments: {} };

/**
 * How a case runs the batch: both items as background jobs, with no agent registered after; the same with both agents
 * registered, so the tool keeps their later-turn sinks; Alpha as a background job and Beta inline (its agent type
 * blocks); or both inline, which the call runs as an all-inline fan-out. Beta's session is kept alive in the last two.
 */
type Mode = "background" | "registered" | "mixed" | "inline";

function batchArgs(mode: Mode) {
	return {
		context: "ctx",
		tasks: [
			{ name: "Alpha", agent: mode === "inline" ? "scout" : "task", task: "Do A." },
			{ name: "Beta", agent: mode === "mixed" || mode === "inline" ? "scout" : "task", task: "Do B." },
		],
	};
}

/** The property that marks the held row; its value names the case, so an earlier case's row is not this one. */
const ROW_MARK = "__heldBatchRow";
/** The property that marks the case's task tool; its value names the case. */
const TOOL_MARK = "__heldTaskTool";
/** The property that marks the stand-in for the inline agent's kept session; its value names the case. */
const SESSION_MARK = "__keptInlineSession";
/** The property that marks the tool tap the holder must not reach; its value names the case. */
const TAP_MARK = "__unreachedRunTap";
/** Edge kinds that keep their target alive. */
const STRONG_EDGES: Readonly<Record<string, true>> = {
	property: true,
	context: true,
	element: true,
	internal: true,
	hidden: true,
};
/**
 * Nodes a walk does not enter, by class name; the snapshot names an engine node `system / <class>`. Each reaches
 * everything (the global object, a module's scope, a shape), holds its entries weakly (the weak collections), or holds
 * what many owners registered in it (a finalization registry, the job manager): a tap reached through one of them is
 * not the doing of the holder the walk starts from.
 */
const NOT_ENTERED: Readonly<Record<string, true>> = {
	WeakMap: true,
	WeakSet: true,
	WeakRef: true,
	FinalizationRegistry: true,
	GlobalObject: true,
	JSGlobalProxy: true,
	JSGlobalLexicalEnvironment: true,
	JSModuleEnvironment: true,
	JSModuleRecord: true,
	ModuleRecord: true,
	Structure: true,
	AsyncJobManager: true,
};

/** Every update the cases' task calls sent. A function of this module, so a sink that keeps it reaches no case. */
const updates: AgentToolResult<TaskToolDetails>[] = [];
function recordUpdate(update: AgentToolResult<TaskToolDetails>): void {
	updates.push(update);
}
/** Each spawned agent's later-turn hook, as its executor was given it. */
const wakeHooks = new Map<string, (update: executorModule.WakeJobUpdate) => void>();
/** Stand-ins for kept-alive inline sessions: each keeps all its executor was given, as a live session can. */
const keptSessions: object[] = [];
/** Each run's tool tap by agent id, as its owner attached it; emptied before a case probes. */
const runTaps = new Map<string, object>();
/** The cases probed so far, held here so a holder stays whatever the case does after. */
const heldCases: Case[] = [];

const managers: AsyncJobManager[] = [];
let cases = 0;

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	mockDiscovery([testAgent(), { ...testAgent("scout"), blocking: true }]);
});

afterEach(async () => {
	vi.restoreAllMocks();
	heldCases.length = 0;
	updates.length = 0;
	wakeHooks.clear();
	keptSessions.length = 0;
	runTaps.clear();
	for (const manager of managers.splice(0)) await manager.dispose({ timeoutMs: 1_000 });
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
		await scheduler.yield();
	}
}

interface Case {
	/** Alpha's job row, held in the background mode only. */
	row: object | undefined;
	tool: TaskTool;
	/** The tool tap the holder must not reach: Beta's in the background modes, Alpha's where Beta runs inline. */
	tap: WeakRef<object>;
	/** The values of the marks on this case's row, tool, kept session and tap. */
	marks: { row: string; tool: string; session: string; tap: string };
}

/**
 * Runs the two-item batch in `mode` with both runs adopted from the speculative launch, and lets the job rows settle
 * and be evicted. Returns the tool, Alpha's row in the background mode, and a weak reference to the tap the holder
 * must not reach. Nothing of the test holds that tap any more.
 */
async function finishedBatch(mode: Mode): Promise<Case> {
	cases += 1;
	const marks = {
		row: `the held row of batch ${cases}`,
		tool: `the task tool of batch ${cases}`,
		session: `the kept inline session of batch ${cases}`,
		tap: `an unreached run's tool tap in batch ${cases}`,
	};
	const started = new Set<string>();
	const release = Promise.withResolvers<void>();
	const runs = vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		const id = options.id ?? "?";
		started.add(id);
		if (mode === "registered") {
			// A finished subagent stays registered to take later turns.
			AgentRegistry.global().register({ id, displayName: id, kind: "sub", parentId: "Main", session: null });
		}
		if (options.onWakeJob) wakeHooks.set(id, options.onWakeJob);
		if ((mode === "mixed" || mode === "inline") && id === "Beta") {
			keptSessions.push({ [SESSION_MARK]: marks.session, options });
		}
		options.onToolResult?.({ tool: "bash", text: `${id} tool output`, isError: false });
		await release.promise;
		return taskResult(id, "task", { index: options.index });
	});
	const attach = SpawnRun.prototype.attach;
	const attaches = vi.spyOn(SpawnRun.prototype, "attach").mockImplementation(function (this: unknown, owner) {
		const run = this as SpawnRun;
		if (run.identity.agentId) runTaps.set(run.identity.agentId, run.tools);
		attach.call(run, owner);
	});
	// An in-memory session gives each job temporary artifacts, and the manager holds an evicted row until they are
	// removed, after a grace period: no grace here, so a case's probe starts once the manager holds no row.
	const manager = new AsyncJobManager({
		retentionMs: 20,
		retainedArtifactsCleanupGraceMs: 0,
		retainedArtifactsCleanupMaxWaitMs: 20,
		onJobComplete: () => {},
	});
	managers.push(manager);
	const tool = await TaskTool.create(
		taskSession({ "task.batch": true }, { asyncJobManager: manager, getAgentId: () => "Main" }),
	);
	Reflect.set(tool, TOOL_MARK, marks.tool);
	const launch = (await tool.speculation.stream.open({
		coordinator: authorizer,
		parentToolCallId: toolCall.id,
	})) as TaskLaunchSession | undefined;
	if (!launch) throw new Error("expected a task launch session");
	const args = batchArgs(mode);
	launch.update(toolCall, JSON.stringify(args));
	await waitFor(() => started.size === 2);
	launch.finalize({ toolCall, args });
	const call = tool.execute(toolCall.id, args, undefined, recordUpdate);
	const jobs = mode === "inline" ? [] : mode === "mixed" ? ["Alpha"] : ["Alpha", "Beta"];
	await waitFor(() => jobs.every(id => manager.getJob(id) !== undefined) && runTaps.size === 2);
	const row = jobs.length > 0 ? manager.getJob("Alpha") : undefined;
	const tap = runTaps.get(mode === "mixed" || mode === "inline" ? "Alpha" : "Beta");
	if ((jobs.length > 0 && !row) || !tap) throw new Error("expected Alpha's row and a tool tap");
	if (row) Reflect.set(row, ROW_MARK, marks.row);
	Reflect.set(tap, TAP_MARK, marks.tap);
	release.resolve();
	await call;
	// Both runs were adopted, not started again: the call's spawn list holds them.
	expect(runs).toHaveBeenCalledTimes(2);
	await waitFor(() => jobs.every(id => manager.getJob(id) === undefined));
	await waitFor(() => artifactsRemoved(manager));
	if (mode === "registered") expect(AgentRegistry.global().get("Beta")).toBeDefined();
	if (mode === "mixed" || mode === "inline") expect(keptSessions).toHaveLength(1);
	// The spies record each executor's options and each attached owner; drop them, and the taps, so only the code
	// under test holds what they reach.
	for (const spy of [runs, attaches]) {
		spy.mockClear();
		spy.mockRestore();
	}
	runTaps.clear();
	const read: Case = { row: mode === "background" ? row : undefined, tool, tap: new WeakRef(tap), marks };
	heldCases.push(read);
	return read;
}

/**
 * Whether `manager` holds no job row for its temporary artifacts any more. The manager refuses to freeze a project
 * while an evicted row still owns artifacts, so this asks for a freeze and gives it back.
 */
function artifactsRemoved(manager: AsyncJobManager): boolean {
	try {
		manager.freezeProjectJobs();
	} catch {
		return false;
	}
	manager.thawProjectJobs();
	return true;
}

/** Fails the reading as UNKNOWN: the snapshot could not show what `what` names. */
function unknown(what: string): never {
	throw new Error(`UNKNOWN: ${what}`);
}

/** The one object node of `graph` whose `property` is the string `value`; UNKNOWN when there is not exactly one. */
function markedNode(graph: HeapGraph, property: string, value: string): number {
	const nodes = graph.objectsWithStringProperty(property, value);
	if (nodes.length !== 1) unknown(`${nodes.length} objects of the heap snapshot hold "${property}: ${value}", not 1`);
	return nodes[0]!;
}

/**
 * A path over strong edges from `from` (the held row, the tool, or the kept inline session) to the case's tap, as
 * `Name > edge > Name...`, not entering {@link NOT_ENTERED}; `undefined` when there is none. `stops` lists the classes
 * of the nodes it did not enter, and `retainers` the tap's chain of nearest strong retainers, whatever holds them.
 */
async function readPath(
	read: Case,
	from: Holder,
): Promise<{ path: string | undefined; stops: string[]; retainers: string | undefined }> {
	await collectGarbage();
	const graph = new HeapGraph(takeV8HeapSnapshot());
	const { marks } = read;
	const start =
		from === "row"
			? markedNode(graph, ROW_MARK, marks.row)
			: from === "tool"
				? markedNode(graph, TOOL_MARK, marks.tool)
				: markedNode(graph, SESSION_MARK, marks.session);
	const tap = markedNode(graph, TAP_MARK, marks.tap);
	const retainers = graph.retainerPaths([tap], () => false, 40).get(tap);
	const back = new Map<number, [from: number, edge: string]>([[start, [-1, ""]]]);
	const queue = [start];
	const stops = new Set<string>();
	for (let head = 0; head < queue.length; head++) {
		const node = queue[head]!;
		if (node === tap) {
			const steps: string[] = [];
			for (let at = tap; at !== start; at = back.get(at)![0]) {
				steps.unshift(`${back.get(at)![1]} > ${graph.name(at)}`);
			}
			return { path: [graph.name(start), ...steps].join(" > "), stops: [...stops], retainers };
		}
		const className = graph.name(node).replace(/^system \/ /, "");
		if (node !== start && Object.hasOwn(NOT_ENTERED, className)) {
			stops.add(className);
			continue;
		}
		for (const edge of graph.edges(node)) {
			if (!Object.hasOwn(STRONG_EDGES, edge.type) || back.has(edge.to)) continue;
			back.set(edge.to, [node, `${edge.type}:${edge.name}`]);
			queue.push(edge.to);
		}
	}
	return { path: undefined, stops: [...stops], retainers };
}

/** Where a case's probe holds the batch from. */
type Holder = "row" | "tool" | "session";

/**
 * Whether full collections free the case's tap while `from` stays held. When the tap stays, logs a path from `from` to
 * it (or that the filtered walk finds none) under `label`, to name what holds it.
 */
async function tapFreed(read: Case, from: Holder, label: string): Promise<boolean> {
	if (await collected(read.tap, COLLECT_DEADLINE_MS)) return true;
	const reading = await readPath(read, from);
	console.log(`BATCH-ROW ${label}: tap kept; stops ${reading.stops.join(",")}; from the ${from}: ${reading.path}`);
	console.log(`BATCH-ROW ${label}: the tap's retainers: ${reading.retainers}`);
	return false;
}

/** A closure that keeps `plantedTap`, made here so the test's own scope does not keep it too. */
function plantedClosure(plantedTap: object): () => object {
	return () => plantedTap;
}

/** Plants on the case's row a closure that keeps its tap, so no frame of the test keeps the tap after this returns. */
function plantTap(read: Case): void {
	const tap = read.tap.deref();
	if (!read.row || !tap) unknown("Alpha's row or Beta's tap");
	Reflect.set(read.row, "__planted", plantedClosure(tap));
}

describe("a finished task batch", () => {
	it(
		"keeps a tap the held row keeps, reads that path, and frees it once the row lets go (control)",
		async () => {
			// The control for the cases below, run first: the collections must leave a tap the held row keeps, the reading
			// must find it through the closure, by the kind of edge the call's scope holds its runs by (a shorter path
			// found instead fails it too), and the same tap must be freed once the row lets it go.
			const read = await finishedBatch("background");
			plantTap(read);

			expect(await collected(read.tap, 2_000)).toBe(false);
			const reading = await readPath(read, "row");
			console.log(`BATCH-ROW control from the row: ${reading.path}`);
			expect(reading.path).toContain("property:__planted");
			expect(reading.path).toContain("context:plantedTap");
			if (read.row) Reflect.deleteProperty(read.row, "__planted");
			expect(await tapFreed(read, "row", "control")).toBe(true);
		},
		PROBE_TIMEOUT_MS,
	);

	it(
		"frees its other runs while one evicted job row is held",
		async () => {
			// Fails when the batch's jobs keep a closure over the call's scope: a held row then reaches every adopted run
			// through the call's spawn list.
			const read = await finishedBatch("background");

			expect(await tapFreed(read, "row", "background")).toBe(true);
			expect(heldCases[0]?.row).toBeDefined();
		},
		PROBE_TIMEOUT_MS,
	);

	it(
		"frees its runs while the task tool lives and its agents stay registered",
		async () => {
			// Fails when the sink the tool keeps for an agent's later turns closes over the call's scope: the tool keeps
			// that sink while the agent is registered, and the sink reaches every adopted run through the call's spawn list.
			const read = await finishedBatch("registered");

			expect(await tapFreed(read, "tool", "registered")).toBe(true);
			// The sink is still there and still reports a later turn on the call.
			expect(AgentRegistry.global().get("Beta")).toBeDefined();
			const wake = wakeHooks.get("Beta");
			const beta = updates.at(-1)?.details?.progress?.[1];
			if (!wake || !beta) unknown("Beta's later-turn hook or its last progress record");
			const before = updates.length;
			wake({ jobId: "Beta-2", state: "running", text: "Beta took a later turn", progress: beta });
			expect(updates.slice(before)).toHaveLength(1);
			expect(updates.at(-1)).toMatchObject({
				content: [{ type: "text", text: "Beta took a later turn" }],
				details: { async: { jobId: "Beta-2" }, progress: [{ id: "Alpha" }, { id: "Beta", status: "running" }] },
			});
		},
		PROBE_TIMEOUT_MS,
	);

	it(
		"frees its background run while an inline agent's session is kept alive",
		async () => {
			// Fails when the inline spawns' progress sink closes over the call's scope: the inline run keeps that sink, a
			// kept-alive session keeps the run through what its executor was given, and the call's spawn list keeps every
			// adopted run.
			const read = await finishedBatch("mixed");

			expect(await tapFreed(read, "session", "mixed")).toBe(true);
			expect(keptSessions).toHaveLength(1);
		},
		PROBE_TIMEOUT_MS,
	);

	it(
		"frees its other inline run while an inline agent's session is kept alive",
		async () => {
			// Fails when an inline run's sink, or the all-inline call's progress reporter, closes over a scope that lists
			// the inline spawns with their runs: the one that runs them, or the fan-out's.
			const read = await finishedBatch("inline");

			expect(await tapFreed(read, "session", "inline")).toBe(true);
			expect(keptSessions).toHaveLength(1);
		},
		PROBE_TIMEOUT_MS,
	);
});
