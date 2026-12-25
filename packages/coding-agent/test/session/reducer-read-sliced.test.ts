/**
 * A reducer read through `SessionManager.readReducerAsync`, which folds the reducer a slice of the event loop at a
 * time: each core reducer's state and answers equal what a synchronous read gives, on a session of branches,
 * compactions and cold entries, and a compaction appended after the reads stores the same record; a read past a stored
 * state's bound folds every entry from `init()` a slice at a time too; a synchronous read that comes during the fold
 * finishes that fold, so each entry is stepped once; an append, a patch, a branch switch or a history load during the
 * fold leaves the state a synchronous fold of the session as it then is gives.
 */
import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type AnySessionReducer,
	encodeReducerState,
	foldSessionReducer,
	NestedReducerReadError,
	type SessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { memoryTranscriptReducer } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { EVENT_LOOP_SLICE_MS } from "@oh-my-pi/pi-utils/event-loop-slice";
import { CASES } from "./reducer-readers";
import * as r3 from "./resume-record-sequence-fixture";
import { slowSessionText, storedCompaction } from "./resume-record-yield-fixture";

const NOW = Date.parse("2026-12-20T00:00:00.000Z");
const SESSION_ID = "01a1f300-0000-7000-8000-0000000000y4";
const BODY = "x".repeat(4096);
const LINEAR_ENTRIES = 200;
const HOOK_AT = 100;
const PADDING = "test.reducer-read-sliced.padding";
registerCarryRule(PADDING, "none");

let dirs: TempDir[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	setSystemTime();
	for (const dir of dirs) await dir.remove();
	dirs = [];
});

function tempDir(): TempDir {
	const dir = TempDir.createSync("@omp-reducer-read-sliced-");
	dirs.push(dir);
	return dir;
}

function user(content: string) {
	return { role: "user" as const, content, timestamp: Date.now() };
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 10,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 12,
			cost: { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.1 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function work(ms: number): void {
	const end = Bun.nanoseconds() + ms * 1e6;
	while (Bun.nanoseconds() < end) {}
}

function open(file: string): Promise<SessionManager> {
	return SessionManager.open(file, path.dirname(file), new FileSessionStorage(), { suppressBreadcrumb: true });
}

async function turnPerUnit<T>(run: () => Promise<T>): Promise<{ value: T; turns: number }> {
	let turns = 0;
	let running = true;
	const tick = (): void => {
		turns++;
		if (running) setImmediate(tick);
	};
	setImmediate(tick);
	let clock = performance.now();
	const spent = vi.spyOn(performance, "now").mockImplementation(() => (clock += EVENT_LOOP_SLICE_MS));
	try {
		const value = await run();
		return { value, turns };
	} finally {
		spent.mockRestore();
		running = false;
	}
}

function nextTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

async function outcome(read: () => unknown): Promise<unknown> {
	try {
		return { answer: await read() };
	} catch (error) {
		if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
		return { fenced: error.message };
	}
}

function stateReader(reducer: AnySessionReducer, registered: boolean): SessionReducer<unknown, string, void> {
	return {
		...reducer,
		...(!registered && { id: `${reducer.id}.unregistered` }),
		read: state => encodeReducerState(state),
	} as SessionReducer<unknown, string, void>;
}

async function writeGeneratedSession(seed: number): Promise<{ file: string; keptId: string }> {
	const dir = tempDir();
	const writer = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), { suppressBreadcrumb: true });
	writer.appendModelChange("anthropic/a");
	const random = r3.seeded(seed);
	for (let step = 1; step <= 75; step++) {
		if (step % 15 === 0) r3.compact(writer, random, step);
		else r3.appendRandom(writer, random, step, true);
		if (step % 10 === 0) {
			writer.appendMessage(user(`cold request ${step} ${BODY}`));
			writer.appendMessage(assistant(`cold answer ${step} ${BODY}`));
		}
	}
	const keptId = writer.appendMessage(user("kept turn"));
	writer.appendMessage(assistant("kept answer"));
	await writer.flush();
	const file = writer.getSessionFile()!;
	await writer.close();
	return { file, keptId };
}

describe("a reducer read a slice of the event loop at a time", () => {
	it("gives each core reducer's state and answers a synchronous read gives, and the same next record", async () => {
		setSystemTime(new Date(NOW));
		const { file, keptId } = await writeGeneratedSession(7);
		const copy = path.join(tempDir().path(), path.basename(file));
		await Bun.write(copy, Bun.file(file));
		const sliced = await open(file);
		const sync = await open(copy);
		try {
			expect(sliced.isHistoryLoaded()).toBe(true);
			const now = Date.now();
			const view = { all: sync.getEntries(), path: sync.getBranch(), now };
			for (const item of CASES) {
				const id = item.reducer.id;
				for (const registered of [true, false]) {
					const reader = stateReader(item.reducer, registered);
					const { value, turns } = await turnPerUnit(() => sliced.readReducerAsync(reader, undefined, now));
					expect(value, `${id} (registered: ${registered}): state`).toBe(sync.readReducer(reader, undefined, now));
					const units = item.reducer.scope === "path" ? view.path.length : view.all.length;
					if (!registered) expect(turns, `${id}: turns`).toBeGreaterThanOrEqual(units);
				}
				for (const [name, query] of Object.entries(item.queries(view))) {
					const { value } = await turnPerUnit(() =>
						outcome(() => sliced.readReducerAsync(item.reducer, query as never, now)),
					);
					expect(value, `${id}/${name}: answer`).toEqual(
						await outcome(() => sync.readReducer(item.reducer, query as never, now)),
					);
				}
			}
			const records = [];
			for (const manager of [sliced, sync]) {
				const id = manager.appendCompaction("summary", undefined, keptId, 100);
				await manager.flush();
				records.push(storedCompaction(await Bun.file(manager.getSessionFile()!).text(), id).resume?.reducers);
				await manager.close();
			}
			expect(records[0]).toBeDefined();
			expect(records[0]).toEqual(records[1]!);
		} finally {
			await sliced.close();
			await sync.close();
		}
	}, 120_000);

	it("folds every entry from init() a slice at a time for a read past a stored state's bound", async () => {
		setSystemTime(new Date(NOW));
		const dir = tempDir();
		const writer = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		const early = writer.appendCustomEntry("test.reducer-read-sliced.early", { note: "before the cut" });
		for (let n = 0; n < 150; n++) {
			writer.appendMessage(user(`before the cut ${n}`));
			writer.appendMessage(assistant(`answer before the cut ${n}`));
		}
		writer.appendCompaction("summary", undefined, writer.appendMessage(user("kept")), 100);
		writer.appendMessage(assistant("kept answer"));
		await writer.flush();
		const file = writer.getSessionFile()!;
		await writer.close();

		const manager = await open(file);
		try {
			expect(manager.isHistoryLoaded()).toBe(true);
			const query = { hasEntry: early, metadataOnly: true };
			const { value, turns } = await turnPerUnit(() => manager.readReducerAsync(memoryTranscriptReducer, query));
			expect(value.hasEntry).toBe(true);
			expect(turns).toBeGreaterThanOrEqual(manager.getEntries().length);
			expect(manager.readReducer(memoryTranscriptReducer, query).hasEntry).toBe(true);
		} finally {
			await manager.close();
		}
	}, 60_000);
});

function seenReducer(id: string) {
	const counts = { steps: 0 };
	const hook: { at?: number; once?: () => void } = {};
	const reducer: SessionReducer<{ seen: [string, boolean, string][] }, [string, boolean, string][], void> = {
		id,
		version: 1,
		scope: "file",
		retains: "every entry",
		init: () => ({ seen: [] }),
		step(state, entry: SessionEntry, { onPath }) {
			counts.steps++;
			if (hook.once && state.seen.length === hook.at) {
				const run = hook.once;
				hook.once = undefined;
				run();
			}
			const text =
				entry.type === "custom_message"
					? JSON.stringify(entry.content)
					: entry.type === "message" && "content" in entry.message
						? JSON.stringify(entry.message.content)
						: "";
			state.seen.push([entry.id, onPath, text]);
		},
		read: state => state.seen.map(seen => [...seen]),
		validate: (state): state is { seen: [string, boolean, string][] } => isRecord(state) && Array.isArray(state.seen),
	};
	return { reducer, counts, hook };
}

async function openLinearSession(): Promise<SessionManager> {
	const file = path.join(tempDir().path(), `2026-12-01T00-00-00-000Z_${SESSION_ID}.jsonl`);
	await Bun.write(file, slowSessionText(SESSION_ID, "/project", LINEAR_ENTRIES).text);
	return open(file);
}

describe("a reducer's sliced fold and the session changing", () => {
	it("lets a synchronous read that comes during the fold finish that fold, stepping each entry once", async () => {
		const manager = await openLinearSession();
		const { reducer, counts } = seenReducer("test.reducer-read-sliced.taken");
		try {
			let synchronous: unknown;
			const { value } = await turnPerUnit(async () => {
				const sliced = manager.readReducerAsync(reducer, undefined);
				while (counts.steps < HOOK_AT) await nextTurn();
				synchronous = manager.readReducer(reducer, undefined);
				return sliced;
			});
			const entries = manager.getEntries();
			expect(counts.steps).toBe(entries.length);
			const expected = reducer.read(foldSessionReducer(reducer, entries, manager.getBranch(), undefined), 0);
			expect(synchronous).toEqual(expected);
			expect(value).toEqual(expected);
		} finally {
			await manager.close();
		}
	}, 30_000);

	it("rejects with the error a step throws after one pass up to it, folding no entry again", async () => {
		const manager = await openLinearSession();
		const failure = new Error("a step that fails at one entry");
		let steps = 0;
		const reducer: SessionReducer<{ count: number }, number, void> = {
			id: "test.reducer-read-sliced.throwing",
			version: 1,
			scope: "file",
			retains: "a count of entries",
			init: () => ({ count: 0 }),
			step(state) {
				steps++;
				if (state.count === HOOK_AT) throw failure;
				state.count++;
			},
			read: state => state.count,
			validate: (state): state is { count: number } => isRecord(state) && typeof state.count === "number",
		};
		try {
			const { value, turns } = await turnPerUnit(() =>
				manager.readReducerAsync(reducer, undefined).then(
					() => undefined,
					(error: unknown) => error,
				),
			);
			expect(value).toBe(failure);
			expect(steps).toBe(HOOK_AT + 1);
			expect(turns).toBeGreaterThanOrEqual(HOOK_AT);
		} finally {
			await manager.close();
		}
	}, 30_000);

	it("rejects with the error taking the read's inputs throws, stepping no entry after it", async () => {
		const manager = await openLinearSession();
		const failure = new Error("the read's inputs could not be taken");
		const { reducer, counts, hook } = seenReducer("test.reducer-read-sliced.inputs");
		hook.at = HOOK_AT;
		hook.once = () => {
			vi.spyOn(manager, "storeMask").mockImplementationOnce(() => {
				throw failure;
			});
		};
		try {
			const { value } = await turnPerUnit(() =>
				manager.readReducerAsync(reducer, undefined).then(
					() => undefined,
					(error: unknown) => error,
				),
			);
			expect(value).toBe(failure);
			expect(counts.steps).toBe(HOOK_AT + 1);
		} finally {
			await manager.close();
		}
	}, 30_000);

	it("refuses a reducer read nested in the sliced read's own read, folding nothing for it", async () => {
		const manager = await openLinearSession();
		const inner = seenReducer("test.reducer-read-sliced.inner");
		const outer: SessionReducer<{ count: number }, number, void> = {
			id: "test.reducer-read-sliced.outer",
			version: 1,
			scope: "file",
			retains: "a count of entries",
			init: () => ({ count: 0 }),
			step(state) {
				state.count++;
			},
			read: state => state.count + manager.readReducer(inner.reducer, undefined).length,
			validate: (state): state is { count: number } => isRecord(state) && typeof state.count === "number",
		};
		try {
			const { value } = await turnPerUnit(() =>
				manager.readReducerAsync(outer, undefined).then(
					() => undefined,
					(error: unknown) => error,
				),
			);
			expect(value).toBeInstanceOf(NestedReducerReadError);
			expect(inner.counts.steps).toBe(0);
			const entries = manager.getEntries().length;
			expect(manager.readReducer(outer, undefined)).toBe(2 * entries);
			expect(inner.counts.steps).toBe(entries);
		} finally {
			await manager.close();
		}
	}, 30_000);

	const changes: [string, (manager: SessionManager) => Promise<unknown> | undefined][] = [
		["an append", manager => void manager.appendMessage(user("appended during the fold"))],
		[
			"a patch of an entry the fold stepped",
			manager => manager.patchEntries([{ entryId: "slow0000", entry: { content: "patched during the fold" } }]),
		],
		["a switch to another branch", manager => void manager.branch("slow0040")],
	];

	it.each(changes)(
		"gives the state of a synchronous fold after %s during the fold",
		async (_name, change) => {
			const manager = await openLinearSession();
			const { reducer, hook } = seenReducer("test.reducer-read-sliced.changed");
			let changed: Promise<unknown> | undefined;
			hook.at = HOOK_AT;
			hook.once = () => {
				changed = change(manager);
			};
			try {
				const { value } = await turnPerUnit(() => manager.readReducerAsync(reducer, undefined));
				await changed;
				expect(hook.once).toBeUndefined();
				const expected = reducer.read(
					foldSessionReducer(reducer, manager.getEntries(), manager.getBranch(), undefined),
					0,
				);
				expect(value).toEqual(expected);
				expect(manager.readReducer(reducer, undefined)).toEqual(expected);
			} finally {
				await manager.close();
			}
		},
		30_000,
	);

	it("gives the state of a synchronous fold after a history load during the fold", async () => {
		setSystemTime(new Date(NOW));
		const dir = tempDir();
		const writer = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		writer.appendMessage(user("first"));
		writer.appendMessage(assistant("first answer"));
		for (let n = 0; n < 4; n++) writer.appendCustomEntry(PADDING, { value: "x".repeat(400_000) });
		writer.appendCompaction("summary", undefined, writer.appendMessage(user("kept")), 100);
		for (let n = 0; n < 150; n++) {
			writer.appendMessage(user(`tail ${n}`));
			writer.appendMessage(assistant(`tail answer ${n}`));
		}
		await writer.flush();
		const file = writer.getSessionFile()!;
		await writer.close();

		const manager = await open(file);
		const whole = await open(file);
		await whole.loadHistory();
		const order: string[] = [];
		let loaded: Promise<void> | undefined;
		let slow = false;
		const reader = stateReader(usageReducer as unknown as AnySessionReducer, true);
		const hooked: SessionReducer<unknown, string, void> = {
			...reader,
			step(state, entry, context) {
				if (slow) work(1);
				else if (entry.type === "message" && entry.message.role === "user" && entry.message.content === "tail 50") {
					slow = true;
					loaded = manager.loadHistory().then(() => {
						order.push("loaded");
					});
				}
				reader.step(state, entry, context);
			},
		};
		try {
			expect(manager.isHistoryLoaded()).toBe(false);
			const { value } = await turnPerUnit(() => manager.readReducerAsync(hooked, undefined));
			order.push("answered");
			await loaded;
			expect(order).toEqual(["loaded", "answered"]);
			expect(manager.isHistoryLoaded()).toBe(true);
			const expected = whole.readReducer(reader, undefined);
			expect(value).toBe(expected);
			expect(manager.readReducer(hooked, undefined)).toBe(expected);
		} finally {
			await manager.close();
			await whole.close();
		}
	}, 60_000);
});
