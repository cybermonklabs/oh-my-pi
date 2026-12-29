import { afterEach, expect, it, vi } from "bun:test";
import {
	type MemoryTranscriptState,
	memoryTranscriptReducer,
} from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { coreReducers } from "@oh-my-pi/pi-coding-agent/session/core-reducers";
import { dateCwdPlacementsReducer } from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import { scheduledPromptsReducer } from "@oh-my-pi/pi-coding-agent/session/scheduled-prompts";
import { type CompactionEntry, USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	captureSessionReducer,
	fullReadSessionReducer,
	registerSessionReducer,
	type SessionReducer,
	SessionReducerReads,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { todoReducer } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { isRecord, stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { assistantMsg, userMsg } from "../utilities";

afterEach(() => vi.restoreAllMocks());

function turns(session: SessionManager, count: number, from = 0): string[] {
	const ids: string[] = [];
	for (let turn = from; turn < from + count; turn++) {
		ids.push(session.appendMessage(userMsg(`prompt ${turn}`)));
		session.appendMessage(assistantMsg(`reply ${turn}`));
	}
	return ids;
}

/** Twenty turns, a compaction with a resume record that keeps the last five, and five turns after it. */
function compactedSession(): SessionManager {
	const session = SessionManager.inMemory();
	const prompts = turns(session, 20);
	const compaction = session.appendCompaction("Summary of the first turns", undefined, prompts[15], 1_000);
	expect((session.getEntry(compaction) as CompactionEntry).resume).toBeDefined();
	turns(session, 5, 20);
	return session;
}

function countingReducer(id: string): SessionReducer<{ count: number }, number> {
	return {
		id,
		version: 1,
		scope: "file",
		retains: "the count of entries",
		init: () => ({ count: 0 }),
		step(state) {
			state.count++;
		},
		read: state => state.count,
		validate: (state): state is { count: number } => isRecord(state) && typeof state.count === "number",
	};
}

function readStepping<T>(read: () => T): { value: T; stepped: string[] } {
	const steps = coreReducers().map(reducer => ({ id: reducer.id, step: vi.spyOn(reducer, "step") }));
	const value = read();
	const stepped = steps.filter(({ step }) => step.mock.calls.length > 0).map(({ id }) => id);
	vi.restoreAllMocks();
	return { value, stepped };
}

/**
 * The journal entries of the memory transcript states `read` steps that are still alive after a full collection once
 * it returned: what the session keeps of them, the test holding each only weakly.
 */
async function memoryJournalHeld(read: () => void): Promise<number> {
	const states: WeakRef<MemoryTranscriptState>[] = [];
	const seen = new WeakSet<MemoryTranscriptState>();
	const step = memoryTranscriptReducer.step;
	memoryTranscriptReducer.step = (state, entry, context) => {
		if (!seen.has(state)) {
			seen.add(state);
			states.push(new WeakRef(state));
		}
		step.call(memoryTranscriptReducer, state, entry, context);
	};
	try {
		read();
	} finally {
		memoryTranscriptReducer.step = step;
	}
	// A WeakRef keeps its target until the current task ends: let one end, with no timer, before collecting.
	const { promise: taskEnded, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	await taskEnded;
	Bun.gc(true);
	return states.reduce((held, state) => held + (state.deref()?.journal.length ?? 0), 0);
}

function todoList(task: string): TodoPhase[] {
	return [{ name: "Work", tasks: [{ content: task, status: "in_progress" }] }];
}

it("folds a core reducer read for the first time over only the entries appended since another's, and holds no memory transcript before its own read", async () => {
	const session = compactedSession();
	const now = Date.now();
	// An unrelated core read must not keep the memory backends' per-entry transcript journal.
	expect(await memoryJournalHeld(() => session.readReducer(dateCwdPlacementsReducer, undefined, now))).toBe(0);
	turns(session, 2, 25);
	const pathSteps = vi.spyOn(todoReducer, "step");
	const fileSteps = vi.spyOn(scheduledPromptsReducer, "step");
	const todo = session.readReducer(todoReducer, undefined, now);
	const scheduled = session.readReducer(scheduledPromptsReducer, undefined, now);
	expect({ path: pathSteps.mock.calls.length, file: fileSteps.mock.calls.length }).toEqual({ path: 4, file: 4 });
	vi.restoreAllMocks();
	const entries = session.getEntries();
	const branch = session.getLoadedBranch();
	expect(todo).toEqual(fullReadSessionReducer(todoReducer, entries, branch, now, undefined));
	expect(scheduled).toEqual(fullReadSessionReducer(scheduledPromptsReducer, entries, branch, now, undefined));
	// Each core reducer's state as the session's read hands it over, and as a fold of that reducer alone from the record.
	for (const reducer of coreReducers()) {
		vi.spyOn(reducer, "read").mockImplementation(state => stringifyDeepJson(state));
	}
	const read = Object.fromEntries(
		coreReducers().map(reducer => [reducer.id, session.readReducer(reducer, undefined as never, now)]),
	);
	vi.restoreAllMocks();
	const alone = Object.fromEntries(
		coreReducers().map(reducer => [
			reducer.id,
			stringifyDeepJson(captureSessionReducer(reducer, entries, branch, now, session.getSessionId())),
		]),
	);
	expect(read).toEqual(alone);
});

it("leaves an owned and a non-core host reducer to their own reads", () => {
	const host = countingReducer("shared-fold.host");
	const owned = countingReducer("shared-fold.owned");
	registerSessionReducer(host);
	registerSessionReducer(owned, { owner: "/extensions/shared-fold-owned.ts" });
	const session = compactedSession();
	const hostSteps = vi.spyOn(host, "step");
	const ownedSteps = vi.spyOn(owned, "step");
	session.readReducer(dateCwdPlacementsReducer);
	expect({ host: hostSteps.mock.calls.length, owned: ownedSteps.mock.calls.length }).toEqual({ host: 0, owned: 0 });
	vi.restoreAllMocks();
	expect(session.readReducer(host)).toBe(session.getEntries().length);
	expect(session.readReducer(owned)).toBe(session.getEntries().length);
});

it("drops a reducer whose step throws from the shared pass", () => {
	// No resume record: the read folds from init, with no record to fall back from.
	const session = SessionManager.inMemory();
	turns(session, 10);
	const now = Date.now();
	vi.spyOn(todoReducer, "step").mockImplementation(() => {
		throw new Error("a broken step");
	});
	const placements = session.readReducer(dateCwdPlacementsReducer, undefined, now);
	vi.restoreAllMocks();
	const entries = session.getEntries();
	const branch = session.getLoadedBranch();
	expect(placements).toEqual(fullReadSessionReducer(dateCwdPlacementsReducer, entries, branch, now, undefined));
	expect(session.readReducer(todoReducer, undefined, now)).toEqual(
		fullReadSessionReducer(todoReducer, entries, branch, now, undefined),
	);
});

it("hands the core reducers folded together at most one step context per entry", () => {
	const session = SessionManager.inMemory();
	turns(session, 20);
	const entries = session.getEntries();
	const steps = coreReducers().map(reducer => vi.spyOn(reducer, "step"));
	// No record to start from: the first read of a core reducer folds every core reducer from init over every entry.
	new SessionReducerReads(coreReducers()).read(
		dateCwdPlacementsReducer,
		entries,
		session.getLoadedBranch(),
		"revision",
		Date.now(),
		undefined,
		true,
		() => false,
		session.getSessionId(),
	);
	const contexts = steps.flatMap(step => step.mock.calls.map(([, , context]) => context));
	vi.restoreAllMocks();
	expect(contexts.length).toBeGreaterThan(2 * entries.length);
	expect(
		new Set(contexts).size,
		`${contexts.length} steps of ${steps.length} reducers over ${entries.length} entries`,
	).toBeLessThanOrEqual(entries.length);
});

it("folds only the core reducer read after the branch moves to another leaf", () => {
	const session = compactedSession();
	session.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: todoList("the first branch's task") });
	const leaf = session.getLeafId()!;
	session.branch(session.getLoadedBranch().findLast(entry => entry.type === "compaction")!.id);
	session.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: todoList("the second branch's task") });
	turns(session, 2, 25);
	const now = Date.now();
	expect(session.readReducer(dateCwdPlacementsReducer, undefined, now)).toEqual(
		fullReadSessionReducer(dateCwdPlacementsReducer, session.getEntries(), session.getLoadedBranch(), now, undefined),
	);
	expect(session.readReducer(todoReducer, undefined, now)).toEqual({
		phases: todoList("the second branch's task"),
		hud: undefined,
	});
	session.branch(leaf);
	const todo = readStepping(() => session.readReducer(todoReducer, undefined, now));
	expect(todo.stepped).toEqual([todoReducer.id]);
	expect(todo.value).toEqual({ phases: todoList("the first branch's task"), hud: undefined });
	expect(todo.value).toEqual(
		fullReadSessionReducer(todoReducer, session.getEntries(), session.getLoadedBranch(), now, undefined),
	);
});

it("folds only the core reducer read after a compaction is written", async () => {
	const session = SessionManager.create("/project", "/sessions", new MemorySessionStorage(), {
		suppressBreadcrumb: true,
	});
	const prompts = turns(session, 10);
	session.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: todoList("the saved task") });
	const opened = Date.now();
	expect(session.readReducer(dateCwdPlacementsReducer, undefined, opened)).toEqual(
		fullReadSessionReducer(
			dateCwdPlacementsReducer,
			session.getEntries(),
			session.getLoadedBranch(),
			opened,
			undefined,
		),
	);
	session.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: todoList("the changed task") });
	session.appendCompaction("Summary of the first turns", undefined, prompts[5], 1_000);
	const now = Date.now();
	const todo = readStepping(() => session.readReducer(todoReducer, undefined, now));
	expect(todo.stepped).toEqual([todoReducer.id]);
	expect(todo.value).toEqual({ phases: todoList("the changed task"), hud: undefined });
	expect(todo.value).toEqual(
		fullReadSessionReducer(todoReducer, session.getEntries(), session.getLoadedBranch(), now, undefined),
	);
	await session.close();
});

it("folds only the core reducer read after a restore of the same session's state", () => {
	const session = compactedSession();
	session.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: todoList("the restored task") });
	const now = Date.now();
	expect(session.readReducer(dateCwdPlacementsReducer, undefined, now)).toEqual(
		fullReadSessionReducer(dateCwdPlacementsReducer, session.getEntries(), session.getLoadedBranch(), now, undefined),
	);
	session.restoreState(session.captureState());
	const todo = readStepping(() => session.readReducer(todoReducer, undefined, now));
	expect(todo.stepped).toEqual([todoReducer.id]);
	expect(todo.value).toEqual({ phases: todoList("the restored task"), hud: undefined });
	expect(todo.value).toEqual(
		fullReadSessionReducer(todoReducer, session.getEntries(), session.getLoadedBranch(), now, undefined),
	);
});
