import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionReducer, SessionReducerWindowCache } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { turnPersistenceReducer } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { removeSyncWithRetries, Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

type TurnEnd = NonNullable<Parameters<Agent["setOnTurnEnd"]>[0]>;

let authStorage: AuthStorage;
let authDir: TempDir;
let modelRegistry: ModelRegistry;

beforeAll(async () => {
	authDir = TempDir.createSync("@pi-cache-auth-");
	authStorage = await AuthStorage.create(authDir.join("auth.db"));
	modelRegistry = new ModelRegistry(authStorage, authDir.join("models.yml"));
});

afterAll(() => {
	authStorage.close();
	authDir.removeSync();
});

interface OpenSession {
	session: AgentSession;
	sessionManager: SessionManager;
	tempDir: string;
	/** The turn boundary AgentSession installs on its agent. */
	onTurnEnd: TurnEnd;
}

function openSession(settings: Settings): OpenSession {
	const tempDir = path.join(os.tmpdir(), `pi-cache-test-${Snowflake.next()}`);
	fs.mkdirSync(tempDir, { recursive: true });

	const tools: AgentTool[] = [];
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) {
		throw new Error("bundled model claude-sonnet-4-5 not found");
	}
	const agent = new Agent({
		getApiKey: () => "fake-key",
		initialState: { model, systemPrompt: [], tools },
	});

	const sessionManager = SessionManager.create(tempDir, tempDir);

	let onTurnEnd: TurnEnd | undefined;
	const install = agent.setOnTurnEnd;
	const capture = spyOn(agent, "setOnTurnEnd").mockImplementationOnce(callback => {
		onTurnEnd = callback;
		install.call(agent, callback);
	});
	let session: AgentSession;
	try {
		session = new AgentSession({ agent, sessionManager, settings, modelRegistry });
	} finally {
		capture.mockRestore();
	}
	if (!onTurnEnd) throw new Error("AgentSession did not install its turn boundary");

	session.subscribe(() => {});
	return { session, sessionManager, tempDir, onTurnEnd };
}

async function closeSession(opened: OpenSession | undefined): Promise<void> {
	if (!opened) return;
	await opened.session.dispose();
	if (fs.existsSync(opened.tempDir)) {
		removeSyncWithRetries(opened.tempDir);
	}
}

/** Sends `message` through the agent's `message_end`, the path a streamed message takes to persistence. */
async function persistThroughMessageEnd(session: AgentSession, message: AgentMessage): Promise<void> {
	session.agent.emitExternalEvent({ type: "message_end", message });
	await session.sessionManager.flush();
	for (let spin = 0; spin < 5; spin++) await Promise.resolve();
}

function messageTimestamps(sessionManager: SessionManager): number[] {
	return sessionManager.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message.timestamp] : []));
}

describe("AgentSession persistence-keys cache", () => {
	let opened: OpenSession | undefined;
	let session: AgentSession;
	let sessionManager: SessionManager;

	beforeEach(() => {
		opened = openSession(Settings.isolated());
		({ session, sessionManager } = opened);
	});

	afterEach(async () => {
		await closeSession(opened);
		opened = undefined;
	});

	it("does not duplicate a message on re-persist attempts", async () => {
		const msg: AgentMessage = { role: "user", content: [{ type: "text", text: "Hello cache" }], timestamp: 1000 };

		session.agent.emitExternalEvent({ type: "message_end", message: msg });
		await sessionManager.flush();
		for (let i = 0; i < 5; i++) {
			await Promise.resolve();
		}

		const count1 = sessionManager.getBranch().filter(e => e.type === "message").length;
		expect(count1).toBe(1);

		// Re-emit should be ignored due to cache
		session.agent.emitExternalEvent({ type: "message_end", message: msg });
		await sessionManager.flush();
		for (let i = 0; i < 5; i++) {
			await Promise.resolve();
		}

		const count2 = sessionManager.getBranch().filter(e => e.type === "message").length;
		expect(count2).toBe(1);
	});

	it("caches missing-key checks across a growing branch", async () => {
		const getBranch = spyOn(sessionManager, "getBranchFromCut");

		try {
			for (let i = 0; i < 25; i++) {
				const msg: AgentMessage = {
					role: "user",
					content: [{ type: "text", text: `Cache perf ${i}` }],
					timestamp: 2000 + i,
				};
				session.agent.emitExternalEvent({ type: "message_end", message: msg });
				await sessionManager.flush();
				for (let spin = 0; spin < 5; spin++) {
					await Promise.resolve();
				}
			}

			expect(getBranch).toHaveBeenCalledTimes(1);
		} finally {
			getBranch.mockRestore();
		}

		const entries = sessionManager.getBranch().filter(e => e.type === "message");
		expect(entries.length).toBe(25);
	});

	// If this regresses, each entry that another path appends between two persisted messages (an extension's custom
	// entry, a model change, a message an extension appends) makes the next persistence check build the index again
	// from the cut: on a long session about 120 ms of main-thread time each, several times per turn.
	it("extends the index past entries other paths append, without building it again", async () => {
		const persist = (message: AgentMessage) => persistThroughMessageEnd(session, message);
		const turn = (i: number): AgentMessage => ({
			role: "user",
			content: [{ type: "text", text: `Turn ${i}` }],
			timestamp: 4000 + i,
		});
		const appendedElsewhere: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "Appended by another path" }],
			timestamp: 4500,
		};
		// The index of the empty branch has no cut entry; the check of the second turn builds it from the first entry.
		await persist(turn(0));
		sessionManager.appendCustomEntry("test-extension-state", { turn: 0 });
		await persist(turn(1));
		const readReducer = spyOn(sessionManager, "readReducer");
		try {
			for (let i = 2; i < 10; i++) {
				sessionManager.appendCustomEntry("test-extension-state", { turn: i });
				if (i === 5) sessionManager.appendMessage(appendedElsewhere);
				await persist(turn(i));
			}
			// The message another path appended is on the branch: the index holds it, so it is not appended again.
			await persist(appendedElsewhere);
			// A build from the cut reads the newest time before it, the work each build repeated.
			const builds = readReducer.mock.calls.filter(
				([, query]) => typeof query === "object" && query !== null && "cutEntryId" in query,
			);
			expect(builds).toHaveLength(0);
		} finally {
			readReducer.mockRestore();
		}

		const messages = sessionManager.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		expect(messages.map(message => message.timestamp)).toEqual([
			4000, 4001, 4002, 4003, 4004, 4500, 4005, 4006, 4007, 4008, 4009,
		]);
	});

	it("reflects the NEW branch after a rewind (stale cache would wrongly skip)", async () => {
		// 1. Send first message (assistant)
		const msg1: AssistantMessage = createAssistantMessage("Msg 1");
		session.agent.emitExternalEvent({ type: "message_end", message: msg1 });
		await sessionManager.flush();
		for (let i = 0; i < 5; i++) await Promise.resolve();

		// 2. Send second message (user)
		const msg2: AgentMessage = { role: "user", content: [{ type: "text", text: "Msg 2" }], timestamp: 1002 };
		session.agent.emitExternalEvent({ type: "message_end", message: msg2 });
		await sessionManager.flush();
		for (let i = 0; i < 5; i++) await Promise.resolve();

		let entries = sessionManager.getBranch().filter(e => e.type === "message");
		expect(entries.length).toBe(2);

		// 3. Rewind to msg1 (by navigating to the assistant message msg1)
		// This sets the leaf exactly to msg1.
		const msg1EntryId = entries[0].id;
		const navResult = await session.navigateTree(msg1EntryId, { summarize: false });
		expect(navResult.cancelled).toBe(false);

		await sessionManager.flush();
		for (let i = 0; i < 5; i++) await Promise.resolve();

		// Confirm rewind occurred (only msg1 remains)
		entries = sessionManager.getBranch().filter(e => e.type === "message");
		expect(entries.length).toBe(1);
		expect(entries[0].message.role).toBe("assistant");

		// 4. Send msg2 AGAIN
		// If cache wasn't invalidated on rewind, it remembers msg2 and wrongly skips it.
		session.agent.emitExternalEvent({ type: "message_end", message: msg2 });
		await sessionManager.flush();
		for (let i = 0; i < 5; i++) await Promise.resolve();

		// Cache must be invalidated, so the re-persist succeeds.
		entries = sessionManager.getBranch().filter(e => e.type === "message");
		expect(entries.length).toBe(2);
		expect(entries[1].message.role).toBe("user");
	});

	// If this regresses, a message persisted before a compaction's cut that reaches persistence again after it is
	// appended a second time, so the transcript and every context rebuilt from it repeat the message.
	it("recognizes a message from before a compaction's cut as persisted", async () => {
		const persist = async (message: AgentMessage) => {
			session.agent.emitExternalEvent({ type: "message_end", message });
			await sessionManager.flush();
			for (let i = 0; i < 5; i++) await Promise.resolve();
		};
		const early: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "Before the cut" }],
			timestamp: 3000,
		};
		await persist(early);
		await persist({ role: "user", content: [{ type: "text", text: "Kept" }], timestamp: 3001 });
		const keptId = sessionManager
			.getBranch()
			.filter(entry => entry.type === "message")
			.at(-1)!.id;
		sessionManager.appendCompaction("Earlier turns.", undefined, keptId, 100);

		await persist(early);
		// Stamped like the message before the cut, but another message: it is persisted.
		await persist({ role: "developer", content: "Same millisecond, another turn", timestamp: 3000 });

		const messages = sessionManager.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		expect(messages.map(message => [message.role, message.timestamp])).toEqual([
			["user", 3000],
			["user", 3001],
			["developer", 3000],
		]);
	});

	// If this regresses, each reply whose prompt or tools changed (the digest records written ahead of it) makes the
	// next persistence check read the branch from the cut again.
	it("covers the records written ahead of a message with it, without reading the branch again", async () => {
		const appendMessage = sessionManager.appendMessage.bind(sessionManager);
		const ahead = spyOn(sessionManager, "appendMessage").mockImplementation(message => {
			sessionManager.appendCustomEntry("test-digest", {});
			return appendMessage(message);
		});
		const getBranch = spyOn(sessionManager, "getBranchFromCut");
		try {
			for (let i = 0; i < 10; i++) {
				await persistThroughMessageEnd(session, { role: "user", content: `Turn ${i}`, timestamp: 5000 + i });
			}
			expect(getBranch).toHaveBeenCalledTimes(1);
		} finally {
			getBranch.mockRestore();
			ahead.mockRestore();
		}
		expect(messageTimestamps(sessionManager)).toEqual([5000, 5001, 5002, 5003, 5004, 5005, 5006, 5007, 5008, 5009]);
	});

	// If this regresses, the first message after a write off the branch (a late usage record, a message written under
	// an earlier entry) reads the parent link of every loaded entry: the write leaves the leaf where it was but drops
	// the branch view, and reading the view builds it again from the leaf back to the first loaded entry.
	//
	// What a walk costs is what grows with the branch, so the case counts the reads over a branch of 64 entries and
	// over one of 256 and asks for the same number, bounded by one. A single bookkeeping read per message — one that
	// a later change may need, as ACP's own `#noteUserTurn` does — is the same at both sizes and passes; a walk is
	// four times larger at 256 and fails.
	const offBranchParentReads = async (kind: "message" | "usage", entries: number): Promise<number> => {
		const opened = openSession(Settings.isolated());
		const { session, sessionManager } = opened;
		try {
			const user = (content: string, timestamp: number) => ({ role: "user" as const, content, timestamp });
			const root = sessionManager.appendMessage(user("Root", 100));
			for (let i = 0; i < entries; i++) sessionManager.appendCustomEntry("older-record", i);
			await persistThroughMessageEnd(session, user("Warm", 200));
			const older = sessionManager.getBranch().slice(0, -1);
			let parentReads = 0;
			let measured = 0;
			for (const entry of older) {
				const parentId = entry.parentId;
				Object.defineProperty(entry, "parentId", {
					configurable: true,
					enumerable: true,
					get: () => {
						parentReads++;
						return parentId;
					},
				});
			}
			try {
				const leaf = sessionManager.getLeafId();
				if (kind === "message") sessionManager.appendMessageToBranch(user("Off the branch", 250), root);
				else {
					const late = createAssistantMessage("Late");
					sessionManager.appendModelUsage(
						{
							purpose: "test",
							role: "assistant",
							api: late.api,
							provider: late.provider,
							model: late.model,
							usage: late.usage,
							stopReason: late.stopReason,
						},
						{ sessionId: sessionManager.getSessionId(), parentId: root },
					);
				}
				expect(sessionManager.getLeafId()).toBe(leaf);
				parentReads = 0;
				await persistThroughMessageEnd(session, user("Next", 300));
				// Read the count here: restoring the plain properties below reads each getter once more.
				measured = parentReads;
			} finally {
				for (const entry of older) {
					const parentId = entry.parentId;
					Object.defineProperty(entry, "parentId", {
						configurable: true,
						enumerable: true,
						writable: true,
						value: parentId,
					});
				}
			}
			expect(messageTimestamps(sessionManager)).toEqual([100, 200, 300]);
			return measured;
		} finally {
			await closeSession(opened);
		}
	};

	it.each(["message", "usage"] as const)(
		"covers the next message after a write off the branch (%s) without walking the branch",
		async kind => {
			const small = await offBranchParentReads(kind, 64);
			const large = await offBranchParentReads(kind, 256);

			expect(large).toBe(small);
			expect(small).toBeLessThanOrEqual(1);
		},
	);

	// If this regresses, an observer that selects another branch while a reply's records are written makes the
	// append walk that branch's whole history back from the new leaf (or loop on a malformed parent link).
	it("stops covering an append whose chain does not meet the covered entry", async () => {
		const user = (content: string, timestamp: number) => ({ role: "user" as const, content, timestamp });
		const root = sessionManager.appendMessage(user("Root", 100));
		for (let i = 0; i < 64; i++) sessionManager.appendCustomEntry("sibling-record", i);
		const sibling = sessionManager.getLeafId()!;
		const siblingRecords = sessionManager.getBranch(sibling).slice(1);
		sessionManager.branch(root);
		await persistThroughMessageEnd(session, user("Warm", 200));
		let parentReads = 0;
		for (const entry of siblingRecords) {
			const parentId = entry.parentId;
			Object.defineProperty(entry, "parentId", {
				configurable: true,
				enumerable: true,
				get: () => {
					parentReads++;
					return parentId;
				},
			});
		}
		const appendMessage = sessionManager.appendMessage.bind(sessionManager);
		const selecting = spyOn(sessionManager, "appendMessage").mockImplementation(message => {
			sessionManager.branch(sibling);
			return appendMessage(message);
		});
		const next = user("Next", 300);
		// The excess reads on this line come from INFRA-8609's 3a3c9c14a6be. Its #markUserTurn and #hasSibling
		// walk these ancestors inside appendMessage before the persisted-key index runs.
		try {
			await persistThroughMessageEnd(session, next);
			expect(parentReads).toBeLessThanOrEqual(16);
		} finally {
			selecting.mockRestore();
			for (const entry of siblingRecords) {
				const parentId = entry.parentId;
				Object.defineProperty(entry, "parentId", {
					configurable: true,
					enumerable: true,
					writable: true,
					value: parentId,
				});
			}
		}
		await persistThroughMessageEnd(session, next);
		expect(messageTimestamps(sessionManager)).toEqual([100, 300]);
	});

	// If this regresses, a message whose key an in-place rewrite changed (a timestamp set on its entry) is not found
	// by its new key, and persisting it again appends it a second time.
	it.each([
		["after another path appends an entry", true],
		["with the leaf where it was", false],
	] as const)(
		"does not duplicate a message whose key changed in a journal rewrite, %s",
		async (_, appendElsewhere) => {
			const original: AgentMessage = { role: "user", content: "Rewritten", timestamp: 1000 };
			const firstId = sessionManager.appendMessage(original);
			await persistThroughMessageEnd(session, { role: "user", content: "Later", timestamp: 2000 });
			const entry = sessionManager.getEntry(firstId);
			if (entry?.type !== "message") throw new Error("Missing stored message");
			expect(entry.message).toBe(original);
			entry.message.timestamp = 1001;
			await sessionManager.rewriteEntries();
			if (appendElsewhere) sessionManager.appendCustomEntry("test-extension-state", {});
			await persistThroughMessageEnd(session, { ...original });
			expect(messageTimestamps(sessionManager)).toEqual([1001, 2000]);
		},
	);

	// If this regresses, a message older than the newest one before the cut, as an in-place rewrite stamped it, is taken
	// for a new one, and persisting it again appends it a second time.
	it("refreshes the newest pre-cut timestamp after a rewrite with the same cut ID", async () => {
		const older: AgentMessage = { role: "user", content: "Before cut", timestamp: 1000 };
		const oldId = sessionManager.appendMessage(older);
		const cut = sessionManager.appendMessage({ role: "user", content: "At cut", timestamp: 2000 });
		const compactionId = sessionManager.appendCompaction("Earlier turns", undefined, cut, 300);
		await sessionManager.flush();
		sessionManager.createBranchedSession(compactionId);
		await sessionManager.flush();
		const cutAndTime = () => [
			sessionManager.getBranchFromCut()[0]?.id,
			sessionManager.readReducer(turnPersistenceReducer, { cutEntryId: cut }).beforeCut,
		];
		expect(cutAndTime()).toEqual([cut, 1000]);
		await persistThroughMessageEnd(session, { role: "user", content: "After cut", timestamp: 3000 });
		const entry = sessionManager.getEntry(oldId);
		if (entry?.type !== "message") throw new Error("Missing stored message before the cut");
		entry.message.timestamp = 1500;
		await sessionManager.rewriteEntries();
		expect(cutAndTime()).toEqual([cut, 1500]);
		sessionManager.appendCustomEntry("test-extension-state", {});
		await persistThroughMessageEnd(session, { ...older, timestamp: 1500 });
		expect(messageTimestamps(sessionManager)).toEqual([1500, 2000, 3000]);
	});
});

describe("AgentSession persistence-keys cache at a turn boundary", () => {
	let opened: OpenSession | undefined;
	let session: AgentSession;
	let sessionManager: SessionManager;
	let onTurnEnd: TurnEnd;

	beforeEach(() => {
		opened = openSession(
			Settings.isolated({
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.midTurnEnabled": true,
				"compaction.thresholdTokens": 1000,
				"compaction.thresholdPercent": -1,
				"contextPromotion.enabled": false,
			}),
		);
		({ session, sessionManager, onTurnEnd } = opened);
	});

	afterEach(async () => {
		await closeSession(opened);
		opened = undefined;
	});

	// If this regresses, a rewind to the last entry the index covered keeps the keys of the messages appended after
	// it, so the turn boundary takes the messages the rewind removed for persisted and does not write them again.
	it.each(["branch", "navigateTree"] as const)(
		"writes messages removed by %s before mid-run compaction",
		async mode => {
			const user = { role: "user", content: "Start", timestamp: 1000 } as const;
			sessionManager.appendMessage(user);
			const kept = createAssistantMessage("Kept");
			const keptId = sessionManager.appendMessage(kept);
			const assistant = createAssistantMessage("Tool call");
			assistant.stopReason = "toolUse";
			assistant.content.push({ type: "toolCall", id: "call", name: "bash", arguments: {} });
			assistant.usage.input = assistant.usage.totalTokens = 500_000;
			const result: ToolResultMessage = {
				role: "toolResult",
				toolCallId: "call",
				toolName: "bash",
				isError: false,
				content: [{ type: "text", text: "Result" }],
				timestamp: assistant.timestamp + 1,
			};
			for (const message of [assistant, result]) await persistThroughMessageEnd(session, message);
			const journalMessages = () =>
				sessionManager.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
			expect(journalMessages()).toEqual([user, kept, assistant, result]);
			if (mode === "branch") sessionManager.branch(keptId);
			else expect((await session.navigateTree(keptId, { summarize: false })).cancelled).toBe(false);
			expect(journalMessages()).toEqual([user, kept]);
			const liveMessages = [user, kept, assistant, result];
			session.agent.replaceMessages(liveMessages);
			const compactionReached = new Error("Reached compaction after turn persistence");
			const compact = spyOn(SessionMaintenance.prototype, "runAutoCompaction").mockRejectedValue(compactionReached);
			try {
				await expect(
					onTurnEnd(liveMessages, undefined, { message: assistant, toolResults: [result], willContinue: true }),
				).rejects.toBe(compactionReached);
				expect(journalMessages()).toEqual([user, kept, assistant, result]);
			} finally {
				compact.mockRestore();
			}
		},
	);

	// If this regresses, a key scan that fails on a cold entry's body leaves an index without the keys it did not read
	// marked current, and the next check takes a message on the branch for a new one and appends it a second time.
	it("rebuilds the cache on retry after a failed cold message read", async () => {
		const original = Object.freeze({ role: "user", content: "old content ".repeat(100), timestamp: 1000 } as const);
		const originalId = sessionManager.appendMessage(original);
		const kept = sessionManager.appendMessage({ role: "user", content: "Kept", timestamp: 2000 });
		sessionManager.appendCompaction("Earlier turns", undefined, kept, 300);
		sessionManager.buildSessionContext();
		const stored = sessionManager.getEntry(originalId);
		expect(Object.getOwnPropertyDescriptor(stored, "message")?.get).toBeFunction();
		sessionManager.branch(originalId);
		const assistant = createAssistantMessage("Trigger compaction");
		assistant.usage.input = assistant.usage.totalTokens = 500_000;
		const messages = [original, assistant];
		session.agent.replaceMessages(messages);
		let fault: Error | undefined;
		let armed = false;
		const readReducer = sessionManager.readReducer.bind(sessionManager);
		// Arms the failure once the index is built from the cut: its key scan reads the cold entry next.
		const armAtCutRead: typeof sessionManager.readReducer = <State, Answer, Query>(
			reducer: SessionReducer<State, Answer, Query>,
			query?: Query,
			now?: number,
			cache?: SessionReducerWindowCache,
		): Answer => {
			const answer = readReducer(reducer, query as Query, now, cache);
			if (typeof query === "object" && query !== null && "cutEntryId" in query) armed = true;
			return answer;
		};
		const bounds = spyOn(sessionManager, "readReducer").mockImplementation(armAtCutRead);
		const originalMaterialize = ColdEntryStore.prototype.materialize;
		const materialize = spyOn(ColdEntryStore.prototype, "materialize").mockImplementation(function (
			this: ColdEntryStore,
			record,
		) {
			if (armed && !fault) {
				fault = new Error("Cold read failed once");
				throw fault;
			}
			return originalMaterialize.call(this, record);
		});
		const compact = spyOn(SessionMaintenance.prototype, "runAutoCompaction").mockRejectedValue(
			new Error("Compaction reached before read failure"),
		);
		try {
			await expect(
				onTurnEnd(messages, undefined, { message: assistant, toolResults: [], willContinue: true }),
			).rejects.toThrow("Cold read failed once");
			expect(fault?.stack).toMatch(/#ensurePersistedMessageKeys/);
		} finally {
			materialize.mockRestore();
			bounds.mockRestore();
			compact.mockRestore();
		}
		await persistThroughMessageEnd(session, { ...original });
		expect(sessionManager.getBranch().filter(row => row.type === "message")).toHaveLength(1);
	});
});
