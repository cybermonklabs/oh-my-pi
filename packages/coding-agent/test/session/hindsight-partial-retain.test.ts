/**
 * Hindsight's retains and the waits the sliced memory-transcript read adds to them. A full-session retain on a session
 * opened from its newest compaction takes the revisions its transcript cache records in one synchronous step with its
 * read of the entries it holds, so a body patch that lands after the read's sliced fold is in both or in neither; a
 * reset or a rekey while it waits on that fold leaves nothing to send and the tracking as the change set it. A
 * last-turn retain whose window read fell back to a whole read makes its synchronous reads only, with no fold ahead of
 * them. A retain whose fold finds another session in the manager stops, and reads, fences and records nothing there.
 */
import { afterEach, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { memoryTranscriptReducer } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { SessionChangedDuringReadError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import * as slices from "@oh-my-pi/pi-utils/event-loop-slice";
import { captureHistoryFailureSink } from "../helpers/history-failure";
import { assistantMessage, FakeBank, Process, switchTo } from "../hindsight-retain-harness";

const PADDING = "test.hindsight-partial-retain.padding";
registerCarryRule(PADDING, "none");

let dirs: TempDir[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	setSystemTime();
	for (const dir of dirs) await dir.remove();
	dirs = [];
});

async function writeSession(): Promise<string> {
	const dir = TempDir.createSync("@omp-hindsight-partial-source-");
	dirs.push(dir);
	const writer = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), { suppressBreadcrumb: true });
	writer.appendModelChange("anthropic/claude-sonnet-4-6");
	for (let n = 0; n < 4; n++) writer.appendCustomEntry(PADDING, { value: "x".repeat(400_000) });
	for (let turn = 1; turn <= 4; turn++) {
		writer.appendMessage({ role: "user", content: `question ${turn}`, timestamp: Date.now() });
		writer.appendMessage(assistantMessage([{ type: "text", text: `answer ${turn}` }], "stop"));
	}
	const kept = writer.appendMessage({ role: "user", content: "question 5", timestamp: Date.now() });
	writer.appendCompaction("summary before question five", undefined, kept, 100);
	writer.appendMessage(assistantMessage([{ type: "text", text: "answer 5" }], "stop"));
	await writer.flush();
	const file = writer.getSessionFile()!;
	await writer.close();
	return file;
}

it("records the body revision its resident read ran at when a patch lands right after the read's sliced fold", async () => {
	setSystemTime(new Date("2026-12-20T00:00:00.000Z"));
	const file = await writeSession();
	const manager = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	const process = new Process(manager, new FakeBank(), { retainMode: "full-session", retainEveryNTurns: 1 });
	try {
		expect(manager.isHistoryLoaded()).toBe(false);
		process.userTurn("question 6");
		await process.endTurn();
		expect(process.bank.retains).toHaveLength(1);

		const question = manager.appendMessage({ role: "user", content: "question 7", timestamp: Date.now() });
		process.reply("answer 7");
		const readAt: number[] = [];
		let patched: Promise<void> | undefined;
		const read = manager.readReducer.bind(manager);
		vi.spyOn(manager, "readReducer").mockImplementation(((reducer: unknown, query: unknown, ...rest: unknown[]) => {
			const answer = (read as (...args: unknown[]) => unknown)(reducer, query, ...rest);
			if (reducer === memoryTranscriptReducer && isRecord(query) && "residentTail" in query) {
				readAt.push(manager.bodyRevision);
				patched ??= new Promise<void>((resolve, reject) =>
					queueMicrotask(() => {
						manager
							.patchEntries([{ entryId: question, message: { content: "question 7, patched" } }])
							.then(resolve, reject);
					}),
				);
			}
			return answer;
		}) as typeof read);
		await process.endTurn();
		await patched;

		expect(process.bank.retains).toHaveLength(2);
		expect(readAt.length).toBeGreaterThan(0);
		expect(manager.bodyRevision).toBeGreaterThan(readAt[0]!);
		expect(process.state.conversationTracking().retainedEntries?.bodyRevision).toBe(readAt.at(-1));
	} finally {
		await process.exit();
	}
}, 60_000);

it("makes no memory-transcript read ahead of its synchronous ones once its window read fell back to a whole read", async () => {
	const builtAt = Date.parse("2026-12-20T00:00:00.000Z");
	setSystemTime(new Date(builtAt));
	const file = await writeSession();
	const manager = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	const process = new Process(manager, new FakeBank(), { retainMode: "last-turn", retainEveryNTurns: 1 });
	try {
		expect(manager.isHistoryLoaded()).toBe(false);
		process.userTurn("question 6");
		setSystemTime(new Date(builtAt - 60 * 60_000));
		const prefixed = (cache: unknown) => isRecord(cache) && Array.isArray(cache.fullPrefix);
		const counts = { sync: 0, async: 0 };
		const read = manager.readReducer.bind(manager);
		vi.spyOn(manager, "readReducer").mockImplementation(((reducer: unknown, ...rest: unknown[]) => {
			if (reducer === memoryTranscriptReducer && prefixed(rest[2])) counts.sync++;
			return (read as (...args: unknown[]) => unknown)(reducer, ...rest);
		}) as typeof read);
		const readAsync = manager.readReducerAsync.bind(manager);
		vi.spyOn(manager, "readReducerAsync").mockImplementation(((reducer: unknown, ...rest: unknown[]) => {
			if (reducer === memoryTranscriptReducer && prefixed(rest[2])) counts.async++;
			return (readAsync as (...args: unknown[]) => unknown)(reducer, ...rest);
		}) as typeof readAsync);
		await process.endTurn();

		expect(process.bank.retains).toHaveLength(1);
		expect(manager.isHistoryLoaded()).toBe(false);
		expect(counts).toEqual({ sync: 5, async: 0 });
	} finally {
		await process.exit();
	}
}, 60_000);

it.each(["reset", "rekey"] as const)(
	"sends nothing and keeps the tracking a %s set while its resident read waits on the sliced fold",
	async change => {
		setSystemTime(new Date("2026-12-20T00:00:00.000Z"));
		const file = await writeSession();
		const manager = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		const process = new Process(manager, new FakeBank(), { retainMode: "full-session", retainEveryNTurns: 1 });
		try {
			expect(manager.isHistoryLoaded()).toBe(false);
			process.userTurn("question 6");
			const read = manager.readReducerAsync.bind(manager);
			const arrived = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			vi.spyOn(manager, "readReducerAsync").mockImplementation((async (
				reducer: unknown,
				query: unknown,
				...rest
			) => {
				if (isRecord(query) && "residentTail" in query) {
					arrived.resolve();
					await gate.promise;
				}
				return (read as (...args: unknown[]) => Promise<unknown>)(reducer, query, ...rest);
			}) as typeof read);
			const retain = process.endTurn();
			await arrived.promise;
			if (change === "reset") process.state.resetConversationTracking();
			else process.state.setSessionId("fresh-provider-session");
			const changed = process.state.conversationTracking();
			gate.resolve();
			await retain;

			expect(process.bank.requests).toHaveLength(0);
			expect(process.state.conversationTracking()).toEqual(changed);
		} finally {
			await process.exit();
		}
	},
	60_000,
);

it("stops a retain whose fold finds another session, which it reads, fences and records nothing in", async () => {
	setSystemTime(new Date("2026-12-20T00:00:00.000Z"));
	const other = await writeSession();
	const dir = TempDir.createSync("@omp-hindsight-partial-switch-");
	dirs.push(dir);
	const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	const process = new Process(manager, new FakeBank(), { retainMode: "last-turn", retainEveryNTurns: 1 });
	const sink = captureHistoryFailureSink();
	try {
		expect(manager.isHistoryLoaded()).toBe(true);
		process.userTurn("question one");
		const order: string[] = [];
		let reason: unknown;
		let switching: Promise<void> | undefined;
		const read = manager.readReducerAsync.bind(manager);
		vi.spyOn(manager, "readReducerAsync").mockImplementation(((reducer: unknown, query: unknown, ...rest) => {
			if (switching || !isRecord(query) || !("hasEntry" in query)) {
				return (read as (...args: unknown[]) => Promise<unknown>)(reducer, query, ...rest);
			}
			const switched = Promise.withResolvers<void>();
			vi.spyOn(slices, "sliceExpired").mockReturnValueOnce(true);
			vi.spyOn(slices, "nextSlice").mockImplementationOnce(() => switched.promise);
			const answer = (read as (...args: unknown[]) => Promise<unknown>)(reducer, query, ...rest);
			answer.then(
				() => order.push("read answered"),
				error => {
					reason = error;
					order.push("read rejected");
				},
			);
			switching = switchTo(process, other).then(() => {
				order.push("switched");
				switched.resolve();
			});
			return answer;
		}) as typeof read);
		const fences = SessionManager.historyFenceHits.total;
		await process.endTurn();
		await switching;
		manager.flushHistoryFailures();

		expect(order).toEqual(["switched", "read rejected"]);
		expect(manager.getSessionFile()).toBe(other);
		expect(manager.isHistoryLoaded()).toBe(false);
		expect(SessionManager.historyFenceHits.total).toBe(fences);
		expect(sink.reports).toEqual([]);
		expect(process.bank.requests).toHaveLength(0);
		expect(reason).toBeInstanceOf(SessionChangedDuringReadError);
	} finally {
		sink.restore();
		await process.exit();
	}
}, 60_000);
