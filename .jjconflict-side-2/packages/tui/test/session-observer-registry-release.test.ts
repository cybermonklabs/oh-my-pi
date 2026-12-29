import { beforeAll, describe, expect, it } from "bun:test";
import type { DescribeContext } from "../src/native/node";
import { activityRowsFromProgress } from "../src/overlays/agent-activity";
import { AgentHubOverlayComponent } from "../src/overlays/agent-hub";
import {
	type EventBusLike,
	SessionObserverRegistry,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "../src/overlays/session-observer-registry";
import { initTheme } from "../src/theme";
import type { AgentProgress } from "../src/tools/task";

beforeAll(async () => {
	await initTheme(false);
});

const ID = "0-Indexer";

/** Observers on a bus that hands every frame to each subscription; returns the emitter. */
function observe(): { observers: SessionObserverRegistry; emit: (channel: string, data: unknown) => void } {
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	const bus: EventBusLike = {
		on(channel, listener) {
			const set = listeners.get(channel) ?? new Set();
			listeners.set(channel, set);
			set.add(listener);
			return () => set.delete(listener);
		},
	};
	const observers = new SessionObserverRegistry();
	observers.subscribeToEventBus(bus, bus);
	return { observers, emit: (channel, data) => listeners.get(channel)?.forEach(listener => listener(data)) };
}

const lifecycle = (status: string) => ({ id: ID, agent: "task", agentSource: "bundled", status, index: 0 });
/** A progress frame carrying a yield payload and current tool arguments, the run data an ended row drops. */
const progress = (status: AgentProgress["status"], toolCount: number) => ({
	index: 0,
	agent: "task",
	agentSource: "bundled",
	progress: {
		index: 0,
		id: ID,
		agent: "task",
		agentSource: "bundled",
		status,
		task: "Index",
		recentTools: [],
		recentOutput: ["Indexed."],
		toolCount,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
		currentToolArgs: "src/index.ts",
		extractedToolData: { yield: [{ large: true }] },
	},
});

/**
 * {@link progress} of a run inside a nested `task` call: it carries that call's in-flight snapshot, which the run's
 * `tool_execution_end` clears; a run aborted inside the call never gets one, so its last frames still carry it.
 */
const insideNestedTask = (status: AgentProgress["status"], toolCount: number) => {
	const frame = progress(status, toolCount);
	const nested = { ...progress("running", 0).progress, id: `${ID}.Child`, task: "Index one package" };
	const inflightTaskDetails = { projectAgentsDir: null, results: [], totalDurationMs: 0, progress: [nested] };
	return { ...frame, progress: { ...frame.progress, currentTool: "task", inflightTaskDetails } };
};

/** The prompt a run was sent, and the spawn's own assignment that the prompt holds again. */
const TASK = "Index every exported symbol under src/";
const ASSIGNMENT = "Index the exported symbols";
/** {@link progress} of a spawn with no description, whose frame carries the task and the assignment. */
const assigned = (status: AgentProgress["status"], toolCount: number) => {
	const frame = progress(status, toolCount);
	return { ...frame, progress: { ...frame.progress, task: TASK, assignment: ASSIGNMENT } };
};

/** The Agent Hub's picker over `observers` and one parked agent {@link ID}. */
function hubOver(observers: SessionObserverRegistry): AgentHubOverlayComponent {
	const parked = {
		id: ID,
		displayName: ID,
		kind: "sub" as const,
		status: "parked" as const,
		session: null,
		sessionFile: null,
		createdAt: 0,
		lastActivity: 0,
	};
	return new AgentHubOverlayComponent({
		observers,
		transcript: {
			stat: () => {
				throw new Error("no transcripts in this test");
			},
			readFrom: () => Promise.reject(new Error("no transcripts in this test")),
			parseEntries: () => [],
		},
		loadPersisted: async () => {},
		hubKeys: [],
		onDone: () => {},
		requestRender: () => {},
		registry: { list: () => [parked], get: id => (id === ID ? parked : undefined), onChange: () => () => {} },
		lifecycle: () => {
			throw new Error("no lifecycle actions in this test");
		},
		irc: { unreadCount: () => 0 },
		activity: { setLive() {}, sync: async () => {}, query: () => [], recent: () => [] },
	});
}

const pickerCx: DescribeContext = {
	cols: 120,
	reduceMotion: false,
	dark: true,
	supports: () => true,
	feature: () => true,
};

describe("SessionObserverRegistry rows of ended runs", () => {
	it("drop each run's yield data and tool arguments once it ends, but keep a running turn's", () => {
		const { observers, emit } = observe();
		const kept = () => observers.getSession(ID)?.progress;
		try {
			// A settled frame for an agent with no row yet (a late flush) makes the row without the run's data.
			emit(TASK_SUBAGENT_PROGRESS_CHANNEL, progress("completed", 1));
			expect(kept()).toMatchObject({ toolCount: 1, recentOutput: ["Indexed."] });
			expect(kept()).not.toHaveProperty("extractedToolData");

			emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("started"));
			emit(TASK_SUBAGENT_PROGRESS_CHANNEL, progress("running", 2));
			expect(kept()?.extractedToolData).toBeDefined();
			expect(kept()?.currentToolArgs).toBe("src/index.ts");

			// The run's end frame, then a late frame of the ended run.
			emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("completed"));
			expect(kept()).not.toHaveProperty("extractedToolData");
			emit(TASK_SUBAGENT_PROGRESS_CHANNEL, progress("completed", 3));
			expect(kept()?.toolCount).toBe(3);
			expect(kept()).not.toHaveProperty("extractedToolData");
			expect(kept()).not.toHaveProperty("currentToolArgs");
		} finally {
			observers.dispose();
		}
	});

	it("drop an ended run's assignment and keep its task, which the hub's row and the activity line show", () => {
		// The task holds the prompt, the assignment again: a finished row keeps only the copy its readers show (the
		// hub's row and the activity line read `task`), while a running row keeps both for the HUD's preview.
		const { observers, emit } = observe();
		const kept = () => observers.getSession(ID)?.progress;
		const hub = hubOver(observers);
		try {
			// A settled frame that makes the row, then a turn, its end and a late frame of the ended turn.
			emit(TASK_SUBAGENT_PROGRESS_CHANNEL, assigned("completed", 1));
			expect(kept()).not.toHaveProperty("assignment");
			emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("started"));
			emit(TASK_SUBAGENT_PROGRESS_CHANNEL, assigned("running", 2));
			expect(kept()?.assignment).toBe(ASSIGNMENT);
			emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("completed"));
			expect(kept()).not.toHaveProperty("assignment");
			emit(TASK_SUBAGENT_PROGRESS_CHANNEL, assigned("completed", 3));
			const ended = kept();
			expect(ended).not.toHaveProperty("assignment");
			expect(ended?.task).toBe(TASK);

			const root = hub.describe(pickerCx);
			const row = root.k === "picker" ? root.p?.items?.find(item => item.id === ID) : undefined;
			const lifecycleLine = ended && activityRowsFromProgress(ended).find(line => line.kind === "lifecycle");
			expect({ hub: row?.detail, activity: lifecycleLine?.summary }).toEqual({ hub: TASK, activity: TASK });
		} finally {
			hub.dispose();
			observers.dispose();
		}
	});

	it("drop the nested task snapshot of a run aborted inside a nested task call", () => {
		// Regression: when a nested `task` call's end never reaches the run monitor (an abort cleanup that outran its
		// grace), the ended row keeps the call's in-flight snapshot (the nested subagents' progress and results) for
		// the rest of the session.
		const { observers, emit } = observe();
		const kept = () => observers.getSession(ID)?.progress;
		try {
			emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("started"));
			emit(TASK_SUBAGENT_PROGRESS_CHANNEL, insideNestedTask("running", 1));
			expect(kept()?.inflightTaskDetails).toBeDefined();

			// The abort's final frame while the row is still live, its end frame, then a late frame of the ended run.
			emit(TASK_SUBAGENT_PROGRESS_CHANNEL, insideNestedTask("aborted", 1));
			emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("aborted"));
			expect(kept()).not.toHaveProperty("inflightTaskDetails");
			emit(TASK_SUBAGENT_PROGRESS_CHANNEL, insideNestedTask("aborted", 2));
			expect(kept()?.toolCount).toBe(2);
			expect(kept()).not.toHaveProperty("inflightTaskDetails");
		} finally {
			observers.dispose();
		}
	}, 15_000);
});
