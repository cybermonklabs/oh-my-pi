/**
 * A finished subagent's observer row leaves the TUI once the agent has ended, and a frame that arrives after that
 * brings no row back; what the row showed stays on the agent's registry record, written when its run ends.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { bindObserverRowsToParks } from "@oh-my-pi/pi-coding-agent/modes/observer-park-binding";
import { type AgentRef, AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { recordRunSummary } from "@oh-my-pi/pi-coding-agent/task/run-record";
import { hubModelRole, hubTaskText } from "@oh-my-pi/pi-tui/overlays/agent-hub-projection";
import { modelChip } from "@oh-my-pi/pi-tui/overlays/agent-hub-renderer";
import { agentStats } from "@oh-my-pi/pi-tui/overlays/agent-transcript-viewer";
import {
	type EventBusLike,
	SessionObserverRegistry,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-tui/overlays/session-observer-registry";
import type { AgentProgress } from "@oh-my-pi/pi-tui/tools/task";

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

/** A lifecycle frame of `id`, as the task executor sends it. */
function lifecycleOf(
	id: string,
	status: SubagentLifecyclePayload["status"],
	parentToolCallId?: string,
): SubagentLifecyclePayload {
	return { id, agent: "task", agentSource: "bundled", description: `Run ${id}`, status, index: 0, parentToolCallId };
}

/** A progress frame of `progress.id`, as the task executor sends it. */
function progressFrame(progress: AgentProgress, parentToolCallId?: string): SubagentProgressPayload {
	return {
		index: 0,
		agent: "task",
		agentSource: "bundled",
		task: progress.task,
		parentToolCallId,
		progress: { ...progress },
	};
}

/** A turn of `progress.id` starting, then its progress frame, as the task executor sends them. */
function startTurn(
	emit: (channel: string, data: unknown) => void,
	progress: AgentProgress,
	parentToolCallId?: string,
): void {
	emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycleOf(progress.id, "started", parentToolCallId));
	emit(TASK_SUBAGENT_PROGRESS_CHANNEL, progressFrame(progress, parentToolCallId));
}

/** One run of `progress.id` to its end, as the task executor sends its frames and writes the record. */
function finishRun(
	registry: AgentRegistry,
	emit: (channel: string, data: unknown) => void,
	progress: AgentProgress,
	parentToolCallId?: string,
): void {
	startTurn(emit, progress, parentToolCallId);
	recordRunSummary(registry, progress.id, progress);
	emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycleOf(progress.id, "completed", parentToolCallId));
}

/** Registers the subagent `id` as the task executor's session does when it spawns it. */
function spawn(registry: AgentRegistry, id: string, sessionFile: string | null): void {
	registry.register({ id, displayName: "task", kind: "sub", parentId: MAIN_AGENT_ID, session: null, sessionFile });
}

/** A host's reading of whether an agent has a session file, as `InteractiveMode` gives the binding. */
function hostHasSessionFile(ref: AgentRef): boolean {
	return ref.sessionFile !== null;
}

function rowIds(observers: SessionObserverRegistry): string[] {
	return observers.getSessions().map(row => row.id);
}

describe("observer rows of ended agents", () => {
	it("leave when the agent parks or leaves the registry, after the pending reconcile, with their list places", () => {
		// Regression: every finished subagent's row stays in the TUI for the whole session; or a row leaves before
		// the todo reconcile its run's end scheduled has read it, so the matching todo stays open; or a revived
		// agent's row keeps its first run's place in the hub and HUD lists, or a sibling's row loses its place.
		const registry = new AgentRegistry();
		const { observers, emit } = observe();
		const rowsBeforeRemove: string[][] = [];
		const unbind = bindObserverRowsToParks(registry, observers, hostHasSessionFile, () => {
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
			registry.setStatus("Worker", "running");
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

	it("leave when an agent with no session file is set aborted, as its worker's exit ends it", () => {
		// Regression: an agent with no session file ends `aborted` when its worker exits, where a normal park sets
		// `parked`, so its row stays in the TUI for the whole session.
		const registry = new AgentRegistry();
		const { observers, emit } = observe();
		const rowsBeforeRemove: string[][] = [];
		const unbind = bindObserverRowsToParks(registry, observers, hostHasSessionFile, () => {
			rowsBeforeRemove.push(rowIds(observers));
		});
		try {
			spawn(registry, "InMemory", null);
			spawn(registry, "Helper", path.join(artifacts, "Helper.jsonl"));
			finishRun(registry, emit, progressOf("InMemory"), "call-1");
			finishRun(registry, emit, progressOf("Helper"), "call-2");
			expect(rowIds(observers)).toEqual(["InMemory", "Helper"]);

			registry.setStatus("InMemory", "aborted");
			expect(rowsBeforeRemove).toEqual([["InMemory", "Helper"]]);
			expect(rowIds(observers)).toEqual(["Helper"]);
		} finally {
			unbind();
			observers.dispose();
		}
	}, 15_000);

	it("stay for an agent killed with a session file, which can still resume, as the host or its guest says", () => {
		// Regression: a kill sets `aborted` too, but an agent killed with a session file can still resume, so
		// dropping its row loses it from the hub and HUD; a collaboration guest's mirror holds the host's agents with
		// no session file, so reading the ref's own file there drops the row of every killed agent.
		const registry = new AgentRegistry();
		const { observers, emit } = observe();
		const rowsBeforeRemove: string[][] = [];
		// Whether each agent has a session file, as the host's snapshots tell a guest.
		const hostSnapshot: Record<string, boolean> = { Killed: true, Mirrored: true };
		const unbind = bindObserverRowsToParks(
			registry,
			observers,
			ref => hostSnapshot[ref.id] === true,
			() => {
				rowsBeforeRemove.push(rowIds(observers));
			},
		);
		try {
			spawn(registry, "Killed", path.join(artifacts, "Killed.jsonl"));
			// A guest's mirror of a host agent that has a transcript.
			spawn(registry, "Mirrored", null);
			finishRun(registry, emit, progressOf("Killed"), "call-1");
			finishRun(registry, emit, progressOf("Mirrored"), "call-2");

			registry.setStatus("Killed", "aborted", registry.get("Killed"));
			registry.setStatus("Mirrored", "aborted", registry.get("Mirrored"));
			expect([registry.get("Killed")?.status, registry.get("Mirrored")?.status]).toEqual(["aborted", "aborted"]);
			expect(rowsBeforeRemove).toEqual([]);
			expect(rowIds(observers)).toEqual(["Killed", "Mirrored"]);
		} finally {
			unbind();
			observers.dispose();
		}
	}, 15_000);
});

describe("observer frames after an agent has ended", () => {
	it("bring no row back with a failed frame after the agent parked, which the pending reconcile reads first", () => {
		// Regression: a `failed` frame that reaches the observer after the agent parked (a worker's lost run result)
		// makes the row again, for the rest of the session; or the row leaves before the todo reconcile has read the
		// failure.
		const registry = new AgentRegistry();
		const { observers, emit } = observe();
		const statusesBeforeRemove: (string | undefined)[] = [];
		const unbind = bindObserverRowsToParks(registry, observers, hostHasSessionFile, () => {
			statusesBeforeRemove.push(observers.getSession("Worker")?.status);
		});
		try {
			spawn(registry, "Worker", path.join(artifacts, "Worker.jsonl"));
			finishRun(registry, emit, progressOf("Worker"));
			registry.setStatus("Worker", "parked");
			expect(rowIds(observers)).toEqual([]);

			emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycleOf("Worker", "failed"));
			expect(statusesBeforeRemove).toEqual(["completed", "failed"]);
			expect(rowIds(observers)).toEqual([]);
		} finally {
			unbind();
			observers.dispose();
		}
	}, 15_000);

	it("bring no row back with the last frames of a keepAlive: false run, after the observer's notice of each", () => {
		// Regression: a `keepAlive: false` run unregisters its agent, then sends its last progress frame and its end
		// frame; each makes the row again (the progress one with the run's whole yield data) for the rest of the
		// session; or the row leaves before the observer's listeners hear the end frame, so the todo reconcile never
		// sees it.
		const registry = new AgentRegistry();
		const { observers, emit } = observe();
		const heard: string[] = [];
		observers.onChange(kind => {
			heard.push(kind);
		});
		const unbind = bindObserverRowsToParks(registry, observers, hostHasSessionFile, () => {
			heard.push(`beforeRemove:${observers.getSession("Helper")?.status}`);
		});
		try {
			spawn(registry, "Helper", null);
			startTurn(emit, progressOf("Helper", { status: "running" }));
			registry.unregister("Helper");
			expect(rowIds(observers)).toEqual([]);

			heard.length = 0;
			emit(
				TASK_SUBAGENT_PROGRESS_CHANNEL,
				progressFrame(progressOf("Helper", { extractedToolData: { yield: [{ large: true }] } })),
			);
			expect(rowIds(observers)).toEqual([]);
			emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycleOf("Helper", "completed"));
			expect(rowIds(observers)).toEqual([]);
			// Each frame's notice, then the row's removal: the reconcile reads the run's end before the row goes.
			expect(heard).toEqual([
				"progress",
				"beforeRemove:active",
				"lifecycle",
				"lifecycle",
				"beforeRemove:completed",
				"lifecycle",
			]);
		} finally {
			unbind();
			observers.dispose();
		}
	}, 15_000);

	it("keep the row a revive's started frame makes after the agent parked, before or after its status changes", () => {
		// Regression: a revived agent's next turn shows no row in the hub or HUD because its agent was parked when
		// the turn's first frames arrived.
		const registry = new AgentRegistry();
		const { observers, emit } = observe();
		const unbind = bindObserverRowsToParks(registry, observers, hostHasSessionFile, () => {});
		try {
			spawn(registry, "Worker", path.join(artifacts, "Worker.jsonl"));
			finishRun(registry, emit, progressOf("Worker"));
			registry.setStatus("Worker", "parked");
			expect(rowIds(observers)).toEqual([]);

			// The revived turn's start reaches the observer while the registry still says `parked`.
			emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycleOf("Worker", "started"));
			expect(rowIds(observers)).toEqual(["Worker"]);
			registry.setStatus("Worker", "running");
			emit(TASK_SUBAGENT_PROGRESS_CHANNEL, progressFrame(progressOf("Worker", { status: "running" })));
			expect(observers.getSession("Worker")?.status).toBe("active");
		} finally {
			unbind();
			observers.dispose();
		}
	}, 15_000);

	it("keep a row its started frame made for an agent the registry does not hold yet, as a collaboration guest's", () => {
		// Regression: a collaboration guest's registry learns of a host agent from snapshots sent up to 100 ms after
		// that agent's frames, so a live subagent's row would leave on its next progress frame.
		const registry = new AgentRegistry();
		const { observers, emit } = observe();
		const unbind = bindObserverRowsToParks(registry, observers, hostHasSessionFile, () => {});
		try {
			startTurn(emit, progressOf("HostWorker", { status: "running" }));
			emit(TASK_SUBAGENT_PROGRESS_CHANNEL, progressFrame(progressOf("HostWorker", { status: "running" })));
			expect(observers.getSession("HostWorker")?.status).toBe("active");
		} finally {
			unbind();
			observers.dispose();
		}
	}, 15_000);
});

describe("an agent's registry record", () => {
	it("keeps its run's one-line description, model and metrics at run end, the description one bounded line", () => {
		// Regression: a parked agent's record names no task, model, role or usage once its row leaves; or it keeps
		// the task text, or a description too long for a hub row; or a later run's write drops the park's cumulative
		// bill.
		const registry = new AgentRegistry();
		spawn(registry, "Worker", path.join(artifacts, "Worker.jsonl"));
		spawn(registry, "Worker.Child", null);

		recordRunSummary(
			registry,
			"Worker",
			progressOf("Worker", {
				description: "Index the repository\nthen report each exported symbol",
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
			description: "Index the repository",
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

		// The park's cumulative bill, then a second run whose description is longer than a hub row shows.
		registry.setHistory("Worker", { directCost: 0.4 }, path.join(artifacts, "Worker.jsonl"));
		const label = `Index ${"one more package, ".repeat(40)}`;
		recordRunSummary(registry, "Worker", progressOf("Worker", { description: `${label}\nthen stop`, toolCount: 9 }));
		const history = registry.get("Worker")?.history;
		expect(history).toMatchObject({ directCost: 0.4, metrics: { tools: 9 } });
		const kept = history?.description ?? "";
		expect([...kept]).toHaveLength(200);
		expect(label.startsWith(kept.slice(0, -1))).toBe(true);

		// A run with no description leaves the record none: it never takes the task text.
		recordRunSummary(registry, "Worker.Child", progressOf("Worker.Child", { description: undefined }));
		expect(registry.get("Worker.Child")?.history?.description).toBeUndefined();
	}, 15_000);
});

describe("a parked agent with no observer row", () => {
	it("shows its record's task, role, model and stats, and an observed turn's own first", () => {
		// Regression: once a parked agent's row leaves, its Agent Hub row shows no task, role or model badge and its
		// transcript viewer shows no tool count, time, context gauge or cost; or a revived turn's row shows the
		// parked record instead of the turn.
		const registry = new AgentRegistry();
		const { observers, emit } = observe();
		const unbind = bindObserverRowsToParks(registry, observers, hostHasSessionFile, () => {});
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
			expect(observers.getSession("Worker")).toBeUndefined();

			expect(hubTaskText(ref, undefined)).toBe("Index the repository");
			expect(hubModelRole(ref, undefined)).toBe("smol");
			expect(modelChip(ref, undefined)).toMatchObject({ text: "claude-sonnet-4-5", fallback: false });
			expect(agentStats(undefined, ref.history)).toMatchObject({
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
			registry.setStatus("Worker", "running");
			startTurn(emit, turn);
			const observed = observers.getSession("Worker");
			expect(hubTaskText(ref, observed)).toBe("Index the repository again");
			expect(hubModelRole(ref, observed)).toBe("slow");
			expect(modelChip(ref, observed)).toMatchObject({ text: "gpt-5" });
			expect(agentStats(observed?.progress, ref.history)).toMatchObject({ tools: 1, cost: 0.01, durationMs: 500 });
		} finally {
			unbind();
			observers.dispose();
		}
	}, 15_000);
});
