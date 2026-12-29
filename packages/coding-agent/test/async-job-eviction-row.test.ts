/**
 * A settled row's eviction must leave nothing that closes over the row. The eviction timer hands callbacks to array
 * searches; a callback that closes over the row puts the row in the timer callback's scope, and any pointer to that
 * scope that outlives the call (a pending reaction, a stale stack slot the collector still scans) then keeps the
 * evicted row. A task row's widget inputs reach its batch's subagent runs and their tool-output taps, so one such
 * row kept a finished batch of 20 subagents (about 8 MB of JS heap) for seconds after its rows were gone.
 *
 * Each case keeps every callback given to an array search while the eviction runs, standing in for such a pointer,
 * and reads a heap snapshot for a path from those callbacks to the row. The snapshot holds the callbacks strongly, so
 * the answer does not depend on when the collector runs. The test holds the row itself under a global the readings do
 * not follow, so the snapshot holds the row either way, and a path from the snapshot's root to the row is a holder
 * the eviction left by any other way (a timer, a pending reaction). A reading that cannot see the row, the kept
 * callbacks or past an edge fails as UNKNOWN; it never reads as no path.
 *
 * A row that is still held must also reach no run but its own. The jobs of one batch `task` call shared a closure
 * over the call's scope, which lists every spawn's run, so any one held row kept every run of its finished batch and
 * their tool-output taps. The batch case keeps one evicted row and reads the snapshot for a path from it to another
 * run's tap.
 */
import { afterEach, describe, expect, test, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import type { AgentToolCall, SpeculativeOperationSink } from "@oh-my-pi/pi-agent-core";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { AsyncJobManager } from "../src/async/job-manager";
import { Settings } from "../src/config/settings";
import { AgentLifecycleManager } from "../src/registry/agent-lifecycle";
import { AgentRegistry } from "../src/registry/agent-registry";
import { TaskTool } from "../src/task";
import * as discoveryModule from "../src/task/discovery";
import * as executorModule from "../src/task/executor";
import type { TaskLaunchSession } from "../src/task/speculative-launch";
import type { AgentDefinition } from "../src/task/types";
import type { ToolSession } from "../src/tools";

const OWNER = "Main";
const ARRAY_SEARCHES = ["find", "findIndex", "findLast", "findLastIndex", "some", "every", "filter", "forEach", "map"];
const KEPT_GLOBAL = "__evictionKeptCallbacks";
/** Node classes whose edges do not hold: no reading crosses them. */
const WEAK = ["WeakMap", "WeakSet", "WeakRef", "FinalizationRegistry"];
/** Node classes a path from the kept callbacks does not cross: they reach everything, a row they hold is not the callbacks' doing. */
const NOT_CROSSED = new Set([
	...WEAK,
	"GlobalObject",
	"JSGlobalProxy",
	"JSGlobalLexicalEnvironment",
	"JSModuleEnvironment",
	"JSModuleRecord",
	"ModuleRecord",
	"Structure",
	"AsyncJobManager",
]);
/** Node classes a path from the snapshot's root does not cross. */
const NOT_CROSSED_FROM_ROOT = new Set(WEAK);

/** Marks the row under test: the snapshot finds the row as the object holding this marker. */
class EvictedRowMarker {
	readonly mark = "evicted row";
}

/** Marks the tool-output tap of another run of the kept row's batch. */
class OtherRunMarker {
	readonly mark = "another run of the batch";
}

/** The object a snapshot reading looks for: the one holding a marker of `className` under the property `edge`. */
interface HeapTarget {
	edge: string;
	className: string;
}

const OTHER_RUN_TAP: HeapTarget = { edge: "__otherRunMarker", className: "OtherRunMarker" };
/** The test's own hold on the target: no reading follows this global's edge to the target. */
const HELD_GLOBAL = "__evictionHeldTarget";

/** The row registered under `label`. The marker's property names the label: an earlier case's row is not this one. */
function rowTarget(label: string): HeapTarget {
	return { edge: `__rowMarker_${label}`, className: "EvictedRowMarker" };
}

const managers: AsyncJobManager[] = [];

afterEach(async () => {
	Reflect.deleteProperty(globalThis, KEPT_GLOBAL);
	Reflect.deleteProperty(globalThis, HELD_GLOBAL);
	vi.restoreAllMocks();
	for (const manager of managers.splice(0)) await manager.dispose({ timeoutMs: 200 });
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

async function waitForCondition(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
		await scheduler.yield();
	}
}

/** Runs `run` while every callback given to an array search is pushed to `kept`; the searches are restored after. */
async function keepingSearchCallbacks(kept: unknown[], run: () => Promise<void>): Promise<void> {
	const originals = new Map<string, unknown>();
	for (const name of ARRAY_SEARCHES) {
		const original = Reflect.get(Array.prototype, name) as (this: unknown[], ...args: unknown[]) => unknown;
		originals.set(name, original);
		Object.defineProperty(Array.prototype, name, {
			configurable: true,
			writable: true,
			value(this: unknown[], callback: unknown, ...rest: unknown[]) {
				kept.push(callback);
				return original.call(this, callback, ...rest);
			},
		});
	}
	try {
		await run();
	} finally {
		for (const [name, original] of originals) {
			Object.defineProperty(Array.prototype, name, { configurable: true, writable: true, value: original });
		}
	}
}

/**
 * A settled row with no delivery sink, marked as {@link rowTarget} of `label` and held under {@link HELD_GLOBAL}, so
 * the snapshot holds it either way: its result is dead-lettered and the row goes at the retention timer.
 */
async function markedSettledRow(manager: AsyncJobManager, label: string): Promise<string> {
	const id = manager.register("bash", label, async () => "done", { ownerId: OWNER });
	await waitForCondition(() => manager.getJob(id)?.status === "completed");
	const row = manager.getJob(id);
	if (!row) throw new Error(`no row ${id}`);
	Reflect.set(row, rowTarget(label).edge, new EvictedRowMarker());
	Reflect.set(globalThis, HELD_GLOBAL, row);
	return id;
}

interface HeapReading {
	/** The path from the kept values to the target; `undefined` when the snapshot, read whole, has none. */
	fromKept: string | undefined;
	/** The classes of the nodes where the search from the kept values stopped ({@link NOT_CROSSED}). */
	keptStops: string[];
	/** The shortest path from the snapshot's root to the target, not by {@link HELD_GLOBAL}; `undefined` when none. */
	fromRoot: string | undefined;
}

/** Fails the reading as UNKNOWN: the snapshot could not show what `what` names. */
function unknown(what: string): never {
	throw new Error(`UNKNOWN: ${what}`);
}

/**
 * Reads a heap snapshot for paths to the target: from `kept` (held as a global for the snapshot) and from the root.
 * `held`, when given, is held under {@link HELD_GLOBAL} for the snapshot, so the target is in it either way. Fails as
 * UNKNOWN when exactly one node does not hold the target's marker, when the kept values are not in the snapshot, or
 * when a search found no path but reached a node with an edge to a node the snapshot lacks.
 */
function readHeap(kept: unknown[], target: HeapTarget, held?: object): HeapReading {
	Reflect.set(globalThis, KEPT_GLOBAL, kept);
	if (held) Reflect.set(globalThis, HELD_GLOBAL, held);
	const snap = Bun.generateHeapSnapshot() as unknown as {
		type: string;
		nodes: number[];
		nodeClassNames: string[];
		edges: number[];
		edgeTypes: string[];
		edgeNames: string[];
	};
	Reflect.deleteProperty(globalThis, KEPT_GLOBAL);
	Reflect.deleteProperty(globalThis, HELD_GLOBAL);
	const stride = snap.type === "Inspector" ? 4 : 7;
	const count = Math.floor(snap.nodes.length / stride);
	const index = new Map<number, number>();
	for (let i = 0; i < count; i++) index.set(snap.nodes[i * stride]!, i);
	const className = (i: number): string => snap.nodeClassNames[snap.nodes[i * stride + 2]!] ?? "?";
	const out: Array<Array<[number, string]>> = Array.from({ length: count }, () => []);
	/** Per node, its edges to nodes the snapshot lacks: a search through the node cannot see past them. */
	const dropped = new Map<number, number>();
	for (let e = 0; e + 3 < snap.edges.length; e += 4) {
		const from = index.get(snap.edges[e]!);
		const to = index.get(snap.edges[e + 1]!);
		if (from === undefined) continue;
		if (to === undefined) {
			dropped.set(from, (dropped.get(from) ?? 0) + 1);
			continue;
		}
		const type = snap.edgeTypes[snap.edges[e + 2]!];
		const data = snap.edges[e + 3]!;
		const name =
			type === "Index" ? `[${data}]` : type === "Property" || type === "Variable" ? snap.edgeNames[data]! : "(i)";
		out[from]!.push([to, name]);
	}
	const holders = new Set<number>();
	const keptNodes = new Set<number>();
	for (let i = 0; i < count; i++) {
		for (const [to, name] of out[i]!) {
			if (name === target.edge && className(to) === target.className) holders.add(i);
			if (name === KEPT_GLOBAL) keptNodes.add(to);
		}
	}
	const where = `the heap snapshot (${count} nodes, type ${snap.type})`;
	if (holders.size !== 1) {
		unknown(`${holders.size} nodes of ${where} hold a ${target.className} under "${target.edge}", not 1`);
	}
	if (keptNodes.size !== 1) unknown(`${keptNodes.size} nodes of ${where} are under "${KEPT_GLOBAL}", not 1`);
	const root = index.get(0);
	if (root === undefined) unknown(`${where} has no root node (id 0)`);
	const row = [...holders][0]!;
	const keptNode = [...keptNodes][0]!;
	const path = (start: number, notCrossed: Set<string>): { path: string | undefined; stops: string[] } => {
		const back = new Map<number, [number, string]>([[start, [-1, ""]]]);
		const queue = [start];
		const stops = new Set<string>();
		let blind = 0;
		for (let head = 0; head < queue.length; head++) {
			const node = queue[head]!;
			if (node === row) {
				const steps: string[] = [];
				for (let at = row; at !== start; at = back.get(at)![0])
					steps.unshift(`${back.get(at)![1]} > ${className(at)}`);
				return { path: [className(start), ...steps].join(" > "), stops: [...stops] };
			}
			if (node !== start && notCrossed.has(className(node))) {
				stops.add(className(node));
				continue;
			}
			blind += dropped.get(node) ?? 0;
			for (const [to, name] of out[node]!) {
				if (back.has(to) || (to === row && name === HELD_GLOBAL)) continue;
				back.set(to, [node, name]);
				queue.push(to);
			}
		}
		if (blind > 0) {
			unknown(`no path from ${className(start)}, but ${blind} edges it reached go to nodes ${where} lacks`);
		}
		return { path: undefined, stops: [...stops] };
	};
	const fromKept = path(keptNode, NOT_CROSSED);
	return { fromKept: fromKept.path, keptStops: fromKept.stops, fromRoot: path(root, NOT_CROSSED_FROM_ROOT).path };
}

describe("async job eviction", () => {
	test("leaves nothing but the test's own hold reaching the row it evicted", async () => {
		// Fails when the eviction timer's search closes over the row it evicts (`find(delivery => ... row)`), and when
		// anything else the eviction left holds the row (a timer, a pending reaction): the root then reaches the row.
		const manager = new AsyncJobManager({ retentionMs: 20 });
		managers.push(manager);
		const id = await markedSettledRow(manager, "evicted");
		const kept: unknown[] = [];
		await keepingSearchCallbacks(kept, () => waitForCondition(() => manager.getJob(id) === undefined));
		const heap = readHeap(kept, rowTarget("evicted"));
		console.log(
			`EVICTION-ROW kept ${kept.length}; stops ${heap.keptStops}; from kept ${heap.fromKept}; from root ${heap.fromRoot}`,
		);

		expect(manager.getJob(id)).toBeUndefined();
		expect(heap.fromKept).toBeUndefined();
		expect(heap.fromRoot).toBeUndefined();
	});

	test("control: a kept callback that closes over an evicted row is found holding it", async () => {
		// The checks above can fail: a callback over the row is kept on purpose, as the timer's search kept one.
		const manager = new AsyncJobManager({ retentionMs: 20 });
		managers.push(manager);
		const id = await markedSettledRow(manager, "held");
		const kept: unknown[] = [];
		const hold = (row: object | undefined): void => {
			kept.push(() => row);
		};
		hold(manager.getJob(id));
		await waitForCondition(() => manager.getJob(id) === undefined);
		const heap = readHeap(kept, rowTarget("held"));

		expect(manager.getJob(id)).toBeUndefined();
		expect(heap.fromKept).toBeDefined();
		expect(heap.fromRoot).toBeDefined();
	});
});

const taskAgent: AgentDefinition = {
	name: "task",
	description: "General-purpose task agent",
	systemPrompt: "Do it.",
	source: "bundled",
};
const launchSink: SpeculativeOperationSink = {
	maxInFlight: 2,
	admit: async () => undefined,
	authorizeLaunch: async () => ({ allowed: true }),
	close: () => {},
};
const batchCall: AgentToolCall = { type: "toolCall", id: "tc-batch", name: "task", arguments: {} };
const batchArgs = {
	context: "ctx",
	tasks: [
		{ name: "Alpha", agent: "task", task: "Do A." },
		{ name: "Beta", agent: "task", task: "Do B." },
	],
};

/**
 * Runs a two-item batch `task` call whose runs started while the call streamed, as a model's batch call starts them,
 * and lets both rows settle and be evicted. Returns Alpha's row, still held by the caller, and Beta's tool-output tap.
 */
async function evictedBatchRow(): Promise<{ row: object; otherTap: object }> {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [taskAgent], projectAgentsDir: null });
	const started = new Set<string>();
	const release = Promise.withResolvers<void>();
	const runs = vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		started.add(options.id);
		options.onToolResult?.({ tool: "bash", text: `${options.id} tool output`, isError: false });
		await release.promise;
		const result: SingleResult = {
			index: options.index,
			id: options.id,
			agent: options.agent.name,
			agentSource: "bundled",
			task: options.task,
			exitCode: 0,
			output: "done",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 1,
		};
		return result;
	});
	const manager = new AsyncJobManager({ retentionMs: 20, onJobComplete: () => {} });
	managers.push(manager);
	const session = {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated({ "async.enabled": true, "task.batch": true }),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getAgentId: () => OWNER,
		asyncJobManager: manager,
	} as unknown as ToolSession;
	const tool = await TaskTool.create(session);
	const launch = (await tool.speculation.stream?.open({
		coordinator: launchSink,
		parentToolCallId: batchCall.id,
	})) as TaskLaunchSession | undefined;
	if (!launch) throw new Error("expected a task launch session");
	launch.update(batchCall, JSON.stringify(batchArgs));
	await waitForCondition(() => started.size === 2);
	launch.finalize({ toolCall: batchCall, args: batchArgs });
	await tool.execute(batchCall.id, batchArgs);
	// Both runs were adopted, not started again: the call's spawn list holds them.
	expect(runs).toHaveBeenCalledTimes(2);
	const row = manager.getJob("Alpha");
	const [otherTap] = manager.getJob("Beta")?.widgetInputs?.sources() ?? [];
	if (!row || !otherTap) throw new Error("expected Alpha's row and Beta's tool tap");
	Reflect.set(otherTap, OTHER_RUN_TAP.edge, new OtherRunMarker());
	release.resolve();
	await waitForCondition(() => manager.getJob("Alpha") === undefined && manager.getJob("Beta") === undefined);
	return { row, otherTap };
}

describe("task batch row eviction", () => {
	test("leaves no held row of a finished batch reaching another run of the batch", async () => {
		// Fails when a batch's jobs share a closure over the call's scope (`buildDetails`, `onSettled`): a held row
		// then reaches every adopted run through the call's spawn list.
		const { row, otherTap } = await evictedBatchRow();
		const heap = readHeap([row], OTHER_RUN_TAP, otherTap);
		console.log(`EVICTION-ROW batch: stops ${heap.keptStops}; from the row: ${heap.fromKept}`);

		expect(heap.fromKept).toBeUndefined();
	});
});
