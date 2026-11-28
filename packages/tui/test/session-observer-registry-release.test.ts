import { describe, expect, it } from "bun:test";
import {
	type EventBusLike,
	SessionObserverRegistry,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "../src/overlays/session-observer-registry";
import { becomesCollectible } from "./gc";

const ID = "0-Indexer";
const DESCRIPTION = "Index the repository";

/** An event bus with every listener per channel, so the registry's two subscriptions both receive each frame. */
function createBus(): { bus: EventBusLike; emit: (channel: string, data: unknown) => void } {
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
	const emit = (channel: string, data: unknown): void => {
		for (const listener of listeners.get(channel) ?? []) listener(data);
	};
	return { bus, emit };
}

function lifecycle(status: SubagentLifecyclePayload["status"]): SubagentLifecyclePayload {
	return { id: ID, agent: "task", agentSource: "bundled", description: DESCRIPTION, status, index: 0 };
}

/**
 * Runs one subagent from start to completion through `emit`: a progress frame
 * whose `extractedToolData.yield` holds a large result, as the task executor
 * sends it. Returns only a weak reference to that result.
 */
function runSubagentToCompletion(emit: (channel: string, data: unknown) => void): WeakRef<object> {
	const yielded = {
		summary: "indexed ".repeat(128 * 1024),
		files: Array.from({ length: 4096 }, (_, line) => ({ path: `src/file-${line}.ts`, symbols: line })),
	};
	const task = `Index every source file.\n${"context line\n".repeat(4096)}`;
	const assignment = `Report each exported symbol.\n${"constraint line\n".repeat(4096)}`;
	emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("started"));
	emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
		index: 0,
		agent: "task",
		agentSource: "bundled",
		task,
		assignment,
		progress: {
			index: 0,
			id: ID,
			agent: "task",
			agentSource: "bundled",
			status: "completed",
			task,
			assignment,
			description: DESCRIPTION,
			recentTools: [],
			recentOutput: [],
			toolCount: 7,
			requests: 3,
			tokens: 12_000,
			contextTokens: 9_000,
			cost: 0.25,
			durationMs: 4_000,
			extractedToolData: { yield: [yielded] },
		},
	} satisfies SubagentProgressPayload);
	emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("completed"));
	return new WeakRef(yielded);
}

describe("SessionObserverRegistry after a subagent completes", () => {
	it("releases the subagent's yield payload", async () => {
		// Regression: the registry keeps every finished subagent's last progress
		// frame, so each `yield` payload and nested task result stays in memory
		// until the session switches, and every further subagent run adds more.
		const registry = new SessionObserverRegistry();
		const { bus, emit } = createBus();
		registry.subscribeToEventBus(bus, bus);
		try {
			const yielded = runSubagentToCompletion(emit);

			expect(await becomesCollectible(yielded)).toBe(true);
			// The release is not a dropped row: the finished agent stays listed.
			expect(registry.getSession(ID)?.status).toBe("completed");
		} finally {
			registry.dispose();
		}
	}, 15_000);

	it("keeps the subagent's status, label and progress counters", () => {
		// Regression: the Agent Hub row of a finished subagent loses its status,
		// label, tool count, time, cost or context gauge.
		const registry = new SessionObserverRegistry();
		const { bus, emit } = createBus();
		registry.subscribeToEventBus(bus, bus);
		try {
			runSubagentToCompletion(emit);

			const entry = registry.getSession(ID);
			expect(entry).toMatchObject({ status: "completed", label: DESCRIPTION, description: DESCRIPTION });
			expect(entry?.progress).toMatchObject({ toolCount: 7, durationMs: 4_000, cost: 0.25, contextTokens: 9_000 });
		} finally {
			registry.dispose();
		}
	}, 15_000);
});
