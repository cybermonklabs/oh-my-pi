/**
 * A memory retain or first-turn recall that a session change overtakes stops quietly.
 *
 * - A switch that lands while the memory-transcript read's sliced fold waits for the event loop: Hindsight's window
 *   reads in either window mode and its turn-end gate's fence read log no failed retain and send nothing, and
 *   Mnemopi's `/memory enqueue` settles without a rejection and retains nothing. The gate's case starts from a count
 *   that met a fence on a manager that holds every entry by its fence read, as after another caller's load. A
 *   first-turn recall (Hindsight's and Mnemopi's prompt preparation) prepares nothing and rejects nothing.
 * - Mnemopi's agent-start recall reads the transcript in the step the turn starts it, so a switch that lands while
 *   its query is out finds that read done: the recall commits nothing and rejects nothing.
 * - A reset or rekey of the session the retain belongs to, held across one of r93's reads and across one of the
 *   awaits r92 already had (Hindsight's bank send, Mnemopi's remember): the retain sends nothing more and leaves the
 *   tracking as the change set it.
 */
import { afterEach, expect, it, setSystemTime, vi } from "bun:test";
import { MNEMOPI_RETAIN_CURSOR_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { MEMORY_RECALL_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import type { MnemopiBackendConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { loadMnemopi, loadMnemopiCore, MnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import {
	SessionChangedDuringReadError,
	SessionHistoryNotLoadedError,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { resetMemoryForTests } from "@oh-my-pi/pi-mnemopi";
import { isRecord, logger, TempDir } from "@oh-my-pi/pi-utils";
import * as slices from "@oh-my-pi/pi-utils/event-loop-slice";
import { appendConfig, arrival, assistantMessage, FakeBank, Process, switchTo } from "../hindsight-retain-harness";

await Promise.all([loadMnemopi(), loadMnemopiCore()]);

let dirs: TempDir[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	setSystemTime();
	resetMemoryForTests();
	resetSettingsForTest();
	for (const dir of dirs) await dir.remove();
	dirs = [];
});

function tempDir(): TempDir {
	const dir = TempDir.createSync("@omp-memory-retain-switch-");
	dirs.push(dir);
	return dir;
}

function newManager(dir: TempDir): SessionManager {
	return SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), { suppressBreadcrumb: true });
}

async function otherSession(): Promise<string> {
	const writer = newManager(tempDir());
	writer.appendMessage({ role: "user", content: "a question in the other session", timestamp: Date.now() });
	writer.appendMessage(assistantMessage([{ type: "text", text: "an answer in the other session" }], "stop"));
	await writer.flush();
	const file = writer.getSessionFile()!;
	await writer.close();
	return file;
}

function changeDuringWindowRead(
	manager: SessionManager,
	method: "readReducerWindow" | "readMaintenanceReducerWindow",
	change: () => Promise<void>,
): { readonly ended: unknown } {
	const outcome: { ended: unknown } = { ended: "not read" };
	const read = manager[method].bind(manager);
	vi.spyOn(manager, method).mockImplementationOnce(((...args: unknown[]) => {
		const changed = Promise.withResolvers<void>();
		vi.spyOn(slices, "sliceExpired").mockReturnValueOnce(true);
		vi.spyOn(slices, "nextSlice").mockImplementationOnce(() => changed.promise);
		const answer = (read as (...args: unknown[]) => Promise<unknown>)(...args);
		answer.then(
			() => {
				outcome.ended = undefined;
			},
			error => {
				outcome.ended = error;
			},
		);
		void change().then(() => changed.resolve());
		return answer;
	}) as typeof read);
	return outcome;
}

it.each([
	["last-turn", {}],
	["append", appendConfig()],
] as const)(
	"a Hindsight %s enqueue whose window read finds another session logs no failed retain and sends nothing",
	async (_mode, config) => {
		setSystemTime(new Date("2026-12-20T00:00:00.000Z"));
		const other = await otherSession();
		const process = new Process(newManager(tempDir()), new FakeBank(), { ...config, retainEveryNTurns: 1 });
		const warn = vi.spyOn(logger, "warn");
		try {
			process.userTurn("question one");
			const read = changeDuringWindowRead(process.sessionManager, "readReducerWindow", () =>
				switchTo(process, other),
			);
			await process.enqueue();

			expect(read.ended).toBeInstanceOf(SessionChangedDuringReadError);
			expect(warn.mock.calls.filter(([message]) => String(message).includes("retain failed"))).toEqual([]);
			expect(process.bank.requests).toHaveLength(0);
		} finally {
			await process.exit();
		}
	},
	60_000,
);

it("a Hindsight turn-end gate whose fence read finds another session logs no failure and sends nothing", async () => {
	setSystemTime(new Date("2026-12-20T00:00:00.000Z"));
	const other = await otherSession();
	const process = new Process(newManager(tempDir()), new FakeBank(), { retainEveryNTurns: 1 });
	const warn = vi.spyOn(logger, "warn");
	try {
		process.userTurn("question one");
		vi.spyOn(process.sessionManager, "readReducerAsync").mockRejectedValueOnce(
			new SessionHistoryNotLoadedError("count the user turns"),
		);
		const read = changeDuringWindowRead(process.sessionManager, "readMaintenanceReducerWindow", () =>
			switchTo(process, other),
		);
		await process.endTurn();

		expect(read.ended).toBeInstanceOf(SessionChangedDuringReadError);
		expect(warn.mock.calls.filter(([message]) => String(message).startsWith("Hindsight: auto-retain"))).toEqual([]);
		expect(process.bank.requests).toHaveLength(0);
	} finally {
		await process.exit();
	}
}, 60_000);

function mnemopiConfig(dir: TempDir): MnemopiBackendConfig {
	return {
		dbPath: dir.join("mnemopi.db"),
		bank: "test-bank",
		autoRecall: true,
		autoRetain: true,
		polyphonicRecall: false,
		enhancedRecall: false,
		proactiveLinking: false,
		retainEveryNTurns: 1,
		recallLimit: 10,
		recallContextTurns: 1,
		recallMaxQueryChars: 800,
		injectionTokenLimit: 1024,
		debug: false,
		providerOptions: {
			noEmbeddings: true,
			embeddingModel: undefined,
			embeddingApiUrl: undefined,
			embeddingApiKey: undefined,
			llm: false,
		},
		llmMode: "none",
		llmBaseUrl: undefined,
		llmApiKey: undefined,
		llmModel: undefined,
	};
}

/** A Mnemopi state over `manager`, whose session holds one answered user turn, with its bank under `dir`. */
function mnemopiState(manager: SessionManager, dir: TempDir): MnemopiSessionState {
	manager.appendMessage({ role: "user", content: "question one", timestamp: Date.now() });
	manager.appendMessage(assistantMessage([{ type: "text", text: "reply to question one" }], "stop"));
	const sessionId = manager.getSessionId();
	return new MnemopiSessionState({
		sessionId,
		config: mnemopiConfig(dir),
		session: {
			sessionId,
			settings: Settings.isolated({
				"memory.backend": "mnemopi",
				"mnemopi.noEmbeddings": true,
				"mnemopi.llmMode": "none",
			}),
			modelRegistry: {
				getApiKeyForProvider: async () => undefined,
				resolver: () => async () => undefined,
			} as never,
			sessionManager: manager,
			getXdevToolEntries: () => [],
			emitNotice: () => {},
			getHindsightSessionState: () => undefined,
			subscribe: () => () => {},
		} as never,
	});
}

it("a Mnemopi enqueue whose transcript read finds another session settles and retains nothing", async () => {
	setSystemTime(new Date("2026-12-20T00:00:00.000Z"));
	const other = await otherSession();
	const dir = tempDir();
	const manager = newManager(dir);
	const state = mnemopiState(manager, dir);
	const retain = vi.spyOn(state, "retainMessages");
	try {
		const read = changeDuringWindowRead(manager, "readReducerWindow", () => manager.setSessionFile(other));
		await state.forceRetainCurrentSession();

		expect(read.ended).toBeInstanceOf(SessionChangedDuringReadError);
		expect(retain).not.toHaveBeenCalled();
	} finally {
		await state.dispose();
		await manager.close();
	}
}, 60_000);

it("a Mnemopi first-turn recall whose transcript read finds another session prepares nothing and rejects nothing", async () => {
	setSystemTime(new Date("2026-12-20T00:00:00.000Z"));
	const other = await otherSession();
	const dir = tempDir();
	const manager = newManager(dir);
	const state = mnemopiState(manager, dir);
	try {
		const read = changeDuringWindowRead(manager, "readReducerWindow", () => manager.setSessionFile(other));
		const prepared = await state.beforeAgentStartPrompt("question two");

		expect(read.ended).toBeInstanceOf(SessionChangedDuringReadError);
		expect(prepared).toBeUndefined();
	} finally {
		await state.dispose();
		await manager.close();
	}
}, 60_000);

it("a Mnemopi agent-start recall reads the transcript as the turn starts it, and a switch during its query commits nothing and rejects nothing", async () => {
	setSystemTime(new Date("2026-12-20T00:00:00.000Z"));
	const other = await otherSession();
	const dir = tempDir();
	const manager = newManager(dir);
	const state = mnemopiState(manager, dir);
	try {
		const queries: string[] = [];
		const answered = Promise.withResolvers<void>();
		vi.spyOn(state.memory, "recallEnhanced").mockImplementation(async query => {
			queries.push(query);
			await answered.promise;
			return [{ id: "recalled", content: "a memory of question one", source: null, timestamp: null, score: 1 }];
		});
		// A read of the transcript that awaited a slice of the event loop would answer only after the switch.
		const switched = Promise.withResolvers<void>();
		const read = manager.readReducerAsync.bind(manager);
		let starting = true;
		vi.spyOn(manager, "readReducerAsync").mockImplementation(((...args: Parameters<typeof read>) =>
			starting ? switched.promise.then(() => read(...args)) : read(...args)) as typeof read);
		const recall = state.maybeRecallOnAgentStart();
		starting = false;
		await manager.setSessionFile(other);
		state.setSessionId(manager.getSessionId());
		state.resetConversationTracking();
		switched.resolve();
		answered.resolve();

		await expect(recall).resolves.toBeUndefined();
		expect(queries).toHaveLength(1);
		expect(queries[0]).toContain("question one");
		expect(state.conversationTracking()).toMatchObject({
			hasRecalledForFirstTurn: false,
			lastRecallSnippet: undefined,
		});
		expect(
			manager.getEntries().filter(entry => entry.type === "custom" && entry.customType === MEMORY_RECALL_ENTRY_TYPE),
		).toEqual([]);
	} finally {
		await state.dispose();
		await manager.close();
	}
}, 60_000);

it("a Hindsight first-turn recall whose transcript read finds another session prepares nothing and rejects nothing", async () => {
	setSystemTime(new Date("2026-12-20T00:00:00.000Z"));
	const other = await otherSession();
	const process = new Process(newManager(tempDir()), new FakeBank(), { autoRecall: true, recallContextTurns: 2 });
	try {
		process.userTurn("question one");
		const read = changeDuringWindowRead(process.sessionManager, "readReducerWindow", () => switchTo(process, other));
		const prepared = await process.state.beforeAgentStartPrompt("question two");

		expect(read.ended).toBeInstanceOf(SessionChangedDuringReadError);
		expect(prepared).toBeUndefined();
	} finally {
		await process.exit();
	}
}, 60_000);

/** What changes the tracking of the session a Hindsight retain belongs to. */
const HINDSIGHT_CHANGES = {
	reset: (process: Process) => process.state.resetConversationTracking(),
	rekey: (process: Process) => process.state.setSessionId("fresh-provider-session"),
};

it.each(["reset", "rekey"] as const)(
	"a Hindsight last-turn retain whose ownership read waits across a %s sends nothing and keeps the tracking it set",
	async change => {
		setSystemTime(new Date("2026-12-20T00:00:00.000Z"));
		const process = new Process(newManager(tempDir()), new FakeBank(), { retainEveryNTurns: 1 });
		try {
			process.userTurn("question one");
			const arrived = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			const read = process.sessionManager.readReducerAsync.bind(process.sessionManager);
			let held = false;
			vi.spyOn(process.sessionManager, "readReducerAsync").mockImplementation((async (
				reducer: unknown,
				query: unknown,
				...rest: unknown[]
			) => {
				if (!held && isRecord(query) && query.metadataOnly === true && !("hasEntry" in query)) {
					held = true;
					arrived.resolve();
					await released.promise;
				}
				return (read as (...args: unknown[]) => Promise<unknown>)(reducer, query, ...rest);
			}) as typeof read);
			const retain = process.endTurn();
			await arrived.promise;
			HINDSIGHT_CHANGES[change](process);
			const changed = process.state.conversationTracking();
			released.resolve();
			await retain;

			expect(process.bank.requests).toHaveLength(0);
			expect(process.state.conversationTracking()).toEqual(changed);
		} finally {
			await process.exit();
		}
	},
	60_000,
);

it.each(["reset", "rekey"] as const)(
	"a Hindsight last-turn retain whose bank send waits across a %s records nothing and keeps the tracking it set",
	async change => {
		setSystemTime(new Date("2026-12-20T00:00:00.000Z"));
		const process = new Process(newManager(tempDir()), new FakeBank(), { retainEveryNTurns: 1 });
		try {
			process.userTurn("question one");
			const held = process.bank.next("store-and-hold");
			const retain = process.endTurn();
			await arrival(held, "the turn end's retain");
			HINDSIGHT_CHANGES[change](process);
			const changed = process.state.conversationTracking();
			const requests = process.bank.requests.length;
			held.release();
			await retain;

			expect(process.bank.requests).toHaveLength(requests);
			expect(process.state.conversationTracking()).toEqual(changed);
		} finally {
			await process.exit();
		}
	},
	60_000,
);

it("a Mnemopi retain whose turn count waits across a reset retains nothing and keeps the tracking the reset set", async () => {
	setSystemTime(new Date("2026-12-20T00:00:00.000Z"));
	const dir = tempDir();
	const manager = newManager(dir);
	const state = mnemopiState(manager, dir);
	const remember = vi.spyOn(state, "retainMessages");
	const arrived = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const read = manager.readReducerAsync.bind(manager);
	vi.spyOn(manager, "readReducerAsync").mockImplementationOnce((async (...args: unknown[]) => {
		arrived.resolve();
		await released.promise;
		return (read as (...args: unknown[]) => Promise<unknown>)(...args);
	}) as typeof read);
	try {
		const retain = state.maybeRetainOnAgentEnd([]);
		await arrived.promise;
		state.resetConversationTracking();
		const changed = state.conversationTracking();
		released.resolve();
		await retain;

		expect(remember).not.toHaveBeenCalled();
		expect(state.conversationTracking()).toEqual(changed);
	} finally {
		await state.dispose();
		await manager.close();
	}
}, 60_000);

it("a Mnemopi retain whose remember waits across a reset writes no cursor and keeps the tracking the reset set", async () => {
	setSystemTime(new Date("2026-12-20T00:00:00.000Z"));
	const dir = tempDir();
	const manager = newManager(dir);
	const state = mnemopiState(manager, dir);
	const arrived = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const remember = state.retainMessages.bind(state);
	const retainMessages = vi.spyOn(state, "retainMessages").mockImplementationOnce(async (...args) => {
		arrived.resolve();
		await released.promise;
		return remember(...args);
	});
	const cursors = () =>
		manager
			.getEntries()
			.filter(entry => entry.type === "custom" && entry.customType === MNEMOPI_RETAIN_CURSOR_ENTRY_TYPE).length;
	try {
		const retain = state.maybeRetainOnAgentEnd([]);
		await arrived.promise;
		state.resetConversationTracking();
		const changed = state.conversationTracking();
		const cursorsAtReset = cursors();
		released.resolve();
		await retain;

		expect(retainMessages).toHaveBeenCalledTimes(1);
		expect(cursors()).toBe(cursorsAtReset);
		expect(state.conversationTracking()).toEqual(changed);
	} finally {
		await state.dispose();
		await manager.close();
	}
}, 60_000);

it("a Mnemopi turn-end retain in flight at dispose writes its cursor, and dispose's final retain sends no turn again", async () => {
	setSystemTime(new Date("2026-12-20T00:00:00.000Z"));
	const dir = tempDir();
	const manager = newManager(dir);
	const state = mnemopiState(manager, dir);
	const arrived = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const remember = state.retainMessages.bind(state);
	const retainMessages = vi.spyOn(state, "retainMessages").mockImplementationOnce(async (...args) => {
		arrived.resolve();
		await released.promise;
		return remember(...args);
	});
	const remembered = (content: string) =>
		retainMessages.mock.calls.flatMap(([messages]) => messages).filter(message => message.content === content).length;
	try {
		const retain = state.maybeRetainOnAgentEnd([]);
		await arrived.promise;
		const disposed = state.dispose({ retain: true });
		released.resolve();
		await retain;
		await disposed;

		expect(remembered("question one")).toBe(1);
		expect(remembered("reply to question one")).toBe(1);
	} finally {
		await manager.close();
	}
}, 60_000);
