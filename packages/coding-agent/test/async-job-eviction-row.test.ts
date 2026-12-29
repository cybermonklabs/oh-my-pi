/**
 * A settled row's eviction must leave nothing that closes over the row. The eviction timer hands callbacks to array
 * searches; a callback that closes over the row puts the row in the timer callback's scope, and any pointer to that
 * scope that outlives the call (a pending reaction, a stale stack slot the collector still scans) then keeps the
 * evicted row. A task row's widget inputs reach its batch's subagent runs and their tool-output taps, so one such
 * row kept a finished batch of 20 subagents (about 8 MB of JS heap) for seconds after its rows were gone.
 *
 * Each case keeps every callback given to an array search while the eviction runs, standing in for such a pointer,
 * and reads a heap snapshot for a path from those callbacks to the row. The snapshot holds the callbacks strongly, so
 * the answer does not depend on when the collector runs.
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
/** Node classes a path from the kept callbacks does not cross: they reach everything, a row they hold is not the callbacks' doing. */
const NOT_CROSSED = new Set([
	"GlobalObject",
	"JSGlobalProxy",
	"JSGlobalLexicalEnvironment",
	"JSModuleEnvironment",
	"JSModuleRecord",
	"ModuleRecord",
	"Structure",
	"WeakMap",
	"WeakSet",
	"WeakRef",
	"AsyncJobManager",
]);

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

const EVICTED_ROW: HeapTarget = { edge: "__rowMarker", className: "EvictedRowMarker" };
const OTHER_RUN_TAP: HeapTarget = { edge: "__otherRunMarker", className: "OtherRunMarker" };
const HELD_GLOBAL = "__evictionHeldTarget";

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

/** A settled row with no delivery sink, marked for the snapshot: its result is dead-lettered and the row goes at the retention timer. */
async function markedSettledRow(manager: AsyncJobManager, label: string): Promise<string> {
	const id = manager.register("bash", label, async () => "done", { ownerId: OWNER });
	await waitForCondition(() => manager.getJob(id)?.status === "completed");
	const row = manager.getJob(id);
	if (!row) throw new Error(`no row ${id}`);
	Reflect.set(row, "__rowMarker", new EvictedRowMarker());
	return id;
}

interface HeapReading {
	/** Whether the snapshot holds the target at all. */
	targetPresent: boolean;
	/** The path from the kept values to the target, if one exists. */
	fromKept: string | undefined;
	/** The shortest path from the snapshot's root to the target, if one exists. */
	fromRoot: string | undefined;
}

/**
 * Reads a heap snapshot for paths to the target: from `kept` (held as a global for the snapshot) and from the root.
 * `held`, when given, is held through another global for the snapshot, so the target is in it either way.
 */
function readHeap(kept: unknown[], target: HeapTarget = EVICTED_ROW, held?: object): HeapReading {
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
	for (let e = 0; e + 3 < snap.edges.length; e += 4) {
		const from = index.get(snap.edges[e]!);
		const to = index.get(snap.edges[e + 1]!);
		if (from === undefined || to === undefined) continue;
		const type = snap.edgeTypes[snap.edges[e + 2]!];
		const data = snap.edges[e + 3]!;
		const name =
			type === "Index" ? `[${data}]` : type === "Property" || type === "Variable" ? snap.edgeNames[data]! : "(i)";
		out[from]!.push([to, name]);
	}
	let row = -1;
	let keptNode = -1;
	for (let i = 0; i < count; i++) {
		for (const [to, name] of out[i]!) {
			if (name === target.edge && className(to) === target.className) row = i;
			if (name === KEPT_GLOBAL) keptNode = to;
		}
	}
	const path = (start: number, crossAll: boolean): string | undefined => {
		if (start < 0 || row < 0) return undefined;
		const back = new Map<number, [number, string]>([[start, [-1, ""]]]);
		const queue = [start];
		for (let head = 0; head < queue.length; head++) {
			const node = queue[head]!;
			if (node === row) {
				const steps: string[] = [];
				for (let at = row; at !== start; at = back.get(at)![0])
					steps.unshift(`${back.get(at)![1]} > ${className(at)}`);
				return [className(start), ...steps].join(" > ");
			}
			if (node !== start && !crossAll && NOT_CROSSED.has(className(node))) continue;
			for (const [to, name] of out[node]!) {
				if (back.has(to)) continue;
				back.set(to, [node, name]);
				queue.push(to);
			}
		}
		return undefined;
	};
	const root = index.get(0) ?? -1;
	return { targetPresent: row >= 0, fromKept: path(keptNode, false), fromRoot: path(root, true) };
}

describe("async job eviction", () => {
	test("leaves no callback it handed to a search holding the row it evicted", async () => {
		// Fails when the eviction timer's search closes over the row it evicts (`find(delivery => ... row)`).
		const manager = new AsyncJobManager({ retentionMs: 20 });
		managers.push(manager);
		const id = await markedSettledRow(manager, "evicted");
		const kept: unknown[] = [];
		await keepingSearchCallbacks(kept, () => waitForCondition(() => manager.getJob(id) === undefined));
		const heap = readHeap(kept);
		console.log(
			`EVICTION-ROW kept ${kept.length} callbacks; row present ${heap.targetPresent}; from root: ${heap.fromRoot}`,
		);

		expect(manager.getJob(id)).toBeUndefined();
		expect(heap.fromKept).toBeUndefined();
	});

	test("control: a kept callback that closes over an evicted row is found holding it", async () => {
		// The check above can fail: a callback over the row is kept on purpose, as the timer's search kept one.
		const manager = new AsyncJobManager({ retentionMs: 20 });
		managers.push(manager);
		const id = await markedSettledRow(manager, "held");
		const kept: unknown[] = [];
		const hold = (row: object | undefined): void => {
			kept.push(() => row);
		};
		hold(manager.getJob(id));
		await waitForCondition(() => manager.getJob(id) === undefined);
		const heap = readHeap(kept);

		expect(manager.getJob(id)).toBeUndefined();
		expect(heap.targetPresent).toBe(true);
		expect(heap.fromKept).toBeDefined();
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
		console.log(`EVICTION-ROW batch: other run's tap present ${heap.targetPresent}; from the row: ${heap.fromKept}`);

		expect(heap.targetPresent).toBe(true);
		expect(heap.fromKept).toBeUndefined();
	});
});
