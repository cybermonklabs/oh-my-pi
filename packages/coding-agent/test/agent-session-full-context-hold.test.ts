import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionSendQueue } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-queue";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import * as fullContextHold from "@oh-my-pi/pi-coding-agent/session/full-context-hold";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const OVERFLOW_ERROR = "prompt is too long: 250000 tokens > 200000 maximum";
const HOLD_FRAGMENT = "Automatic turns wait";
/** Session tests run the hold on short waits: 400 ms, then doubled (a settle with a queued turn takes over 100 ms). */
const FIRST_WAIT_MS = 400;

function usage(input: number): AssistantMessage["usage"] {
	return {
		input,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "Done." }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: usage(0),
		timestamp: Date.now(),
		...overrides,
	};
}

/** A turn the provider refused because the context is longer than the 200k window. */
const overflow = () =>
	assistant({
		content: [{ type: "text", text: "prompt is too long" }],
		stopReason: "error",
		errorMessage: OVERFLOW_ERROR,
		usage: usage(250_000),
	});

/** A turn that failed for another reason: a request the provider rejected. */
const otherFailure = () =>
	assistant({
		content: [{ type: "text", text: "bad request" }],
		stopReason: "error",
		errorMessage: "400 invalid_request_error: tools.0.name: String should match pattern",
		usage: usage(1_000),
	});

describe("FullContextHold", () => {
	it("waits from the second dead end in a row, doubling from 5 s to at most 10 min", () => {
		const { FullContextHold } = fullContextHold;
		expect(FullContextHold.waitFor(1)).toBeUndefined();
		expect([2, 3, 4, 5, 6, 7, 8, 9, 10].map(count => FullContextHold.waitFor(count))).toEqual([
			5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 600_000, 600_000,
		]);
	});

	it("shows one notice per streak, keeps the streak across a timer end and starts again after a change", async () => {
		const ends: string[] = [];
		let now = 1_000;
		const hold = new fullContextHold.FullContextHold({ onEnd: reason => ends.push(reason), now: () => now });
		const state = { model: "anthropic/m", contextWindow: 200_000, compactionId: undefined, messages: 10 };
		expect(hold.recordDeadEnd(state)).toEqual({ count: 1, waitMs: undefined, firstHold: false });
		expect(hold.active).toBe(false);
		expect(hold.recordDeadEnd(state)).toEqual({ count: 2, waitMs: 5_000, firstHold: true });
		expect(hold.active).toBe(true);
		now += 2_000;
		expect(hold.remainingMs).toBe(3_000);
		// Messages that came do not help; fewer messages, another window or a new compaction do.
		expect(hold.check({ ...state, messages: 12 })).toBeUndefined();
		expect(hold.active).toBe(true);
		expect(hold.recordDeadEnd(state)).toEqual({ count: 3, waitMs: 10_000, firstHold: false });
		expect(hold.check({ ...state, messages: 9 })).toBe("context");
		expect(hold.active).toBe(false);
		expect(hold.count).toBe(0);
		expect(ends).toEqual(["context"]);
		hold.recordDeadEnd(state);
		expect(hold.recordDeadEnd(state).firstHold).toBe(true);
		expect(hold.check({ ...state, contextWindow: 1_000_000 })).toBe("model");
		hold.recordDeadEnd(state);
		hold.recordDeadEnd(state);
		expect(hold.check({ ...state, compactionId: "c1" })).toBe("compaction");
		expect(ends).toEqual(["context", "model", "compaction"]);
	});

	it("formats the wait in words", () => {
		expect(fullContextHold.formatHoldWait(5_000)).toBe("5 seconds");
		expect(fullContextHold.formatHoldWait(160_000)).toBe("2 minutes 40 seconds");
		expect(fullContextHold.formatHoldWait(600_000)).toBe("10 minutes");
	});
});

/**
 * A turn that fails because the context is too long, where every compaction method fails too, is a dead end. From the
 * second in a row, automatic turns (goal continuations, queued messages, wakes) wait: 5 s, doubled each time, at most
 * 10 min. One notice says so. What can help ends the wait at once.
 */
describe("AgentSession waits after repeated full-context dead ends", () => {
	let session: AgentSession;
	let sessionManager: SessionManager;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let compactionWorks = false;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	function createTestSession(manager: SessionManager): AgentSession {
		// A `session_before_compact` hook that supplies the summary, when compaction can work at all.
		const extensionRunner = {
			initialize: () => {},
			onError: () => {},
			hasHandlers: (type: string) => type === "session_before_compact",
			emit: async (event: { type: string; preparation?: { firstKeptEntryId: string; tokensBefore: number } }) => {
				if (event.type !== "session_before_compact" || !event.preparation) return undefined;
				const { firstKeptEntryId, tokensBefore } = event.preparation;
				return {
					compaction: {
						summary: "compacted",
						shortSummary: undefined,
						firstKeptEntryId,
						tokensBefore,
						details: {},
					},
				};
			},
			emitBeforeAgentStart: async () => undefined,
			emitResourcesDiscover: async () => ({ skillPaths: [], promptPaths: [], themePaths: [] }),
			sends: new ExtensionSendQueue(),
		};
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in anthropic model to exist");
		const model = { ...bundled, contextWindow: 200_000, maxTokens: 64_000 };
		const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
		return new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.autoContinue": true }),
			modelRegistry,
			extensionRunner: extensionRunner as never,
		});
	}

	beforeEach(() => {
		compactionWorks = false;
		sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		session = createTestSession(sessionManager);
		// Every compaction method fails: there is nothing it can summarize.
		const prepare = compactionModule.prepareCompaction;
		vi.spyOn(compactionModule, "prepareCompaction").mockImplementation((...args) =>
			compactionWorks ? prepare(...args) : undefined,
		);
		const { FullContextHold } = fullContextHold;
		vi.spyOn(FullContextHold, "waitFor").mockImplementation(count =>
			count < 2 ? undefined : FIRST_WAIT_MS * 2 ** (count - 2),
		);
	});

	afterEach(async () => {
		await session?.dispose();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage?.close();
	});

	/** A turn ends in `message`: wait for its compaction attempt and for the session to settle. */
	async function endTurn(message: AssistantMessage, { compacts = true } = {}): Promise<void> {
		const compactionDone = Promise.withResolvers<void>();
		const stop = session.subscribe(event => {
			if (event.type === "auto_compaction_end") compactionDone.resolve();
		});
		session.agent.emitExternalEvent({ type: "message_end", message });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
		if (compacts) await compactionDone.promise;
		await session.waitForIdle();
		stop();
	}

	/**
	 * Turn requests: a queued-message turn (`continue`) or a new prompt (`prompt`). Neither reaches a provider; a turn
	 * takes what is queued, as the agent loop does.
	 */
	function spyRequests() {
		const taken: string[][] = [];
		const take = () => {
			const texts = [...session.agent.peekSteeringQueue(), ...session.agent.peekFollowUpQueue()].map(message =>
				JSON.stringify(message),
			);
			taken.push(texts);
			session.agent.clearAllQueues();
		};
		const prompt = vi.spyOn(session.agent, "prompt").mockImplementation((async () => take()) as never);
		const resume = vi.spyOn(session.agent, "continue").mockImplementation((async () => take()) as never);
		return { prompt, resume, taken, count: () => prompt.mock.calls.length + resume.mock.calls.length };
	}

	function collectNotices() {
		const notices: { level: string; message: string }[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "compaction")
				notices.push({ level: event.level, message: event.message });
		});
		return notices;
	}

	function queueFollowUp(text: string): void {
		session.agent.followUp({
			role: "custom",
			customType: "test",
			content: [{ type: "text", text }],
			display: false,
			timestamp: Date.now(),
		});
	}

	const inContext = (text: string) =>
		session.agent.state.messages.some(
			message => message.role === "custom" && JSON.stringify(message.content).includes(text),
		);

	async function waitForHoldEnd(timeoutMs = 5_000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (session.fullContextHoldActive) {
			if (Date.now() > deadline) throw new Error("The hold did not end");
			await scheduler.wait(5);
		}
		await session.waitForIdle();
		await scheduler.wait(20);
		await session.waitForIdle();
	}

	it("keeps today's behaviour at the first dead end and waits from the second, with one notice", async () => {
		const requests = spyRequests();
		const notices = collectNotices();
		queueFollowUp("first");

		await endTurn(overflow());
		// The first dead end: today's warning, and the queued message drains into a new turn.
		expect(session.fullContextHoldActive).toBe(false);
		expect(requests.resume).toHaveBeenCalledTimes(1);
		expect(notices).toHaveLength(1);
		expect(notices[0]!.message).not.toContain(HOLD_FRAGMENT);

		queueFollowUp("second");
		await endTurn(overflow());
		// The second: automatic turns wait, and one notice says what helps and how long the wait is.
		expect(session.fullContextHoldActive).toBe(true);
		expect(session.fullContextHoldRemainingMs).toBeGreaterThan(0);
		expect(session.fullContextHoldRemainingMs).toBeLessThanOrEqual(FIRST_WAIT_MS);
		await scheduler.wait(FIRST_WAIT_MS / 3);
		expect(requests.resume).toHaveBeenCalledTimes(1);
		expect(notices).toHaveLength(2);
		const notice = notices[1]!;
		expect(notice.level).toBe("warning");
		expect(notice.message).toContain(HOLD_FRAGMENT);
		expect(notice.message).toContain("kept in the queue");
		expect(notice.message).toContain("/new");
		expect(notice.message).not.toContain("/compact");
		expect(notice.message).not.toContain("/shake");
		// The queued message stays in its queue; it is not folded into the context.
		expect(session.agent.hasQueuedMessages()).toBe(true);
		expect(inContext("second")).toBe(false);
	});

	it("makes exactly one request when the wait ends by its timer, however many messages wait", async () => {
		const requests = spyRequests();
		const notices = collectNotices();
		await endTurn(overflow());
		await endTurn(overflow());
		expect(session.fullContextHoldActive).toBe(true);
		const before = requests.count();
		queueFollowUp("one");
		queueFollowUp("two");
		queueFollowUp("three");
		expect(requests.count()).toBe(before);

		await waitForHoldEnd();

		expect(requests.count()).toBe(before + 1);
		expect(requests.resume).toHaveBeenCalledTimes(1);
		// The one turn takes every message that waited.
		expect(requests.taken.at(-1)).toHaveLength(3);

		// That turn fails the same way: the next wait is twice as long, and no second notice comes.
		await endTurn(overflow());
		expect(session.fullContextHoldActive).toBe(true);
		expect(session.fullContextHoldRemainingMs).toBeGreaterThan(FIRST_WAIT_MS);
		expect(notices.filter(notice => notice.message.includes(HOLD_FRAGMENT))).toHaveLength(1);
		// The repeat dead end's own warning is not shown either.
		expect(notices).toHaveLength(2);
	});

	it("does not wait after failures for another reason", async () => {
		const requests = spyRequests();
		const notices = collectNotices();
		for (let i = 0; i < 3; i++) {
			queueFollowUp(`message ${i}`);
			await endTurn(otherFailure(), { compacts: false });
			expect(session.fullContextHoldActive).toBe(false);
		}
		expect(requests.resume).toHaveBeenCalledTimes(3);
		expect(notices.filter(notice => notice.message.includes(HOLD_FRAGMENT))).toHaveLength(0);
	});

	it("a person's message starts its turn at once and ends the wait", async () => {
		const requests = spyRequests();
		await endTurn(overflow());
		await endTurn(overflow());
		expect(session.fullContextHoldActive).toBe(true);
		const before = requests.count();

		await session.prompt("please look at this");

		expect(session.fullContextHoldActive).toBe(false);
		expect(requests.prompt).toHaveBeenCalledTimes(1);
		expect(requests.count()).toBe(before + 1);
	});

	it("goal continuation waits for the wait's end", async () => {
		const requests = spyRequests();
		const changes: boolean[] = [];
		session.onFullContextHoldChange(active => changes.push(active));
		const now = Date.now();
		session.setGoalModeState({
			enabled: true,
			mode: "active",
			goal: {
				id: "g1",
				objective: "finish the ongoing work",
				status: "active",
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: now,
				updatedAt: now,
			},
		});
		await endTurn(overflow());
		const afterFirst = requests.count();
		await endTurn(overflow());
		expect(session.fullContextHoldActive).toBe(true);
		expect(changes).toEqual([true]);
		await scheduler.wait(FIRST_WAIT_MS / 3);
		expect(requests.count()).toBe(afterFirst);
		await waitForHoldEnd();
		expect(changes).toEqual([true, false]);
	});

	describe("what can help ends the wait at once", () => {
		async function hold(): Promise<ReturnType<typeof spyRequests>> {
			const requests = spyRequests();
			await endTurn(overflow());
			await endTurn(overflow());
			expect(session.fullContextHoldActive).toBe(true);
			return requests;
		}

		it("another model with a larger window", async () => {
			await hold();
			const bundled = getBundledModel("anthropic", "claude-opus-4-5");
			if (!bundled) throw new Error("Expected built-in anthropic model to exist");
			await session.setModel({ ...bundled, contextWindow: 1_000_000 });
			expect(session.model?.id).toBe("claude-opus-4-5");
			expect(session.fullContextHoldActive).toBe(false);
		});

		it("a move in the tree back to the latest compaction", async () => {
			const firstKept = sessionManager.getLeafId()!;
			sessionManager.appendCompaction("compacted", undefined, firstKept, 250_000);
			const compactionId = sessionManager.getLeafId()!;
			sessionManager.appendMessage({ role: "user", content: "more", timestamp: Date.now() });
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
			const notices = collectNotices();
			await hold();
			expect(notices.at(-1)!.message).toContain("/tree");

			await session.navigateTree(compactionId);

			expect(session.fullContextHoldActive).toBe(false);
		});

		it("a new compaction", async () => {
			await hold();
			compactionWorks = true;
			sessionManager.appendMessage({ role: "user", content: "x ".repeat(40_000), timestamp: Date.now() });
			sessionManager.appendMessage({ role: "user", content: "next", timestamp: Date.now() });
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);

			await session.compact();

			expect(session.fullContextHoldActive).toBe(false);
		});

		it("a smaller context", async () => {
			session.agent.replaceMessages([
				...session.agent.state.messages,
				{ role: "user", content: "a long paste", timestamp: Date.now() },
			]);
			await hold();
			session.agent.replaceMessages(session.agent.state.messages.slice(0, -1));
			session.emitNotice("info", "dropped a message");
			expect(session.fullContextHoldActive).toBe(false);
		});

		it("a new session, which starts no turn of its own", async () => {
			const requests = await hold();
			const before = requests.count();
			await session.newSession();
			expect(session.fullContextHoldActive).toBe(false);
			await scheduler.wait(FIRST_WAIT_MS * 2);
			expect(requests.count()).toBe(before);
		});
	});

	describe("a move to another conversation ends the wait there at once", () => {
		let home: TempDir | undefined;

		afterEach(() => {
			home?.removeSync();
			home = undefined;
		});

		/** The session in memory, waiting after two dead ends. */
		async function holdInMemory(): Promise<ReturnType<typeof spyRequests>> {
			const requests = spyRequests();
			await endTurn(overflow());
			await endTurn(overflow());
			expect(session.fullContextHoldActive).toBe(true);
			return requests;
		}

		/** The session on disk, as a switch and the file reads need, waiting after two dead ends. */
		async function holdOnDisk(): Promise<ReturnType<typeof spyRequests>> {
			await session.dispose();
			home = TempDir.createSync("pi-full-context-hold-");
			sessionManager = SessionManager.create(home.path(), home.path());
			sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
			session = createTestSession(sessionManager);
			const requests = spyRequests();
			await endTurn(overflow());
			await endTurn(overflow());
			expect(session.fullContextHoldActive).toBe(true);
			return requests;
		}

		/** A conversation of six messages on the same model, with no compaction: nothing in it helps the old one. */
		async function otherConversation(): Promise<string> {
			const other = SessionManager.create(home!.path(), home!.path());
			for (let i = 0; i < 6; i++) {
				if (i % 2 === 0) other.appendMessage({ role: "user", content: `other ${i}`, timestamp: Date.now() });
				else other.appendMessage(assistant({ content: [{ type: "text", text: `reply ${i}` }] }));
			}
			await other.flush();
			const file = other.getSessionFile()!;
			await other.close();
			return file;
		}

		/** In the conversation opened, a message that asks for a turn starts one at once, and no other turn follows. */
		async function expectTurnsAtOnce(requests: ReturnType<typeof spyRequests>): Promise<void> {
			expect(session.fullContextHoldActive).toBe(false);
			const before = requests.count();
			const started = await session.sendCustomMessage(
				{ customType: "test-ping", content: "PING", display: false },
				{ triggerTurn: true },
			);
			expect(started).toBe(true);
			expect(requests.count()).toBe(before + 1);
			await scheduler.wait(FIRST_WAIT_MS * 2);
			await session.waitForIdle();
			expect(requests.count()).toBe(before + 1);
		}

		it("a switch to another conversation", async () => {
			const requests = await holdOnDisk();
			const file = await otherConversation();
			expect(await session.switchSession(file, { keepCwd: true })).toBe(true);
			expect(session.sessionManager.getSessionFile()).toBe(file);
			await expectTurnsAtOnce(requests);
		});

		it("a fork", async () => {
			const requests = await holdInMemory();
			const first = session.sessionManager.getEntries().find(entry => entry.type === "message")!.id;
			expect(await session.fork(first)).toBe(true);
			await expectTurnsAtOnce(requests);
		});

		it("a branch", async () => {
			const requests = await holdInMemory();
			const first = session.sessionManager.getEntries().find(entry => entry.type === "message")!.id;
			await session.branch(first);
			await expectTurnsAtOnce(requests);
		});

		for (const [name, leave] of [
			["/new", () => session.newSession()],
			["/clear", () => session.resetSessionContext()],
		] as const) {
			it(`${name} writes a message that asked for a turn into the conversation left, and tells its sender`, async () => {
				const requests = await holdOnDisk();
				const oldFile = session.sessionManager.getSessionFile()!;
				let dropped = 0;
				const started = await session.sendCustomMessage(
					{ customType: "test-card", content: "HELD_CARD", display: false },
					{ triggerTurn: true, onDropped: () => dropped++ },
				);
				expect(started).toBe(false);
				const before = requests.count();

				await leave();
				await scheduler.wait(FIRST_WAIT_MS * 2);
				await session.waitForIdle();
				await session.sessionManager.flush();

				expect(dropped).toBe(1);
				expect(requests.count()).toBe(before);
				const inFile = (file: string) => fs.readFileSync(file, "utf8").split("HELD_CARD").length - 1;
				expect(inFile(oldFile)).toBe(1);
				const others = fs
					.readdirSync(home!.path())
					.filter(file => file.endsWith(".jsonl") && path.join(home!.path(), file) !== oldFile);
				expect(others.map(file => inFile(path.join(home!.path(), file)))).toEqual(others.map(() => 0));
				if (name === "/new") {
					expect(session.agent.state.messages.some(message => JSON.stringify(message).includes("HELD_CARD"))).toBe(
						false,
					);
				}
			});
		}
	});

	it("a manual /compact that fails in this state does not end the wait, so the notice does not name it", async () => {
		await endTurn(overflow());
		await endTurn(overflow());
		expect(session.fullContextHoldActive).toBe(true);
		await session.compact().catch(() => {});
		expect(session.fullContextHoldActive).toBe(true);
	});
});
