/**
 * A finished subagent's observer row leaves the TUI when the agent parks; what the row showed stays on the agent's
 * registry record, written when its run ends, and the subagent tree's cost total finds the agent by the main session
 * its record names.
 */
import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { sumSubagentTreeCost } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { bindObserverRowsToParks } from "@oh-my-pi/pi-coding-agent/modes/observer-park-binding";
import { hubRowMetrics } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/agent-hub-projection";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { recordRunSummary } from "@oh-my-pi/pi-coding-agent/task/run-record";
import {
	type EventBusLike,
	SessionObserverRegistry,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { agentModelRole, agentTask, hubModel } from "@oh-my-pi/pi-coding-agent/ui/overlays/pickers/agent-hub-model";

const ROOT_SESSION_ID = "root-session";
const root = path.resolve("sessions", "root.jsonl");
const artifacts = path.resolve("sessions", "root");

/** Observers subscribed to one bus, and the emitter the task executor's frames go through. */
function observe(): { observers: SessionObserverRegistry; emit: (channel: string, data: unknown) => void } {
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	const bus: EventBusLike = {
		on(channel, listener) {
			let channelListeners = listeners.get(channel);
			if (!channelListeners) {
				channelListeners = new Set();
				listeners.set(channel, channelListeners);
			}
			channelListeners.add(listener);
			return () => channelListeners.delete(listener);
		},
	};
	const observers = new SessionObserverRegistry();
	observers.subscribeToEventBus(bus, bus);
	const emit = (channel: string, data: unknown): void => {
		for (const listener of listeners.get(channel) ?? []) listener(data);
	};
	return { observers, emit };
}

/** The last progress of a run of `id`, as the task executor reports it. */
function progressOf(id: string, overrides: Partial<AgentProgress> = {}): AgentProgress {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		status: "completed",
		task: `Run ${id} over the whole repository.`,
		assignment: `Run ${id} and report every finding.`,
		description: `Run ${id}`,
		recentTools: [],
		recentOutput: [],
		toolCount: 2,
		requests: 1,
		tokens: 1_000,
		cost: 0,
		durationMs: 1_000,
		...overrides,
	};
}

/** A turn of `progress.id` starting, then its progress frame, as the task executor sends them; returns its start. */
function startTurn(
	emit: (channel: string, data: unknown) => void,
	progress: AgentProgress,
	parentToolCallId?: string,
): SubagentLifecyclePayload {
	const started: SubagentLifecyclePayload = {
		id: progress.id,
		agent: "task",
		agentSource: "bundled",
		description: progress.description,
		status: "started",
		index: 0,
		parentToolCallId,
	};
	emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, started);
	emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
		index: 0,
		agent: "task",
		agentSource: "bundled",
		task: progress.task,
		parentToolCallId,
		progress: { ...progress },
	} satisfies SubagentProgressPayload);
	return started;
}

/** One run of `progress.id` to its end, as the task executor sends its frames and writes the record. */
function finishRun(
	registry: AgentRegistry,
	emit: (channel: string, data: unknown) => void,
	progress: AgentProgress,
	parentToolCallId?: string,
): void {
	const started = startTurn(emit, progress, parentToolCallId);
	recordRunSummary(registry, progress.id, progress);
	emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { ...started, status: "completed" } satisfies SubagentLifecyclePayload);
}

/**
 * Registers the subagent `id` as the task executor spawns it: the session registers it, then the executor records
 * the main session it was spawned under.
 */
function spawn(registry: AgentRegistry, id: string, sessionFile: string | null, rootSessionId = ROOT_SESSION_ID): void {
	registry.register({ id, displayName: "task", kind: "sub", parentId: MAIN_AGENT_ID, session: null, sessionFile });
	registry.setHistory(id, { rootSessionId });
}

function treeCost(
	registry: AgentRegistry,
	observers: SessionObserverRegistry,
	rootSessionFile: string | undefined = root,
): number {
	return sumSubagentTreeCost({
		refs: registry.list(),
		observers,
		rootSessionFile,
		rootSessionId: ROOT_SESSION_ID,
		sessionCosts: new WeakMap(),
	}).cost;
}

function rowIds(observers: SessionObserverRegistry): string[] {
	return observers.getSessions().map(row => row.id);
}

describe("observer rows of parked agents", () => {
	it("leave when the agent parks or leaves the registry, after the pending UI sync, with their list places", () => {
		// Regression: every finished subagent's row stays in the TUI for the whole session; or a row leaves before
		// the UI sync its run's end scheduled has read it, so the tray never records how the run ended; or a revived
		// agent's row keeps its first run's place in the hub and HUD lists, or a sibling's row loses its place.
		const registry = new AgentRegistry();
		const { observers, emit } = observe();
		const rowsBeforeRemove: string[][] = [];
		const unbind = bindObserverRowsToParks(registry, observers, () => {
			rowsBeforeRemove.push(rowIds(observers));
		});
		try {
			for (const id of ["Worker", "Helper", "Sibling"]) spawn(registry, id, path.join(artifacts, `${id}.jsonl`));
			finishRun(registry, emit, progressOf("Worker"), "call-1");
			finishRun(registry, emit, progressOf("Helper"), "call-2");
			finishRun(registry, emit, progressOf("Sibling"), "call-1");
			expect(rowIds(observers)).toEqual(["Worker", "Sibling", "Helper"]);

			// A finished agent kept alive keeps its row: the hub's Activity tab reads it.
			registry.setStatus("Worker", "idle");
			expect(observers.getSession("Worker")?.status).toBe("completed");
			expect(rowsBeforeRemove).toEqual([]);

			registry.setStatus("Worker", "parked");
			expect(rowsBeforeRemove).toEqual([["Worker", "Sibling", "Helper"]]);
			// Its sibling of the same call keeps the call's place.
			expect(rowIds(observers)).toEqual(["Sibling", "Helper"]);

			registry.setStatus("Sibling", "parked");
			expect(rowIds(observers)).toEqual(["Helper"]);
			// The call's last row is gone: a revived run's row takes a fresh place, after the rows that stayed.
			finishRun(registry, emit, progressOf("Worker"), "call-1");
			expect(rowIds(observers)).toEqual(["Helper", "Worker"]);

			registry.unregister("Helper");
			expect(rowsBeforeRemove.at(-1)).toEqual(["Helper", "Worker"]);
			expect(rowIds(observers)).toEqual(["Worker"]);
		} finally {
			unbind();
			observers.dispose();
		}
	}, 15_000);

	it("keep a parked agent's cost in its own session's tree total, and no other session's", () => {
		// Regression: once a parked agent's row leaves, the subagent tree's cost drops its spend (one that ran in
		// memory has no transcript to place it by), or counts an agent of another main session that this session's
		// observer happened to see.
		const registry = new AgentRegistry();
		const { observers, emit } = observe();
		const unbind = bindObserverRowsToParks(registry, observers, () => {});
		try {
			spawn(registry, "Worker", path.join(artifacts, "Worker.jsonl"));
			spawn(registry, "InMemory", null);
			// A subagent of an earlier main session's tree, which this session's observer saw run.
			spawn(registry, "Elsewhere", null, "previous-session");
			// Records restored from transcripts written before records named their session: their files decide.
			registry.register({
				id: "Restored",
				displayName: "task",
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				session: null,
				sessionFile: path.join(artifacts, "Restored.jsonl"),
				status: "parked",
				history: { metrics: { tokens: 1, requests: 1, tools: 0, cost: 0.125, durationMs: 0 } },
			});
			registry.register({
				id: "Stray",
				displayName: "task",
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				session: null,
				sessionFile: path.resolve("sessions", "old", "Stray.jsonl"),
				status: "parked",
				history: { metrics: { tokens: 1, requests: 1, tools: 0, cost: 8, durationMs: 0 } },
			});
			finishRun(registry, emit, progressOf("Worker", { cost: 0.25 }));
			finishRun(registry, emit, progressOf("InMemory", { cost: 0.5 }));
			finishRun(registry, emit, progressOf("Elsewhere", { cost: 4 }));
			expect(treeCost(registry, observers)).toBeCloseTo(0.875, 10);

			for (const id of ["Worker", "InMemory", "Elsewhere"]) registry.setStatus(id, "parked");
			expect(rowIds(observers)).toEqual([]);
			expect(treeCost(registry, observers)).toBeCloseTo(0.875, 10);
		} finally {
			unbind();
			observers.dispose();
		}
	}, 15_000);
});

describe("an agent's registry record", () => {
	it("keeps its run's one-line description, last output line, model and metrics at run end, and its main session through a rebind", () => {
		// Regression: a parked agent's record names no task, outcome, model, role or usage once its row leaves; or it
		// keeps the task text, markdown or a line too long for a card; or a later run's write drops the park's
		// cumulative bill or shows an earlier run's outcome; or a session re-attached on a new transcript loses the
		// main session the record names, so the subagent tree's cost no longer places the agent.
		const registry = new AgentRegistry();
		spawn(registry, "Worker", path.join(artifacts, "Worker.jsonl"));
		spawn(registry, "Worker.Child", null);

		recordRunSummary(
			registry,
			"Worker",
			progressOf("Worker", {
				description: "Index the repository\nthen report each exported symbol",
				// Newest first, as the executor keeps them: the newest line that says something, as plain text.
				recentOutput: ["```", "## **Indexed** `412` symbols in [src](src/index.ts)", "Reading the sources."],
				modelRole: "smol",
				resolvedModel: "openai/gpt-5-mini",
				resolvedModelIsFallback: true,
				toolCount: 7,
				requests: 3,
				tokens: 12_000,
				contextTokens: 9_000,
				contextWindow: 200_000,
				cost: 0.25,
				durationMs: 4_000,
			}),
		);
		expect(registry.get("Worker")?.history).toMatchObject({
			rootSessionId: ROOT_SESSION_ID,
			description: "Index the repository",
			outcome: "Indexed 412 symbols in src",
			modelRole: "smol",
			resolvedModel: "openai/gpt-5-mini",
			resolvedModelIsFallback: true,
			metrics: {
				tokens: 12_000,
				requests: 3,
				tools: 7,
				cost: 0.25,
				durationMs: 4_000,
				contextTokens: 9_000,
				contextWindow: 200_000,
			},
		});

		// The park's cumulative bill, then a second run whose last line is longer than a card shows.
		registry.setHistory("Worker", { directCost: 0.4 }, path.join(artifacts, "Worker.jsonl"));
		const long = `Found ${"one more issue, ".repeat(40)}`;
		recordRunSummary(
			registry,
			"Worker",
			progressOf("Worker", { description: "Index it again", recentOutput: [long], toolCount: 9 }),
		);
		expect(registry.get("Worker")?.history).toMatchObject({
			description: "Index it again",
			directCost: 0.4,
			metrics: { tools: 9 },
		});
		const outcome = registry.get("Worker")?.history?.outcome ?? "";
		expect([...outcome]).toHaveLength(200);
		expect(long.startsWith(outcome.slice(0, -1))).toBe(true);

		// A run that said nothing leaves no earlier run's last line on the record.
		recordRunSummary(registry, "Worker", progressOf("Worker", { description: "Index it again", recentOutput: [] }));
		expect(registry.get("Worker")?.history?.outcome).toBeFalsy();

		// A session re-attached on a new transcript starts a new bill, and the agent stays in its main session's tree.
		const replacement = path.join(artifacts, "Worker-replacement.jsonl");
		expect(registry.attachSession("Worker", {} as AgentSessionHandle, replacement)).toBe(true);
		expect(registry.get("Worker")?.history?.directCost).toBeUndefined();
		expect(registry.get("Worker")?.history).toMatchObject({
			rootSessionId: ROOT_SESSION_ID,
			description: "Index it again",
		});

		// A run with no description leaves the record none: it never takes the task text.
		recordRunSummary(registry, "Worker.Child", progressOf("Worker.Child", { description: undefined }));
		expect(registry.get("Worker.Child")?.history?.description).toBeUndefined();
	}, 15_000);
});

describe("a parked agent with no observer row", () => {
	it("shows its record's task, role, model and metrics in the hub, and an observed turn's own first", () => {
		// Regression: once a parked agent's row leaves, its Agent Hub row shows no task, role, model badge, tool
		// count, time, context gauge or cost; or a revived turn's row shows the parked record instead of the turn.
		const registry = new AgentRegistry();
		const { observers, emit } = observe();
		try {
			spawn(registry, "Worker", path.join(artifacts, "Worker.jsonl"));
			finishRun(
				registry,
				emit,
				progressOf("Worker", {
					description: "Index the repository",
					modelRole: "smol",
					resolvedModel: "anthropic/claude-sonnet-4-5",
					toolCount: 7,
					contextTokens: 9_000,
					contextWindow: 200_000,
					cost: 0.25,
					durationMs: 4_000,
				}),
			);
			registry.setStatus("Worker", "parked");
			const ref = registry.get("Worker")!;

			// The hub reads a parked agent whose row has left with no observed session.
			expect(agentTask(ref, undefined)).toBe("Index the repository");
			expect(agentModelRole(ref, undefined)).toBe("smol");
			expect(hubModel(ref, undefined)).toMatchObject({ text: "claude-sonnet-4-5", fallback: false });
			expect(hubRowMetrics(ref, undefined, new WeakMap())).toMatchObject({
				tools: 7,
				contextTokens: 9_000,
				contextWindow: 200_000,
				cost: 0.25,
				durationMs: 4_000,
			});

			const turn = progressOf("Worker", {
				status: "running",
				description: "Index the repository again",
				modelRole: "slow",
				resolvedModel: "openai/gpt-5",
				toolCount: 1,
				cost: 0.01,
				durationMs: 500,
			});
			startTurn(emit, turn);
			const observed = observers.getSession("Worker");
			expect(agentTask(ref, observed)).toBe("Index the repository again");
			expect(agentModelRole(ref, observed)).toBe("slow");
			expect(hubModel(ref, observed)).toMatchObject({ text: "gpt-5" });
			expect(hubRowMetrics(ref, observed, new WeakMap())).toMatchObject({ tools: 1, cost: 0.01, durationMs: 500 });
		} finally {
			observers.dispose();
		}
	}, 15_000);
});

describe("the subagent tree cost of a run with no session", () => {
	it("counts a subagent on a leased temporary transcript that names the current main session", () => {
		// Regression: with no session file (`--no-session`), the subagent tree's cost leaves out every subagent,
		// whose transcripts sit in a temporary lease outside any session tree.
		const registry = new AgentRegistry();
		spawn(registry, "Leased", path.join(os.tmpdir(), "omp-task-0", "Leased.jsonl"));
		recordRunSummary(registry, "Leased", progressOf("Leased", { cost: 0.25 }));
		registry.setStatus("Leased", "parked");

		expect(treeCost(registry, new SessionObserverRegistry(), undefined)).toBeCloseTo(0.25, 10);
	}, 15_000);
});
