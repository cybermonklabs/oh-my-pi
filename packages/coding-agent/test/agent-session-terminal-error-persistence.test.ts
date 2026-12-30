import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionMessagePersistenceKey } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { TempDir } from "@oh-my-pi/pi-utils";

const failingToolSchema = type({ value: type("string") });
const failingTool: AgentTool<typeof failingToolSchema, Record<string, never>> = {
	name: "boom",
	label: "Boom",
	description: "Always fails",
	parameters: failingToolSchema,
	async execute() {
		return { content: [{ type: "text", text: "invalid javascript" }], isError: true };
	},
};

type Harness = { session: AgentSession; tempDir: TempDir };
const activeHarnesses: Harness[] = [];
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;

beforeAll(async () => {
	authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("mock", "test-key");
	modelRegistry = new ModelRegistry(authStorage);
});

afterAll(() => {
	authStorage.close();
});

async function createHarness(responses: MockResponse[]): Promise<Harness & { sessionManager: SessionManager }> {
	const tempDir = TempDir.createSync("@pi-terminal-error-persistence-");
	const mock = createMockModel({ responses });
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.reminders": false,
	});
	settings.setModelRole("default", `${mock.provider}/${mock.id}`);
	const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
	const tools = [failingTool as AgentTool];
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: mock, systemPrompt: ["Test"], tools, messages: [] },
		convertToLlm,
		streamFn: mock.stream,
	});
	const session = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
	});
	const harness = { session, tempDir };
	activeHarnesses.push(harness);
	return { ...harness, sessionManager };
}

function persistedErrorTurns(sessionManager: SessionManager): AssistantMessage[] {
	return sessionManager
		.getEntries()
		.filter(entry => entry.type === "message")
		.map(entry => entry.message as AgentMessage)
		.filter((message): message is AssistantMessage => message.role === "assistant" && message.stopReason === "error");
}

afterEach(async () => {
	for (const harness of activeHarnesses.splice(0)) {
		await harness.session.dispose();
		harness.tempDir.removeSync();
	}
	vi.restoreAllMocks();
});

describe("AgentSession terminal error persistence", () => {
	// #6249: a non-retriable provider error on the continuation turn after a failed
	// tool result ended the run, but #persistSessionMessageIfMissing dropped the
	// empty error turn, so the session JSONL stopped at the tool result and the
	// provider errorMessage was lost with no durable record of why the run stopped.
	it("persists the terminal empty error turn that ends the run after a failed tool result", async () => {
		const { session, sessionManager } = await createHarness([
			{
				content: [{ type: "toolCall", id: "call-1", name: "boom", arguments: { value: "x" } }],
				stopReason: "toolUse",
			},
			{ content: [], stopReason: "error", errorMessage: "provider rejected the continuation" },
		]);

		await session.prompt("run the tool then fail");
		await session.waitForIdle();

		const errorTurns = persistedErrorTurns(sessionManager);
		expect(errorTurns).toHaveLength(1);
		expect(errorTurns[0]?.errorMessage).toBe("provider rejected the continuation");
	});

	it("records the terminal error turn without a phantom retry when retry is disabled", async () => {
		const retryEvents: string[] = [];
		const { session, sessionManager } = await createHarness([
			{ content: [], stopReason: "error", errorMessage: "hard provider failure" },
		]);
		session.subscribe(event => {
			if (event.type === "auto_retry_start" || event.type === "auto_retry_end") retryEvents.push(event.type);
		});

		await session.prompt("fail immediately");
		await session.waitForIdle();

		expect(retryEvents).toHaveLength(0);
		const errorTurns = persistedErrorTurns(sessionManager);
		expect(errorTurns).toHaveLength(1);
		expect(errorTurns[0]?.errorMessage).toBe("hard provider failure");
	});

	it("does not persist a terminal error turn that carried real text", async () => {
		const { session, sessionManager } = await createHarness([
			{
				content: [{ type: "text", text: "partial answer before the error" }],
				stopReason: "error",
				errorMessage: "stream cut",
			},
		]);

		await session.prompt("stream then error");
		await session.waitForIdle();

		// The turn streamed substantive text, so #persistSessionMessageIfMissing
		// keeps it via the normal path (one persisted copy, not two).
		expect(persistedErrorTurns(sessionManager)).toHaveLength(1);
	});

	// A content-less error turn is not written at its message_end; the terminal step writes it later. A reply from
	// outside the run that arrives at that message_end is stored at its own message_end, first: the failed turn written
	// after it read as the reply's outcome, in the order no live context held. The failed turn goes in its own place,
	// after its input and before the reply, as the live context holds them.
	it.each([false, true])(
		"stores the terminal empty error turn in its own place, before a reply from outside the run (outside reply: %p)",
		async outside => {
			const { session, sessionManager } = await createHarness([
				{ content: [], stopReason: "error", errorMessage: "400 Bad Request: invalid_request_error" },
			]);
			let sent = false;
			session.subscribe(event => {
				if (!outside || sent || event.type !== "message_end" || event.message.role !== "assistant") return;
				sent = true;
				session.agent.emitExternalEvent({
					type: "message_end",
					message: {
						...structuredClone(event.message),
						content: [{ type: "text", text: "Outside note." }],
						stopReason: "stop",
						errorMessage: undefined,
						timestamp: event.message.timestamp + 7,
					},
				});
			});

			await session.prompt("fail beside an outside reply");
			await session.waitForIdle();
			await sessionManager.flush();

			const rows = (messages: readonly AgentMessage[]) =>
				messages.flatMap(message => {
					if (message.role === "user") return ["user"];
					if (message.role !== "assistant") return [];
					const text = message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
					return [`${message.stopReason}: ${text}`];
				});
			const stored = rows(
				sessionManager.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : [])),
			);
			expect({ stored, live: rows(session.agent.state.messages) }).toEqual({
				stored: outside ? ["user", "error: ", "stop: Outside note."] : ["user", "error: "],
				live: outside ? ["user", "error: ", "stop: Outside note."] : ["user", "error: "],
			});
		},
	);

	/** A reply from outside the run, made from one of the run's turns. */
	function outsideReply(base: AssistantMessage, text: string, timestamp: number): AssistantMessage {
		return {
			...structuredClone(base),
			content: [{ type: "text", text }],
			stopReason: "stop",
			errorMessage: undefined,
			timestamp,
		};
	}

	/** Each assistant turn on the stored branch, by its error or its text. */
	function storedAssistantTurns(sessionManager: SessionManager): string[] {
		return sessionManager.getBranch().flatMap(entry => {
			if (entry.type !== "message" || entry.message.role !== "assistant") return [];
			const { message } = entry;
			const text = message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
			return [message.errorMessage ?? text];
		});
	}

	const terminalFailure = "400 Bad Request: invalid_request_error (the run's own failure)";

	// An empty failed turn from outside the run, made from the run's turn as it started, can share the run's failed turn's
	// persistence key. It takes no place of the run's turn: the run's failure goes after the outside rows stored before
	// it, and before the reply stored after it.
	for (const sameKey of [false, true]) {
		it(`keeps the failed turn's place beside an earlier empty turn from outside the run (same key: ${sameKey})`, async () => {
			const { session, sessionManager } = await createHarness([
				{ content: [], stopReason: "error", errorMessage: terminalFailure },
			]);
			let earlier: AssistantMessage | undefined;
			let ending: AssistantMessage | undefined;
			const release = session.agent.subscribe(event => {
				if (event.type !== "message_start" && event.type !== "message_end") return;
				if (event.message.role !== "assistant") return;
				if (event.type === "message_start" && !earlier) {
					const started = event.message;
					earlier = {
						...structuredClone(started),
						stopReason: "error",
						content: [],
						errorMessage: "Earlier failure from outside the run",
						timestamp: started.timestamp - (sameKey ? 0 : 1),
					};
					session.agent.emitExternalEvent({ type: "message_end", message: earlier });
					session.agent.emitExternalEvent({
						type: "message_end",
						message: outsideReply(started, "Outside earlier", started.timestamp + 10),
					});
				}
				if (event.type === "message_end" && event.message.errorMessage === terminalFailure && !ending) {
					ending = event.message;
					session.agent.emitExternalEvent({
						type: "message_end",
						message: outsideReply(ending, "Outside later", ending.timestamp + 20),
					});
				}
			});
			try {
				await session.prompt("Fail beside outside turns");
				await session.waitForIdle();
				await sessionManager.flush();
			} finally {
				release();
			}
			const [earlierKey, endingKey] = [earlier, ending].map(turn => turn && sessionMessagePersistenceKey(turn));
			expect({ earlierKey: typeof earlierKey, endingKey: typeof endingKey }).toEqual({
				earlierKey: "string",
				endingKey: "string",
			});
			expect(earlierKey === endingKey).toBe(sameKey);
			expect(storedAssistantTurns(sessionManager)).toEqual(["Outside earlier", terminalFailure, "Outside later"]);
		});
	}

	// No count of other empty turns noted meanwhile drops the run's failed turn's place.
	for (const total of [32, 33]) {
		it(`keeps the failed turn's place among ${total} empty turns noted`, async () => {
			const { session, sessionManager } = await createHarness([
				{ content: [], stopReason: "error", errorMessage: terminalFailure },
			]);
			let emitted = 0;
			const release = session.subscribe(event => {
				if (emitted || event.type !== "message_end" || event.message.role !== "assistant") return;
				if (event.message.errorMessage !== terminalFailure) return;
				const base = event.message;
				emitted++;
				session.agent.emitExternalEvent({
					type: "message_end",
					message: outsideReply(base, "Outside later", base.timestamp + 10),
				});
				for (let index = 1; index < total; index++) {
					emitted++;
					session.agent.emitExternalEvent({
						type: "message_end",
						message: {
							...structuredClone(base),
							errorMessage: `Other unfinished error ${index}`,
							timestamp: base.timestamp + 10 + index,
						},
					});
				}
			});
			try {
				await session.prompt("Fail among other empty turns");
				await session.waitForIdle();
				await sessionManager.flush();
			} finally {
				release();
			}
			expect({ emitted, stored: storedAssistantTurns(sessionManager) }).toEqual({
				emitted: total,
				stored: [terminalFailure, "Outside later"],
			});
		});
	}

	// The turn's id is a field of the message, so every copy keeps it: the live context's copy, the copy the session
	// writes and the copy the session file holds when it is read again. Once the session is idle, it holds no place.
	it("keeps the failed turn's id in the session file read again, and no place once idle", async () => {
		const { session, sessionManager, tempDir } = await createHarness([
			{ content: [], stopReason: "error", errorMessage: terminalFailure },
		]);
		let sent = false;
		session.subscribe(event => {
			if (sent || event.type !== "message_end" || event.message.role !== "assistant") return;
			sent = true;
			session.agent.emitExternalEvent({
				type: "message_end",
				message: outsideReply(event.message, "Outside reply", event.message.timestamp + 7),
			});
		});
		await session.prompt("Fail, then reopen");
		await session.waitForIdle();
		await sessionManager.flush();
		const failedIds = (messages: readonly AgentMessage[]) =>
			messages.flatMap(message =>
				message.role === "assistant" && message.stopReason === "error" ? [message.turnId] : [],
			);
		const live = failedIds(session.agent.state.messages);
		const reopened = await SessionManager.open(sessionManager.getSessionFile()!, tempDir.path());
		try {
			const stored = failedIds(
				reopened.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : [])),
			);
			expect({
				idType: typeof live[0],
				stored,
				order: storedAssistantTurns(reopened),
				places: session.unwrittenEmptyTurnPlaceCount,
			}).toEqual({
				idType: "string",
				stored: live,
				order: [terminalFailure, "Outside reply"],
				places: 0,
			});
		} finally {
			await reopened.close();
		}
	});

	// A failed turn whose write throws keeps its place past its writer: no writer removes it. The run's end does,
	// once its messages are stored and nothing can still write the turn, so the session holds no place once idle.
	it("drops the place of a failed turn whose write throws once its run is over", async () => {
		const { session, sessionManager } = await createHarness([
			{ content: [], stopReason: "error", errorMessage: terminalFailure },
		]);
		const append = sessionManager.appendMessage.bind(sessionManager);
		let refused = 0;
		vi.spyOn(sessionManager, "appendMessage").mockImplementation(message => {
			if (message.role === "assistant" && message.stopReason === "error") {
				refused++;
				throw new Error("disk full");
			}
			return append(message);
		});
		let placesSeen = 0;
		session.subscribe(() => {
			placesSeen = Math.max(placesSeen, session.unwrittenEmptyTurnPlaceCount);
		});
		await session.prompt("Fail, and fail to write the failure");
		await session.waitForIdle();
		await sessionManager.flush();
		// The run's end retires its turns once the message writes before it are done, a promise reaction away.
		for (let turn = 0; turn < 100 && session.unwrittenEmptyTurnPlaceCount > 0; turn++) await Promise.resolve();
		expect({
			refused,
			placesSeen,
			stored: persistedErrorTurns(sessionManager).length,
			places: session.unwrittenEmptyTurnPlaceCount,
		}).toEqual({ refused: 1, placesSeen: 1, stored: 0, places: 0 });
	});
});
