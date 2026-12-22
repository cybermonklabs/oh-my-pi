import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { EVAL_STATE_CONTEXT_TYPE } from "@oh-my-pi/pi-coding-agent/eval/state";
import {
	collectPendingToolCalls,
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	INTERRUPTED_TURN_ERROR,
	isRestoreSkippedCallResult,
	SESSION_EXIT_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { restoreRunsBatchAgain } from "@oh-my-pi/pi-coding-agent/task/restore";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";

const zeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(model: Model, fields: Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: zeroUsage,
		stopReason: "stop",
		timestamp: Date.now(),
		...fields,
	};
}

const probeSchema = type({ value: "string" });

/** A `probe` tool recording each run's `value` in `executed`. */
function probeTool(executed: string[]): AgentTool {
	const tool: AgentTool<typeof probeSchema, { value: string }> = {
		name: "probe",
		label: "Probe",
		description: "Probe tool",
		parameters: probeSchema,
		async execute(_toolCallId, params) {
			executed.push(params.value);
			return { content: [{ type: "text", text: `ok:${params.value}` }], details: params };
		},
	};
	return tool as AgentTool;
}

/** `persisted` with the records resume-time exit recovery (sdk.ts) closes its cut-off turn with. */
function closedByExitRecovery(persisted: Message[]): Message[] {
	const manager = SessionManager.inMemory();
	for (const message of persisted) manager.appendMessage(message);
	const branch = manager.getBranch();
	const abort = createInterruptedTurnAbortMessage(branch, undefined, { assumeExit: true });
	if (!abort) throw new Error("Expected an unfinished turn to close");
	return [...persisted, ...createInterruptedToolResults(branch), abort];
}

describe("AgentSession.restoreInterruptedTurn (omp --restore)", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-restore-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	/** A session reopened from `persisted` as `--resume` builds it, its model answering from `responses`. */
	function reopen(
		model: Model,
		persisted: Message[],
		tools: AgentTool[],
		responses: MockResponse[],
		evalToolSession?: ToolSession,
	) {
		const sessionManager = SessionManager.inMemory();
		for (const message of persisted) sessionManager.appendMessage(message);
		return open(model, sessionManager, tools, responses, evalToolSession);
	}

	/** A session over `sessionManager`'s transcript, its model answering from `responses`. */
	function open(
		model: Model,
		sessionManager: SessionManager,
		tools: AgentTool[],
		responses: MockHandler[],
		evalToolSession?: ToolSession,
	) {
		const mock = createMockModel({ responses });
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools,
				messages: sessionManager.buildSessionContext().messages,
			},
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
			evalToolSession,
		});
		session.subscribe(() => {});
		return { session, mock };
	}

	it.each([false, true])("persists a child receipt without replaying an unknown sibling (closed=%s)", async closed => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const persisted: Message[] = [
			{ role: "user", content: "run the probes", timestamp: Date.now() },
			assistant(model, {
				content: [
					{ type: "toolCall", id: "call_1", name: "probe", arguments: { value: "child" } },
					{ type: "toolCall", id: "call_2", name: "probe", arguments: { value: "write" } },
				],
				stopReason: "toolUse",
			}),
		];
		const previousError = { type: "text" as const, text: "The request failed after the job started" };
		const history = closed
			? closedByExitRecovery(persisted).map(message =>
					message.role === "toolResult" && message.toolCallId === "call_1"
						? { ...message, content: [previousError] }
						: message,
				)
			: persisted;
		const executed: string[] = [];
		const { session, mock } = reopen(
			model,
			history,
			[probeTool(executed)],
			[{ content: ["recovered"], stopReason: "stop" }],
		);
		const forecast = restoreRunsBatchAgain(session.sessionManager.getBranch(), new Set(["call_1", "call_2"]));
		await expect(session.restoreInterruptedTurn({ relaunched: { call_1: ["Worker"] } })).resolves.toBe(true);
		await session.waitForIdle();
		expect({ forecast, executed }).toEqual({ forecast: false, executed: [] });
		const modelMessages = mock.calls[0]?.context.messages;
		expect(
			modelMessages?.find(message => message.role === "toolResult" && message.toolCallId === "call_2"),
		).toMatchObject({
			isError: true,
			content: [{ type: "text", text: expect.stringContaining("outcome is unknown") }],
		});
		expect(
			modelMessages?.find(message => message.role === "toolResult" && message.toolCallId === "call_1"),
		).toMatchObject({
			isError: true,
			content: [
				{ type: "text", text: expect.stringContaining("Subagent Worker it started was relaunched") },
				closed ? previousError : { type: "text", text: expect.stringContaining("outcome is unknown") },
			],
		});
		const entry = session.sessionManager
			.getBranch()
			.findLast(
				entry =>
					entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "call_1",
			);
		expect(entry?.type === "message" && isRestoreSkippedCallResult(entry.message)).toBe(true);
	});

	it.each([{ __synthetic: true, executed: false }, { mcpOutcome: "not_sent" }])(
		"forecasts and replays a batch with explicit proof of non-dispatch: %j",
		async details => {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled Anthropic test model to exist");
			const persisted = closedByExitRecovery([
				{ role: "user", content: "run the probe", timestamp: Date.now() },
				assistant(model, {
					content: [{ type: "toolCall", id: "call_1", name: "probe", arguments: { value: "again" } }],
					stopReason: "toolUse",
				}),
			]).map(message => (message.role !== "toolResult" ? message : { ...message, details }));
			const executed: string[] = [];
			const { session } = reopen(model, persisted, [probeTool(executed)], [{ content: ["done"] }]);
			expect(restoreRunsBatchAgain(session.sessionManager.getBranch(), new Set(["call_1"]))).toBe(true);
			await expect(session.restoreInterruptedTurn()).resolves.toBe(true);
			await session.waitForIdle();
			expect(executed).toEqual(["again"]);
		},
	);

	it("updates an earlier child receipt in the saved transcript without duplicating its tool result", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const manager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "restore-receipt"));
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session file");
		for (const message of closedByExitRecovery([
			{ role: "user", content: "run the probe", timestamp: Date.now() },
			assistant(model, {
				content: [{ type: "toolCall", id: "call_1", name: "probe", arguments: { value: "write" } }],
				stopReason: "toolUse",
			}),
		])) {
			manager.appendMessage(
				message.role === "toolResult"
					? {
							...message,
							content: [{ type: "text", text: "Earlier child receipt" }, ...message.content],
							details: { restoreSkippedCall: true, existingEvidence: "previous restore" },
						}
					: message,
			);
		}
		const executed: string[] = [];
		const { session } = open(model, manager, [probeTool(executed)], [{ content: ["done"] }]);
		await expect(session.restoreInterruptedTurn({ ran: { call_1: ["Worker"] } })).resolves.toBe(true);
		await session.waitForIdle();
		await manager.flush();
		const reloaded = await SessionManager.open(file);
		const results = reloaded
			.getBranch()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []));
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({
			toolCallId: "call_1",
			isError: true,
			content: [
				{ type: "text", text: expect.stringContaining("read it with `read agent://Worker`") },
				{ type: "text", text: expect.stringContaining("outcome is unknown") },
			],
			details: { restoreSkippedCall: true, existingEvidence: "previous restore" },
		});
		expect(executed).toEqual([]);
	});

	it("goes on with a crash-cut turn without replaying the call whose outcome is unknown", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const executed: string[] = [];
		// The process died while `probe` ran: no tool result, no session_exit record.
		const { session, mock } = reopen(
			model,
			[
				{ role: "user", content: "run the probe", timestamp: Date.now() },
				assistant(model, {
					content: [{ type: "toolCall", id: "call_1", name: "probe", arguments: { value: "again" } }],
					stopReason: "toolUse",
				}),
			],
			[probeTool(executed)],
			[{ content: ["done after restore"], stopReason: "stop" }],
		);

		await expect(session.restoreInterruptedTurn()).resolves.toBe(true);
		await session.waitForIdle();

		expect(executed).toEqual([]);
		expect(mock.calls[0]?.context.messages.at(-1)).toMatchObject({
			role: "toolResult",
			toolCallId: "call_1",
			isError: true,
			content: [{ type: "text", text: expect.stringContaining("outcome is unknown") }],
		});
		expect(mock.calls.length).toBe(1);
		const last = session.agent.state.messages.at(-1);
		expect(last?.role === "assistant" && last.content).toContainEqual({ type: "text", text: "done after restore" });
	});

	for (const [label, skipped] of [
		["records a relaunched subagent without rerunning either crash-cut call", { relaunched: { call_1: ["Worker"] } }],
		[
			"does not run again a cut-off call an earlier restore did not run again, whose subagent ran since, and says where its result is",
			{ ran: { call_1: ["Worker"] } },
		],
		["reports ordinary unknown outcomes when restore relaunched no subagent", { relaunched: {} }],
	] as const) {
		it(label, async () => {
			// If this regresses, a call that started a subagent `--restore` relaunched, now or at an earlier restore,
			// runs again: its subagent's work starts a second time, and the parent gets two results for it.
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled Anthropic test model to exist");
			const executed: string[] = [];
			// The process died while both calls ran: no tool results, no session_exit record.
			const { session, mock } = reopen(
				model,
				[
					{ role: "user", content: "run both probes", timestamp: Date.now() },
					assistant(model, {
						content: [
							{ type: "toolCall", id: "call_1", name: "probe", arguments: { value: "first" } },
							{ type: "toolCall", id: "call_2", name: "probe", arguments: { value: "second" } },
						],
						stopReason: "toolUse",
					}),
				],
				[probeTool(executed)],
				[{ content: ["done after restore"], stopReason: "stop" }],
			);

			await expect(session.restoreInterruptedTurn(skipped)).resolves.toBe(true);
			await session.waitForIdle();

			expect(executed).toEqual([]);
			expect(mock.calls.length).toBe(1);
			const first = session.agent.state.messages.findLast(
				message => message.role === "toolResult" && message.toolCallId === "call_1",
			);
			const text =
				first?.role === "toolResult"
					? first.content.map(part => (part.type === "text" ? part.text : "")).join("")
					: "";
			if ("relaunched" in skipped && "call_1" in skipped.relaunched) {
				expect(text).toContain("is not run again");
				expect(text).toContain("Subagent Worker it started was relaunched by --restore and goes on with its work.");
				expect(text).toContain("as its own follow-up turn unless a `wait` takes it");
				expect(text).toContain(
					"Any of this call's work that had not started when it was cut off did not run either",
				);
			} else if ("ran" in skipped) {
				expect(text).toContain("is not run again");
				expect(text).toContain("Subagent Worker it started is not running");
				expect(text).toContain("read it with `read agent://Worker`");
			} else {
				expect(text).not.toContain("is not run again");
			}
			// The skip is marked in its details, which a later `--restore` reads, in memory and in the transcript.
			const isSkip = ("relaunched" in skipped && "call_1" in skipped.relaunched) || "ran" in skipped;
			expect(first !== undefined && isRestoreSkippedCallResult(first)).toBe(isSkip);
			await session.sessionManager.flush();
			const persisted = session.sessionManager
				.getBranch()
				.findLast(
					entry =>
						entry.type === "message" &&
						entry.message.role === "toolResult" &&
						entry.message.toolCallId === "call_1",
				);
			expect(persisted?.type === "message" && isRestoreSkippedCallResult(persisted.message)).toBe(isSkip);
		});
	}

	it("goes on with a turn exit recovery closed when the eval state snapshot follows it (#16195)", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const executed: string[] = [];
		const evalToolSession: ToolSession = {
			cwd: tempDir.path(),
			hasUI: false,
			settings: Settings.isolated(),
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			getEvalSessionId: () => "restore-eval-state",
		};
		// Eval history makes the reopened session persist an eval state snapshot right
		// after the turn the previous process's exit cut off and resume recovery closed.
		const { session, mock } = reopen(
			model,
			closedByExitRecovery([
				{ role: "user", content: "eval something", timestamp: Date.now() },
				assistant(model, {
					content: [{ type: "toolCall", id: "call_eval", name: "eval", arguments: { code: "1" } }],
					stopReason: "toolUse",
				}),
				{
					role: "toolResult",
					toolCallId: "call_eval",
					toolName: "eval",
					content: [{ type: "text", text: "1" }],
					isError: false,
					timestamp: Date.now(),
				},
				assistant(model, { content: [{ type: "text", text: "evaluated" }] }),
				{ role: "user", content: "run the probe", timestamp: Date.now() },
				assistant(model, {
					content: [{ type: "toolCall", id: "call_1", name: "probe", arguments: { value: "again" } }],
					stopReason: "toolUse",
				}),
			]),
			[probeTool(executed)],
			[{ content: ["done after restore"], stopReason: "stop" }],
			evalToolSession,
		);
		const tail = session.sessionManager.getBranch().at(-1);
		expect(tail?.type === "custom_message" && tail.customType).toBe("eval-state-context");
		// The idle "F5 to Retry" row sees the closed turn through the snapshot too.
		expect(session.hasAbortedToolCallTail).toBe(true);

		await expect(session.restoreInterruptedTurn()).resolves.toBe(true);
		await session.waitForIdle();

		expect(executed).toEqual([]);
		expect(
			mock.calls[0]?.context.messages.find(
				message => message.role === "toolResult" && message.toolCallId === "call_1",
			),
		).toMatchObject({
			isError: true,
			content: [{ type: "text", text: expect.stringContaining("outcome is unknown") }],
		});
		expect(mock.calls.length).toBe(1);
		const last = session.agent.state.messages.at(-1);
		expect(last?.role === "assistant" && last.content).toContainEqual({ type: "text", text: "done after restore" });
	});

	it("goes on with a request its owner's shutdown cut off, not with one a normal quit stopped", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const stops: Array<{ label: string; stop: (session: AgentSession) => Promise<void>; restored: boolean }> = [
			// Lifecycle teardown of a running revived agent: the dispose itself cuts the request off.
			{ label: "process-exit dispose", stop: s => s.dispose({ reason: postmortem.Reason.EXIT }), restored: true },
			// Task executor on manager shutdown: the run aborts first, then its session is released.
			{
				label: "shutdown abort, then process-exit dispose",
				stop: async s => {
					await s.abort({ reason: INTERRUPTED_TURN_ERROR });
					await s.dispose({ reason: postmortem.Reason.EXIT });
				},
				restored: true,
			},
			{ label: "normal quit", stop: s => s.dispose(), restored: false },
		];
		for (const [index, { label, stop, restored }] of stops.entries()) {
			const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), `shutdown-${index}`));
			const requested = Promise.withResolvers<void>();
			const first = open(
				model,
				sessionManager,
				[],
				[
					() => {
						requested.resolve();
						return { delayMs: 60_000, content: ["never streamed"] };
					},
				],
			).session;
			const running = first.prompt("work").catch(() => {});
			await requested.promise;
			await stop(first);
			await running;
			session = undefined;

			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session file");
			const { session: second, mock } = open(
				model,
				await SessionManager.open(file),
				[],
				[{ content: ["done after restore"], stopReason: "stop" }],
			);
			expect({ label, restored: await second.restoreInterruptedTurn() }).toEqual({ label, restored });
			await second.waitForIdle();
			expect({ label, calls: mock.calls.length }).toEqual({ label, calls: restored ? 1 : 0 });
			await second.dispose();
			session = undefined;
		}
	});

	it("goes on again with a restored turn a second shutdown cut off", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const started = Promise.withResolvers<void>();
		const hang: AgentTool<typeof probeSchema> = {
			name: "probe",
			label: "Probe",
			description: "Probe tool",
			parameters: probeSchema,
			async execute(_toolCallId, _params, signal) {
				started.resolve();
				const aborted = Promise.withResolvers<void>();
				signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
				await aborted.promise;
				throw new Error("probe aborted");
			},
		};
		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "shutdown-twice"));
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session file");
		const first = open(
			model,
			sessionManager,
			[hang as AgentTool],
			[{ content: [{ type: "toolCall", name: "probe", arguments: { value: "again" } }] }],
		).session;
		const running = first.prompt("run the probe").catch(() => {});
		await started.promise;
		await first.dispose({ reason: postmortem.Reason.EXIT });
		await running;

		// Shutdown cuts the restored model request off after it reads the original tool result.
		const resumed = Promise.withResolvers<void>();
		const executed: string[] = [];
		const { session: second, mock: secondMock } = open(
			model,
			await SessionManager.open(file),
			[probeTool(executed)],
			[
				() => {
					resumed.resolve();
					return { content: ["next reply"], delayMs: 60_000 };
				},
			],
		);
		await expect(second.restoreInterruptedTurn()).resolves.toBe(true);
		await resumed.promise;
		const interruptedResult = secondMock.calls[0]?.context.messages.at(-1);
		expect(interruptedResult).toMatchObject({ role: "toolResult", isError: true });
		await second.dispose({ reason: postmortem.Reason.EXIT });

		const { session: third, mock } = open(
			model,
			await SessionManager.open(file),
			[probeTool(executed)],
			[{ content: ["done after restore"], stopReason: "stop" }],
		);
		await expect(third.restoreInterruptedTurn()).resolves.toBe(true);
		await third.waitForIdle();
		expect(executed).toEqual([]);
		expect(mock.calls[0]?.context.messages.at(-1)).toEqual(interruptedResult);
		expect(mock.calls.length).toBe(1);
	});

	it("leaves a turn the user interrupted, and one that finished, as they are", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const interrupted: Message[] = [
			{ role: "user", content: "run the probe", timestamp: Date.now() },
			assistant(model, {
				content: [{ type: "toolCall", id: "call_1", name: "probe", arguments: { value: "x" } }],
				stopReason: "toolUse",
			}),
			{
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "probe",
				content: [{ type: "text", text: "Execution interrupted" }],
				isError: true,
				timestamp: Date.now(),
			},
			assistant(model, { stopReason: "aborted", errorMessage: "Interrupted by user" }),
		];
		const finished: Message[] = [
			{ role: "user", content: "say hi", timestamp: Date.now() },
			assistant(model, { content: [{ type: "text", text: "hi" }] }),
		];
		for (const persisted of [interrupted, finished]) {
			const { session, mock } = reopen(model, persisted, [], []);
			await expect(session.restoreInterruptedTurn()).resolves.toBe(false);
			expect(mock.calls.length).toBe(0);
			await session.dispose();
		}
		session = undefined;
	});

	/** The exit record a quit or a `/restart` writes as its session is disposed. */
	function appendDisposeExit(manager: SessionManager): void {
		const pendingToolCalls = collectPendingToolCalls(manager.getBranch());
		manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "dispose",
			kind: "normal",
			recordedAt: new Date().toISOString(),
			...(pendingToolCalls.length > 0 ? { pendingToolCalls } : {}),
		});
	}

	/** Exit recovery as a process starts on the session: it closes a turn the recorded exit left unfinished. */
	function appendExitRecovery(manager: SessionManager): void {
		const branch = manager.getBranch();
		const abort = createInterruptedTurnAbortMessage(branch);
		if (abort) {
			for (const result of createInterruptedToolResults(branch)) manager.appendMessage(result);
			manager.appendMessage(abort);
		}
	}

	/** What a process writes as it starts on an eval session: exit recovery's closing of a cut-off turn, then a snapshot. */
	function appendProcessStart(manager: SessionManager): void {
		appendExitRecovery(manager);
		manager.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "eval runtime state", false);
	}

	it("runs a cut-off batch again exactly when restoreRunsBatchAgain says so, for each shape writers leave after its reply", async () => {
		// `task/restore` reads the first run of a batch a replay left only when restore runs that batch again
		// (`restoreRunsBatchAgain`). If this regresses, that decision and what `restoreInterruptedTurn` does part ways:
		// a subagent is relaunched beside a batch that runs again, or left while nothing runs its work again.
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const shapes: Array<{ label: string; after: (manager: SessionManager) => void; runsAgain: boolean }> = [
			{ label: "nothing after the reply (a crash mid call)", after: () => {}, runsAgain: false },
			{
				label: "a model change (a /retry replay's fallback revert), then a kill",
				after: manager => {
					manager.appendModelChange(`${model.provider}/${model.id}`);
				},
				runsAgain: false,
			},
			{
				label: "exit recovery's closing, then the startup snapshot",
				after: manager => {
					appendDisposeExit(manager);
					appendProcessStart(manager);
				},
				runsAgain: false,
			},
			{
				label: "an eval snapshot (a /tree move to the reply), then a kill",
				after: manager => {
					manager.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "eval runtime state", false);
				},
				runsAgain: false,
			},
			{
				label: "a model change, then a quit and the next start's exit recovery",
				after: manager => {
					manager.appendModelChange(`${model.provider}/${model.id}`);
					appendDisposeExit(manager);
					appendProcessStart(manager);
				},
				runsAgain: false,
			},
			{
				label: "a model change, then a quit, omp -c and a /restart with no input, in a session with no eval call",
				after: manager => {
					manager.appendModelChange(`${model.provider}/${model.id}`);
					appendDisposeExit(manager);
					appendExitRecovery(manager);
					appendDisposeExit(manager);
					appendExitRecovery(manager);
				},
				runsAgain: false,
			},
			{
				label: "a model change, then the startup snapshot",
				after: manager => {
					manager.appendModelChange(`${model.provider}/${model.id}`);
					manager.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "eval runtime state", false);
				},
				runsAgain: false,
			},
			{
				label: "a /tree move's snapshot and summary, then a kill",
				after: manager => {
					manager.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "eval runtime state", false);
					manager.branchWithSummary(manager.getLeafId(), "S: what the branch did.");
				},
				runsAgain: false,
			},
			{
				label: "a /tree move's snapshot, then a /restart",
				after: manager => {
					manager.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "eval runtime state", false);
					appendDisposeExit(manager);
					appendProcessStart(manager);
				},
				runsAgain: false,
			},
			{
				label: "a /tree move's snapshot, then a quit, omp -c and a /restart with no input",
				after: manager => {
					manager.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "eval runtime state", false);
					appendDisposeExit(manager);
					appendProcessStart(manager);
					appendDisposeExit(manager);
					appendProcessStart(manager);
				},
				runsAgain: false,
			},
			{
				label: "a compaction and the eval snapshot it stores as a message, then a kill",
				after: manager => {
					const kept = manager.getLeafId();
					if (!kept) throw new Error("Expected the reply to keep");
					manager.appendCompaction("S: the work so far.", undefined, kept, 10_000);
					manager.appendMessage({
						role: "custom",
						customType: EVAL_STATE_CONTEXT_TYPE,
						content: "eval runtime state",
						display: false,
						attribution: "agent",
						timestamp: Date.now(),
					});
				},
				runsAgain: false,
			},
			{
				label: "a session switch's closing: the interrupted-turn abort with no results",
				after: manager => {
					const abort = createInterruptedTurnAbortMessage(manager.getBranch(), undefined, { assumeExit: true });
					if (!abort) throw new Error("Expected the switch to close the turn");
					manager.appendMessage(abort);
				},
				runsAgain: false,
			},
			{
				label: "a compaction, then a reply that failed on its key",
				after: manager => {
					const kept = manager.getLeafId();
					if (!kept) throw new Error("Expected the reply to keep");
					manager.appendCompaction("S: the work so far.", undefined, kept, 10_000);
					manager.appendMessage(
						assistant(model, {
							stopReason: "error",
							errorMessage: "No API key for provider: anthropic",
							credentialUnavailable: true,
						}),
					);
				},
				runsAgain: false,
			},
		];
		const seen: Array<{ label: string; rule: boolean; ran: boolean }> = [];
		for (const { label, after } of shapes) {
			const manager = SessionManager.inMemory();
			manager.appendMessage({ role: "user", content: "run the probe", timestamp: Date.now() });
			manager.appendMessage(
				assistant(model, {
					content: [{ type: "toolCall", id: "call_1", name: "probe", arguments: { value: "again" } }],
					stopReason: "toolUse",
				}),
			);
			after(manager);
			const rule = restoreRunsBatchAgain(manager.getBranch(), new Set(["call_1"]));
			const executed: string[] = [];
			const { session: restored } = open(
				model,
				manager,
				[probeTool(executed)],
				[{ content: ["done after restore"], stopReason: "stop" }],
			);
			if (await restored.restoreInterruptedTurn()) await restored.waitForIdle();
			await restored.dispose();
			seen.push({ label, rule, ran: executed.includes("again") });
		}
		session = undefined;

		expect(seen).toEqual(shapes.map(({ label, runsAgain }) => ({ label, rule: runsAgain, ran: runsAgain })));
	});
});
