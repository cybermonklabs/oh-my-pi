/**
 * Mid-run compaction's planner (`#persistTurnMessagesForMidRunCompaction`) asks, for each message of the turn that just
 * ended, whether the branch holds it, and writes the missing ones in the turn's order before it compacts. It asks by
 * persistence key, and a reply from outside the agent's runs can have the key of a run's reply: the same millisecond,
 * provider, model and stop reason, and no response id. The stamp stored with the outside reply (`isReplyOutsideRuns`)
 * tells the two apart. A planner that reads the outside reply as the run's never writes the run's reply.
 *
 * Each session row runs a real session whose first reply R calls a tool and crosses the mid-run threshold. The session
 * manager refuses R's own `message_end` write once, as a store with a transient failure does; in the repair rows it
 * refuses the tool result's first write too, so the branch holds neither when the planner looks. The planner runs only
 * after those writes have failed: the session's turn-end hook runs other steps before it (prewalk, advisors), and a
 * write that fails fast has settled by then. In the rows with an outside reply, an outside reply O with R's key is
 * emitted, as an extension's `message_end` is, and written before the planner runs. Each row with O has a control
 * row without it, which shows what the planner does when nothing collides with R.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, isReplyOutsideRuns } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	sessionMessagePersistenceKey,
	turnPersistenceReducer,
} from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { TempDir } from "@oh-my-pi/pi-utils";

/** The summary the mocked compaction writes: the second request carries it only when the mid-run compaction ran. */
const SUMMARY = "MID-RUN-PLANNER-OUTSIDE-KEY-SUMMARY";
/** The text of the reply from outside the agent's runs. */
const OUTSIDE_TEXT = "OUTSIDE reply with the run reply's persistence key";
/** The id of the tool call R makes. */
const CALL_ID = "tc-0";

function usage(input: number) {
	return {
		input,
		output: 100,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + 100,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

// The rows await real signals across the session's write queue and the agent loop; fake timers cannot drive those.
// The timer is a failure-only watchdog: the signal ends the wait as soon as it arrives, so a passing row never waits.
async function raceWithTimeout<T, F>(promise: Promise<T>, timeoutMs: number, timeoutValue: F): Promise<T | F> {
	const timeout = Promise.withResolvers<F>();
	const timer = setTimeout(() => timeout.resolve(timeoutValue), timeoutMs);
	try {
		return await Promise.race([promise, timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}

describe("mid-run compaction's planner beside an outside reply with the run reply's key", () => {
	let tempDir: TempDir;
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@pi-midrun-planner-outside-key-shared-");
		authStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(sharedDir.path(), "models.yml"));
	});

	afterAll(() => {
		authStorage.close();
		sharedDir.removeSync();
	});

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-midrun-planner-outside-key-");
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	/**
	 * Runs one prompt: R calls the tool, its tool result comes back, and the planner runs at that turn's end. The store
	 * refuses R's first write, and the tool result's first write when `refuseToolResult` is set. With `outsideReply`, O
	 * (R's key, other content) is emitted from outside the runs and written before the planner runs; with
	 * `rebuildIndex`, a custom entry after it moves the leaf, so the planner builds its key index again from the branch.
	 * Returns what the row reads: the turn's entries on the branch in order, the writes the store refused, and whether
	 * the mid-run compaction ran.
	 */
	async function runTurn(options: { outsideReply: boolean; refuseToolResult: boolean; rebuildIndex?: boolean }) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const settings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.methodOrder": ["soft"],
			"compaction.autoContinue": true,
			"compaction.midTurnEnabled": true,
			"compaction.thresholdTokens": 1000,
			"compaction.thresholdPercent": -1,
			"contextPromotion.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
		});
		const sessionManager = SessionManager.inMemory(tempDir.path());
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: SUMMARY,
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));

		// The store refuses the first write of the run's reply and, when asked, of the tool result; every later write of
		// them (the planner's) goes through. The first try of the tool result's write, refused or not, is the signal that
		// the turn's own writes have run.
		const refused: string[] = [];
		let replyRefused = false;
		let resultRefused = !options.refuseToolResult;
		const resultWriteTried = Promise.withResolvers<void>();
		vi.spyOn(sessionManager, "appendMessage").mockImplementation(message => {
			if (message.role === "toolResult") resultWriteTried.resolve();
			if (
				!replyRefused &&
				message.role === "assistant" &&
				message.stopReason === "toolUse" &&
				!isReplyOutsideRuns(message)
			) {
				replyRefused = true;
				refused.push(message.role);
				throw new Error("transient journal write failure");
			}
			if (!resultRefused && message.role === "toolResult") {
				resultRefused = true;
				refused.push(message.role);
				throw new Error("transient journal write failure");
			}
			return SessionManager.prototype.appendMessage.call(sessionManager, message);
		});

		const tool: AgentTool = {
			name: "bash",
			label: "Bash",
			description: "Mock bash tool",
			parameters: type({}),
			execute: async () => ({ content: [{ type: "text" as const, text: "tool output" }] }),
		};
		const observedContexts: string[][] = [];
		let call = 0;
		let reply: AssistantMessage | undefined;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [tool], messages: [] },
			convertToLlm,
			streamFn: (_model, context) => {
				const index = call++;
				observedContexts.push(context.messages.map(message => JSON.stringify(message)));
				const stream = new AssistantMessageEventStream();
				const reason = index === 0 ? ("toolUse" as const) : ("stop" as const);
				const message: AssistantMessage =
					index === 0
						? {
								role: "assistant",
								content: [{ type: "toolCall", id: CALL_ID, name: tool.name, arguments: { cmd: "pwd" } }],
								api: "anthropic-messages",
								provider: "anthropic",
								model: "claude-sonnet-4-5",
								usage: usage(50_000),
								stopReason: reason,
								timestamp: Date.now(),
							}
						: {
								role: "assistant",
								content: [{ type: "text", text: "All done." }],
								api: "anthropic-messages",
								provider: "anthropic",
								model: "claude-sonnet-4-5",
								usage: usage(200),
								stopReason: reason,
								timestamp: Date.now(),
							};
				if (index === 0) reply = message;
				queueMicrotask(() => {
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason, message });
				});
				return stream;
			},
		});

		// The session registers its turn-end hook, which runs the planner, at construction. Ahead of it at the tool turn's
		// end: wait until the turn's own writes have been tried and have settled, then write O when the row has one. The
		// hook runs only during the prompt, after `session` below is set.
		let resultWriteSeen: boolean | undefined;
		let beforePlannerDone = false;
		const setOnTurnEnd = agent.setOnTurnEnd.bind(agent);
		agent.setOnTurnEnd = hook =>
			setOnTurnEnd(
				hook &&
					(async (messages, signal, context) => {
						const turnReply = context?.message;
						// The tool turn's end, the one that continues. Any copy of R carries R's key fields.
						if (!beforePlannerDone && turnReply?.role === "assistant" && turnReply.stopReason === "toolUse") {
							beforePlannerDone = true;
							resultWriteSeen = await raceWithTimeout(
								resultWriteTried.promise.then(() => true),
								4_000,
								false,
							);
							await session.settleInFlightMessagePersistence();
							if (options.outsideReply) {
								const outside: AssistantMessage = {
									role: "assistant",
									content: [{ type: "text", text: OUTSIDE_TEXT }],
									api: turnReply.api,
									provider: turnReply.provider,
									model: turnReply.model,
									usage: structuredClone(turnReply.usage),
									stopReason: turnReply.stopReason,
									timestamp: turnReply.timestamp,
								};
								session.agent.emitExternalEvent({ type: "message_end", message: outside });
								await session.settleInFlightMessagePersistence();
								// An entry the session's own message writes do not make (a custom entry) moves the leaf, so the
								// planner's key index is built again from the branch, with O on it.
								if (options.rebuildIndex) session.sessionManager.appendCustomEntry("index-rebuild", { n: 1 });
							}
						}
						return hook(messages, signal, context);
					}),
			);

		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			toolRegistry: new Map([[tool.name, tool]]),
		});
		sessions.push(session);

		const prompt = await raceWithTimeout(
			session.prompt("work on the release").then(() => "settled" as const),
			8_000,
			"blocked" as const,
		);
		await session.settleInFlightMessagePersistence();

		const replyKey = reply ? sessionMessagePersistenceKey(reply) : undefined;
		const turn = sessionManager.getBranch().flatMap(entry => {
			if (entry.type !== "message") return [];
			const message = entry.message;
			if (message.role === "toolResult") return message.toolCallId === CALL_ID ? ["tool result"] : [];
			if (message.role !== "assistant" || replyKey === undefined) return [];
			if (sessionMessagePersistenceKey(message) !== replyKey) return [];
			return [isReplyOutsideRuns(message) ? "outside reply" : "run reply"];
		});
		return {
			prompt,
			resultWriteSeen,
			refused,
			compacted: observedContexts[1]?.join("\n").includes(SUMMARY) ?? false,
			turn,
		};
	}

	it("writes the run's reply before its tool result when an outside reply has the reply's key", async () => {
		expect(await runTurn({ outsideReply: true, refuseToolResult: true })).toEqual({
			prompt: "settled",
			resultWriteSeen: true,
			refused: ["assistant", "toolResult"],
			compacted: true,
			// The outside reply is no run's reply: the planner still finds R missing and writes it ahead of its result.
			turn: ["outside reply", "run reply", "tool result"],
		});
	}, 20_000);

	it("control: writes the run's reply before its tool result when nothing has the reply's key", async () => {
		expect(await runTurn({ outsideReply: false, refuseToolResult: true })).toEqual({
			prompt: "settled",
			resultWriteSeen: true,
			refused: ["assistant", "toolResult"],
			compacted: true,
			turn: ["run reply", "tool result"],
		});
	}, 20_000);

	it("refuses to compact a stored result without its reply when an outside reply has the reply's key", async () => {
		expect(await runTurn({ outsideReply: true, refuseToolResult: false })).toEqual({
			prompt: "settled",
			resultWriteSeen: true,
			refused: ["assistant"],
			// R is missing and its tool result is stored, as in the control: the planner reads the turn out of order and
			// leaves the branch uncompacted rather than compacting a result whose call no entry holds.
			compacted: false,
			// The tool result's own write went through before O was written.
			turn: ["tool result", "outside reply"],
		});
	}, 20_000);

	it("control: refuses to compact a stored result without its reply when nothing has the reply's key", async () => {
		expect(await runTurn({ outsideReply: false, refuseToolResult: false })).toEqual({
			prompt: "settled",
			resultWriteSeen: true,
			refused: ["assistant"],
			compacted: false,
			turn: ["tool result"],
		});
	}, 20_000);

	it("writes the run's reply before its tool result when the key index is built again after the outside reply", async () => {
		expect(await runTurn({ outsideReply: true, refuseToolResult: true, rebuildIndex: true })).toEqual({
			prompt: "settled",
			resultWriteSeen: true,
			refused: ["assistant", "toolResult"],
			compacted: true,
			turn: ["outside reply", "run reply", "tool result"],
		});
	}, 20_000);

	it("refuses to compact a stored result without its reply when the key index is built again after the outside reply", async () => {
		expect(await runTurn({ outsideReply: true, refuseToolResult: false, rebuildIndex: true })).toEqual({
			prompt: "settled",
			resultWriteSeen: true,
			refused: ["assistant"],
			compacted: false,
			turn: ["tool result", "outside reply"],
		});
	}, 20_000);
});

describe("the persistence reader's key query", () => {
	const reply: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "a reply" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: usage(0),
		stopReason: "stop",
		timestamp: 1_000,
	};
	const outside = { ...reply, outsideRuns: true as const };
	const key = sessionMessagePersistenceKey(reply)!;

	function holding(message: AgentMessage) {
		const state = turnPersistenceReducer.init();
		const entry = { type: "message", id: "entry", parentId: null, timestamp: "", message } as SessionEntry;
		turnPersistenceReducer.step(state, entry, { onPath: true });
		return {
			unstamped: turnPersistenceReducer.read(state, 0, { key }).present,
			run: turnPersistenceReducer.read(state, 0, { key, outsideRuns: false }).present,
			outside: turnPersistenceReducer.read(state, 0, { key, outsideRuns: true }).present,
		};
	}

	it("counts an entry with the key only when its outside stamp is the one asked about", () => {
		expect(sessionMessagePersistenceKey(outside)).toBe(key);
		expect({ runReply: holding(reply), outsideReply: holding(outside) }).toEqual({
			// A query without the stamp asks for a run's message, as an unstamped reply is one.
			runReply: { unstamped: true, run: true, outside: false },
			outsideReply: { unstamped: false, run: false, outside: true },
		});
	});
});
