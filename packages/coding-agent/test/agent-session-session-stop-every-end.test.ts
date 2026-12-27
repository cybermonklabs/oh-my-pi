import { afterAll, afterEach, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compaction from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { AgentEndEvent, SessionStopEvent } from "@oh-my-pi/pi-coding-agent/extensibility/shared-events";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import {
	AgentSession,
	type AgentSessionEvent,
	type StopContinuation,
	type StopRoute,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { COST_GATE_NOTICE_SOURCE } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TodoTracker } from "@oh-my-pi/pi-coding-agent/session/todo-tracker";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { flush } from "@oh-my-pi/pi-utils/logger";
import { activateTodoTool, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

type Answer = "observe" | "continue" | "block";
type Family = "openai-responses" | "anthropic-messages";
type Settle = { kind: "end"; text: string; willContinue: boolean; awaitingAsyncWork: boolean };
type Observation = Settle | { kind: "stop" | "second handler"; text: string };
interface Fixture {
	session: AgentSession;
	mock: MockModel;
	events: Observation[];
	sessionEvents: AgentSessionEvent[];
	cwd: string;
	arm(text: string): void;
}
interface Options {
	family?: Family;
	settings?: Readonly<Record<string, unknown>>;
	tools?: AgentTool[];
	kind?: "main" | "sub";
	jobs?: AsyncJobManager;
	onStop?: (event: SessionStopEvent) => void;
	listenTurnEnd?: boolean;
}
interface Case {
	name: string;
	continuation: StopContinuation;
	drive(answer: Answer): Promise<void>;
}

const SEED = "Earlier answer.";
const TARGET = "Answer to the first request.";
const NEXT = "Answer to the next user request.";
const FOLLOW_UP = "Answer to the hidden continuation.";
const HIDDEN = "Context requested only by the stop handler.";
const SUMMARY = "## Goal\nContinue from the earlier answer.";
const WINDOW = 128_000;
const BAND = 96_000;
const GRACE_BAND = 112_000;
const KEYS = ["mock", "gateway-openai", "anthropic"];
const FAMILY_MODELS: Record<
	Family,
	Pick<Model, "id" | "provider"> & { compat?: Model["compat"]; settings?: Options["settings"] }
> = {
	"openai-responses": {
		provider: "gateway-openai",
		id: "gpt-5",
	},
	"anthropic-messages": {
		provider: "anthropic",
		id: "claude-sonnet-4-5",
		compat: getBundledModel<"anthropic-messages">("anthropic", "claude-sonnet-4-5").compat,
		settings: { "compaction.methodOrder": ["handoff"] },
	},
};
const auth = createInMemoryAuthStorage();
for (const provider of KEYS) auth.keys.setRuntime(provider, "test-key");
const modelRegistry = new ModelRegistry(auth);
let fixture: Fixture | undefined;
let tempDir: TempDir | undefined;
const cleanups: Array<() => void | Promise<void>> = [];

function assistantText(message: AgentMessage | undefined): string {
	if (message?.role !== "assistant") return "";
	return message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
}

function end(text: string, willContinue = false, awaitingAsyncWork = false): Settle {
	return { kind: "end", text, willContinue, awaitingAsyncWork };
}

function stop(text: string): Observation {
	return { kind: "stop", text };
}

async function setup(responses: MockHandler[], answer: Answer, options: Options = {}): Promise<Fixture> {
	tempDir = TempDir.createSync("@pi-stop-every-end-");
	const cwd = tempDir.path();
	const family = options.family;
	const config = family ? FAMILY_MODELS[family] : undefined;
	const { provider, id } = config ?? { provider: "mock", id: "mock-model" };
	const mock = createMockModel({ id, provider, contextWindow: WINDOW, responses });
	const model: Model = family
		? {
				id,
				name: id,
				api: family,
				provider,
				input: ["text"],
				contextWindow: WINDOW,
				maxTokens: 16_384,
				baseUrl: "https://example.invalid",
				reasoning: false,
				cost: mock.cost,
				identity: mock.identity,
				compat: config?.compat,
			}
		: mock;
	const settings = Settings.isolated({
		"compaction.enabled": !!family,
		"compaction.asyncEnabled": !!family,
		"compaction.keepRecentTokens": 1,
		"compaction.autoContinue": false,
		"contextPromotion.enabled": false,
		"compaction.handoffSaveToDisk": false,
		"retry.enabled": false,
		"retry.modelFallback": false,
		"todo.enabled": false,
		"todo.reminders": false,
		...config?.settings,
		...options.settings,
	});
	settings.setModelRole("default", `${model.provider}/${model.id}`);
	const tools = options.tools ?? [];
	const agent = new Agent({
		initialState: { model, systemPrompt: ["Test"], tools },
		getApiKey: () => "test-key",
		convertToLlm,
		streamFn: mock.stream,
	});
	const sessionManager = SessionManager.inMemory(cwd);
	const events: Observation[] = [];
	const sessionEvents: AgentSessionEvent[] = [];
	let target: string | undefined = TARGET;
	const runtime = new ExtensionRuntime();
	const eventBus = new EventBus();
	const first = await loadExtensionFromFactory(
		pi => {
			// turn_id counts turns only while a turn_end handler is registered.
			if (options.listenTurnEnd) pi.on("turn_end", () => {});
			pi.on("session_stop", async event => {
				// Record completion, not entry, so the order assertion verifies that the host awaits the handler.
				await scheduler.yield();
				options.onStop?.(event);
				const text = assistantText(event.last_assistant_message);
				events.push(stop(text));
				if (target === undefined || text !== target) return;
				target = undefined;
				if (answer === "continue") return { continue: true, additionalContext: HIDDEN };
				if (answer === "block") return { decision: "block", reason: HIDDEN };
			});
			pi.on("agent_end", (event: AgentEndEvent) => {
				const message = event.messages.findLast(message => message.role === "assistant");
				events.push(end(assistantText(message), event.willContinue === true, event.awaitingAsyncWork === true));
			});
		},
		cwd,
		eventBus,
		runtime,
		"stop-observer",
	);
	const extensions = [first];
	if (answer === "block") {
		extensions.push(
			await loadExtensionFromFactory(
				pi => {
					pi.on("session_stop", event => {
						events.push({ kind: "second handler", text: assistantText(event.last_assistant_message) });
					});
				},
				cwd,
				eventBus,
				runtime,
				"second-stop-observer",
			),
		);
	}
	const session = new AgentSession({
		agent,
		settings,
		modelRegistry,
		sessionManager,
		extensionRunner: new ExtensionRunner(extensions, runtime, cwd, sessionManager, modelRegistry),
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		agentKind: options.kind,
		agentId: options.jobs ? "Main" : undefined,
		asyncJobManager: options.jobs,
	});
	session.subscribe(event => {
		sessionEvents.push(event);
	});
	fixture = {
		session,
		mock,
		events,
		sessionEvents,
		cwd,
		arm: text => {
			target = text;
		},
	};
	return fixture;
}

afterEach(async () => {
	try {
		for (const cleanup of cleanups.reverse()) await cleanup();
		await fixture?.session.dispose();
	} finally {
		cleanups.length = 0;
		fixture = undefined;
		vi.restoreAllMocks();
		await tempDir?.remove();
		tempDir = undefined;
	}
});
afterAll(() => {
	flush();
	auth.close();
});

function reply(text: string, tokens = 40): MockResponse {
	return { content: [text], stopReason: "stop", usage: { input: tokens - 10, output: 10, totalTokens: tokens } };
}

function gate<T>(cleanupValue: T): PromiseWithResolvers<T> {
	const deferred = Promise.withResolvers<T>();
	cleanups.push(() => deferred.resolve(cleanupValue));
	return deferred;
}

function reached<T>(promise: Promise<T>, label: string): Promise<T> {
	return withTimeout(promise, 2_000, new Error(`Did not reach ${label}`));
}

async function idle(f: Fixture): Promise<void> {
	await f.session.waitForIdle();
	// The host notifies extension agent_end handlers without awaiting them.
	await scheduler.yield();
}

async function prompt(f: Fixture, text = "Answer this request."): Promise<void> {
	await f.session.prompt(text);
	await idle(f);
}

function passCount(f: Fixture): number {
	return f.events.filter(event => event.kind === "stop").length;
}

function requestContains(f: Fixture, index: number, text: string): boolean {
	const call = f.mock.calls[index];
	if (!call) throw new Error(`Missing model request ${index + 1}`);
	return JSON.stringify(call.context.messages).includes(text);
}

function runEndTypes(f: Fixture): Array<"agent_pause" | "agent_end"> {
	return f.sessionEvents
		.filter(event => event.type === "agent_pause" || event.type === "agent_end")
		.map(event => event.type);
}

function expectedPass(text: string, answer: Answer): Observation[] {
	return answer === "block" ? [stop(text), { kind: "second handler", text }] : [stop(text)];
}

function verify(
	f: Fixture,
	answer: Answer,
	continuation: Case["continuation"],
	calls: number,
	text = TARGET,
	prior: Observation[] = [],
): void {
	const continued = answer === "continue" && continuation === "allowed";
	expect(passCount(f)).toBe(continued ? 2 : 1);
	expect(f.events).toEqual([
		...prior,
		...expectedPass(text, answer),
		end(text, continued),
		...(continued ? [stop(FOLLOW_UP), end(FOLLOW_UP)] : []),
	]);
	expect(f.mock.calls).toHaveLength(calls + Number(continued));
	if (continued) expect(requestContains(f, calls, HIDDEN)).toBe(true);
}

async function verifyRefused(
	f: Fixture,
	answer: Answer,
	calls: number,
	text = TARGET,
	prior: Observation[] = [],
): Promise<void> {
	const ended = [...f.events];
	const callsAtEnd = f.mock.calls.length;
	// Check that refused feedback does not leak into the next user request.
	if (answer !== "observe") {
		// Checking the next provider request does not require recovery of the prior failed reply.
		await f.session.prompt("Answer a new user request.", { skipCompactionCheck: true });
		await idle(f);
		expect(requestContains(f, callsAtEnd, "Answer a new user request.")).toBe(true);
		expect(requestContains(f, callsAtEnd, HIDDEN)).toBe(false);
	}
	const passes = ended.filter(event => event.kind === "stop");
	expect(passes).toHaveLength(1);
	expect(ended).toEqual([...prior, ...expectedPass(text, answer), end(text)]);
	expect(callsAtEnd).toBe(calls);
}

function holdHandoff() {
	const started = Promise.withResolvers<AbortSignal>();
	const finish = gate(SUMMARY);
	const spy = vi
		.spyOn(compaction, "generateHandoffFromContext")
		.mockImplementationOnce((_context, _model, options) => {
			started.resolve(options.streamOptions.signal!);
			return finish.promise;
		})
		.mockResolvedValue(SUMMARY);
	return { started, finish, spy };
}

async function startSpeculation(
	f: Fixture,
	started: Promise<AbortSignal>,
	seedPrompt = "Establish earlier context.",
): Promise<void> {
	await prompt(f, seedPrompt);
	const signal = await reached(started, "the speculative handoff");
	expect(signal.aborted).toBe(false);
	expect(f.session.compactionSpeculation).toBe("running");
	expect(f.session.isCompacting).toBe(false);
	expect(f.events.filter(event => event.kind !== "second handler")).toEqual([stop(SEED), end(SEED)]);
	f.events.length = 0;
}

async function runningSpeculation(family: Family, answer: Answer, tokens = BAND): Promise<void> {
	const f = await setup([reply(SEED, BAND), reply(TARGET, tokens), reply(FOLLOW_UP)], answer, { family });
	const held = holdHandoff();
	await startSpeculation(f, held.started.promise);
	await prompt(f);
	expect(held.spy).toHaveBeenCalledTimes(1);
	expect(f.session.compactionSpeculation).toBe("running");
	expect((await held.started.promise).aborted).toBe(false);
	verify(f, answer, "allowed", 2);
}

async function withManualHandoff(answer: Answer): Promise<void> {
	const entered = Promise.withResolvers<void>();
	const release = gate<void>(undefined);
	const f = await setup(
		[
			reply(SEED),
			async () => {
				entered.resolve();
				await release.promise;
				return reply(TARGET);
			},
			reply(NEXT),
		],
		answer,
		{ family: "anthropic-messages" },
	);
	await prompt(f, "Establish earlier context.");
	f.events.length = 0;
	const held = holdHandoff();
	const turn = f.session.prompt("Answer this request.");
	await reached(entered.promise, "the target request");
	const handoff = f.session.compact(undefined, { mode: "handoff" });
	try {
		await reached(held.started.promise, "the manual handoff");
		release.resolve();
		await turn;
		await idle(f);
		expect(f.session.isBackgroundCompacting).toBe(true);
	} finally {
		held.finish.resolve(SUMMARY);
		await Promise.all([handoff, turn]);
	}
	await verifyRefused(f, answer, 2);
}

async function withBlockingCompaction(answer: Answer): Promise<void> {
	const entered = Promise.withResolvers<void>();
	const release = gate<void>(undefined);
	const f = await setup(
		[
			reply(SEED),
			async () => {
				entered.resolve();
				await release.promise;
				return reply(TARGET);
			},
			reply(NEXT),
		],
		answer,
		{
			family: "anthropic-messages",
			settings: { "compaction.methodOrder": ["soft"], "compaction.asyncEnabled": false },
		},
	);
	let maintenance: SessionMaintenance | undefined;
	const check = SessionMaintenance.prototype.checkCompaction;
	vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementationOnce(function (
		this: SessionMaintenance,
		...args
	) {
		maintenance = this;
		return check.apply(this, args);
	});
	await prompt(f, "Earlier context to summarize. ".repeat(100));
	if (!maintenance) throw new Error("Expected the session's maintenance instance");
	f.events.length = 0;
	const compact = holdSoftCompaction();
	const debug = vi.spyOn(logger, "debug");
	const turn = f.session.prompt("Answer this request.");
	let work: Promise<unknown> | undefined;
	try {
		await reached(entered.promise, "the target request");
		work = maintenance.runAutoCompaction("threshold", false, { autoContinue: false });
		await reached(compact.started.promise, "blocking compaction before the target stop");
		expect(f.session.isCompacting).toBe(true);
		expect(f.session.isBackgroundCompacting).toBe(false);
		release.resolve();
		await turn;
		await idle(f);
		expect(debug.mock.calls).toContainEqual([
			"agent_end maintenance routing",
			expect.objectContaining({ route: "skip-post-turn-maintenance" }),
		]);
	} finally {
		release.resolve();
		compact.finish.resolve();
		await Promise.all([turn, work]);
	}
	await verifyRefused(f, answer, 2);
}

async function withLengthStop(answer: Answer, supersede: boolean): Promise<void> {
	const f = await setup([reply(SEED, BAND), { ...reply(TARGET, BAND), stopReason: "length" }, reply(NEXT)], answer, {
		family: "openai-responses",
	});
	const held = holdHandoff();
	await startSpeculation(f, held.started.promise);
	const coreEnd = Promise.withResolvers<void>();
	const unsubscribe = f.session.agent.subscribe(event => {
		if (event.type === "agent_end") coreEnd.resolve();
	});
	// A core-driven length turn leaves client admission free for the superseding prompt.
	const turn = supersede ? f.session.agent.prompt("Answer this request.") : f.session.prompt("Answer this request.");
	let next: Promise<boolean> | undefined;
	try {
		await reached(coreEnd.promise, "the core length stop");
		await scheduler.yield();
		expect(passCount(f)).toBe(0);
		expect(f.events).toEqual([]);
		if (supersede) {
			const admitted = Promise.withResolvers<void>();
			next = f.session.prompt("Supersede the waiting turn.", { onPromptAdmitted: admitted.resolve });
			await reached(
				Promise.race([
					admitted.promise,
					next.then(() => {
						throw new Error("The new prompt did not supersede the waiting turn");
					}),
				]),
				"the superseding prompt",
			);
		}
	} finally {
		unsubscribe();
		held.finish.resolve(SUMMARY);
		await Promise.all([turn, next]);
	}
	await idle(f);
	if (!supersede) {
		verify(f, answer, "allowed", 2);
		return;
	}
	expect(f.mock.calls).toHaveLength(3);
	expect(requestContains(f, 2, "Supersede the waiting turn.")).toBe(true);
	expect(requestContains(f, 2, HIDDEN)).toBe(false);
	expect(f.events.filter(event => event.kind === "stop" && event.text === TARGET)).toHaveLength(1);
	const pass = expectedPass(TARGET, answer);
	const targetEnd = f.events.findIndex(event => event.kind === "end" && event.text === TARGET);
	expect(f.events.slice(targetEnd - pass.length, targetEnd + 1)).toEqual([...pass, end(TARGET)]);
}

it("finishes a superseded length stop before the newer reply's stop and end", async () => {
	const f = await setup(
		[reply(SEED, BAND), { ...reply(TARGET, BAND), stopReason: "length" }, reply(NEXT)],
		"observe",
		{
			family: "openai-responses",
		},
	);
	const held = holdHandoff();
	await startSpeculation(f, held.started.promise);
	const lengthEnd = Promise.withResolvers<void>();
	const newerEnd = Promise.withResolvers<void>();
	const unsubscribe = f.session.agent.subscribe(event => {
		if (event.type !== "agent_end") return;
		const text = assistantText(event.messages.findLast(message => message.role === "assistant"));
		if (text === TARGET) lengthEnd.resolve();
		if (text === NEXT) newerEnd.resolve();
	});
	const turn = f.session.agent.prompt("Answer this request.");
	let next: Promise<boolean> | undefined;
	try {
		await reached(lengthEnd.promise, "the core length stop");
		await scheduler.yield();
		next = f.session.prompt("Supersede the waiting turn.", { skipCompactionCheck: true });
		await reached(newerEnd.promise, "the newer core reply's end");
		// Let the newer end reach the stop queue while the handoff is still held.
		await scheduler.yield();
	} finally {
		unsubscribe();
		held.finish.resolve(SUMMARY);
		await Promise.all([turn, next]);
	}
	await idle(f);
	expect(f.events).toEqual([stop(TARGET), end(TARGET), stop(NEXT), end(NEXT)]);
});

it("reports the superseded length stop's own turn id", async () => {
	const nextEntered = Promise.withResolvers<void>();
	const nextRelease = gate<void>(undefined);
	const targetTurnId = Promise.withResolvers<number>();
	const echo: AgentTool = {
		name: "echo",
		label: "Echo",
		description: "Return a short reply.",
		parameters: type({}),
		async execute() {
			return { content: [{ type: "text", text: "Echoed." }], details: {} };
		},
	};
	const f = await setup(
		[
			reply(SEED, BAND),
			{ content: [{ type: "toolCall", id: "echo-call", name: "echo", arguments: {} }], stopReason: "toolUse" },
			{ ...reply(TARGET, BAND), stopReason: "length" },
			async () => {
				nextEntered.resolve();
				await nextRelease.promise;
				return reply(NEXT);
			},
		],
		"observe",
		{
			family: "openai-responses",
			tools: [echo],
			listenTurnEnd: true,
			onStop: event => {
				if (assistantText(event.last_assistant_message) === TARGET) targetTurnId.resolve(event.turn_id);
			},
		},
	);
	const held = holdHandoff();
	await startSpeculation(f, held.started.promise);
	const turn = f.session.agent.prompt("Answer this request.");
	let next: Promise<boolean> | undefined;
	let turnId: number;
	try {
		await reached(turn, "the core length stop");
		next = f.session.prompt("Supersede the waiting turn.", { skipCompactionCheck: true });
		await reached(nextEntered.promise, "the newer loop's first model request");
		held.finish.resolve(SUMMARY);
		turnId = await reached(targetTurnId.promise, "the older loop's stop handler");
	} finally {
		held.finish.resolve(SUMMARY);
		nextRelease.resolve();
		await Promise.all([turn, next]);
	}
	await idle(f);
	expect(turnId).toBe(1);
});

const yieldTool: AgentTool = {
	name: "yield",
	label: "Submit Result",
	description: "Finish this run.",
	parameters: type({}),
	async execute() {
		return { content: [{ type: "text", text: "Result submitted." }], details: {} };
	},
};
const toolCall = { type: "toolCall", id: "pending-call", name: "yield", arguments: {} } as const;

function activateGoal(f: Fixture): void {
	const now = Date.now();
	f.session.setGoalModeState({
		enabled: true,
		mode: "active",
		goal: {
			id: "active-goal",
			objective: "Finish the work.",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: now,
			updatedAt: now,
		},
	});
}

async function withCompactionResult(answer: Answer, mode: "active goal" | "bottom" | "failure"): Promise<void> {
	const f = await setup([reply(TARGET), reply(NEXT)], answer);
	if (mode === "active goal") activateGoal(f);
	const check = vi.spyOn(SessionMaintenance.prototype, "checkCompaction");
	if (mode === "failure") check.mockRejectedValueOnce(new Error("Compaction check failed"));
	else check.mockResolvedValueOnce({ continuationScheduled: false, automaticContinuationBlocked: true });
	await prompt(f);
	expect(check).toHaveBeenCalledTimes(1);
	await verifyRefused(f, answer, 1);
}

async function withProviderAbort(answer: Answer, withToolCall: boolean): Promise<void> {
	const f = await setup(
		[
			{
				...reply(TARGET),
				stopReason: "aborted",
				errorMessage: "Provider cancelled the request.",
				content: withToolCall ? [TARGET, toolCall] : [TARGET],
			},
			reply(NEXT),
		],
		answer,
	);
	await prompt(f);
	expect(f.session.getLastAssistantMessage()).toMatchObject({ stopReason: "aborted" });
	const last = f.session.getLastAssistantMessage();
	expect(last?.role === "assistant" && last.content.some(part => part.type === "toolCall")).toBe(withToolCall);
	await verifyRefused(f, answer, 1);
}

const routes: Record<StopRoute, Case> = {
	normal: {
		name: "normal stop notifies once before agent_end",
		continuation: "allowed",
		async drive(answer) {
			const f = await setup([reply(TARGET)], answer);
			await prompt(f);
			verify(f, answer, "allowed", 1);
		},
	},
	"no-assistant-message": {
		name: "interrupt before the first stream runs no stop handler",
		continuation: "refused",
		async drive(answer) {
			const entered = Promise.withResolvers<void>();
			const release = gate<void>(undefined);
			const f = await setup([reply(TARGET)], answer);
			let endedMessages: AgentMessage[] | undefined;
			const unsubscribe = f.session.agent.subscribe(event => {
				if (event.type === "agent_end") endedMessages = event.messages;
			});
			cleanups.push(unsubscribe);
			const removeGate = f.session.agent.addBeforeModelCall(async () => {
				entered.resolve();
				await release.promise;
			});
			cleanups.push(removeGate);
			// Only the dequeued input owes a model call. The interrupt can return it before streaming starts.
			await f.session.withQueueDrainPaused(async () => {
				await f.session.steer("Interrupt before the stream.");
				const turn = f.session.agent.continue();
				await reached(entered.promise, "pre-stream context preparation");
				const aborted = f.session.abort({ reason: USER_INTERRUPT_LABEL });
				release.resolve();
				await Promise.all([aborted, turn]);
				f.session.clearQueue();
			});
			await idle(f);
			expect(f.mock.calls).toHaveLength(0);
			expect(endedMessages).toEqual([]);
			expect(f.events).toEqual([end("")]);
			expect(passCount(f)).toBe(0);
		},
	},
	"skip-post-turn-maintenance": {
		name: "blocking compaction skips post-turn maintenance but not stop notification",
		continuation: "refused",
		drive: withBlockingCompaction,
	},
	"skip-superseded-speculative-maintenance": {
		name: "superseded length stop refuses continuation but notifies",
		continuation: "refused",
		drive: answer => withLengthStop(answer, true),
	},
	"successful-yield": {
		name: "main-session yield refuses continuation but notifies",
		continuation: "refused",
		async drive(answer) {
			const f = await setup([{ content: [TARGET, toolCall], stopReason: "toolUse" }, reply(NEXT)], answer, {
				tools: [yieldTool],
			});
			await prompt(f);
			expect(f.session.agent.state.messages).toContainEqual(
				expect.objectContaining({ role: "toolResult", toolName: "yield", isError: false }),
			);
			await verifyRefused(f, answer, 1);
		},
	},
	"active-goal-compaction-blocked": {
		name: "active goal blocked by compaction refuses continuation but notifies",
		continuation: "refused",
		drive: answer => withCompactionResult(answer, "active goal"),
	},
	aborted: {
		name: "provider abort without tool call refuses continuation but notifies",
		continuation: "refused",
		drive: answer => withProviderAbort(answer, false),
	},
	"trailing-tool-call": {
		name: "trailing tool call on error refuses continuation but notifies",
		continuation: "refused",
		async drive(answer) {
			const f = await setup(
				[
					{ ...reply(TARGET), stopReason: "error", errorMessage: "Request rejected", content: [TARGET, toolCall] },
					reply(NEXT),
				],
				answer,
			);
			await prompt(f);
			expect(structuredClone(f.session.getLastAssistantMessage())).toMatchObject({
				stopReason: "error",
				content: expect.arrayContaining([expect.objectContaining({ type: "toolCall" })]),
			});
			await verifyRefused(f, answer, 1);
		},
	},
	"compaction-blocked": {
		name: "bottom compaction block refuses continuation but notifies",
		continuation: "refused",
		drive: answer => withCompactionResult(answer, "bottom"),
	},
	"maintenance-failed": {
		name: "maintenance failure refuses continuation and notifies once",
		continuation: "refused",
		drive: answer => withCompactionResult(answer, "failure"),
	},
};

function holdOwnedJob(jobs: AsyncJobManager) {
	const text = "Background result";
	const result = gate(text);
	const id = jobs.register("bash", "Held background job", () => result.promise, { ownerId: "Main" });
	const job = jobs.getJob(id);
	if (!job) throw new Error("Expected the background job to be registered");
	return { id, job, finish: () => result.resolve(text), text };
}

const asyncWait: Case = {
	name: "suppressed job delivery notifies only after the wait ends",
	continuation: "allowed",
	async drive(answer) {
		const jobs = new AsyncJobManager({});
		cleanups.push(() => jobs.dispose().then(() => undefined));
		const f = await setup([reply(TARGET), reply(FOLLOW_UP)], answer, { jobs });
		const held = holdOwnedJob(jobs);
		await prompt(f);
		expect(passCount(f)).toBe(0);
		const waiting = end(TARGET, true, true);
		expect(f.events).toEqual([waiting]);
		jobs.acknowledgeDeliveries([held.id]);
		held.finish();
		await held.job.promise;
		await idle(f);
		expect(jobs.isDeliverySuppressed(held.id)).toBe(true);
		verify(f, answer, "allowed", 1, TARGET, [waiting]);
	},
};

const deliveredAsyncWait: Case = {
	name: "owned delivery drains without waking the waiting turn",
	continuation: "allowed",
	async drive(answer) {
		const jobs = new AsyncJobManager({});
		cleanups.push(() => jobs.dispose().then(() => undefined));
		const f = await setup([reply(TARGET), reply(FOLLOW_UP)], answer, { jobs });
		const received = Promise.withResolvers<string>();
		cleanups.push(jobs.registerDeliverySink("Main", (_jobId, text) => received.resolve(text)));
		const held = holdOwnedJob(jobs);
		await prompt(f);
		const waiting = end(TARGET, true, true);
		expect(passCount(f)).toBe(0);
		expect(f.events).toEqual([waiting]);

		held.finish();
		await held.job.promise;
		expect(await reached(received.promise, "the owned delivery")).toBe(held.text);
		expect(await jobs.drainDeliveries({ filter: { ownerId: "Main" } })).toBe(true);
		await idle(f);
		verify(f, answer, "allowed", 1, TARGET, [waiting]);
	},
};

for (const suppressDelivery of [false, true]) {
	it(`provider abort waits for an owned job (${suppressDelivery ? "suppressed delivery" : "resumes"})`, async () => {
		const jobs = new AsyncJobManager({});
		cleanups.push(() => jobs.dispose().then(() => undefined));
		const f = await setup(
			[
				{ ...reply(TARGET), stopReason: "aborted", errorMessage: "Provider cancelled the request." },
				reply(FOLLOW_UP),
			],
			"continue",
			{ jobs },
		);
		const held = holdOwnedJob(jobs);
		await prompt(f);
		expect(f.session.getLastAssistantMessage()).toMatchObject({ stopReason: "aborted" });
		const waiting = end(TARGET, true, true);
		expect(passCount(f)).toBe(0);
		expect(f.events).toEqual([waiting]);

		if (suppressDelivery) jobs.acknowledgeDeliveries([held.id]);
		held.finish();
		await held.job.promise;
		expect(await jobs.drainDeliveries({ filter: { ownerId: "Main" } })).toBe(true);
		await f.session.waitForRunEnd();
		await idle(f);

		if (suppressDelivery) {
			verify(f, "continue", "refused", 1, TARGET, [waiting]);
		} else {
			expect(f.mock.calls).toHaveLength(2);
			expect(requestContains(f, 1, held.text)).toBe(true);
			expect(f.events.filter(event => event.kind === "stop")).toEqual([stop(FOLLOW_UP)]);
			expect(f.events.slice(-2)).toEqual([stop(FOLLOW_UP), end(FOLLOW_UP)]);
		}
	});
}

it("diagnoses an ended async wait separately while a background handoff refuses feedback", async () => {
	const jobs = new AsyncJobManager({});
	cleanups.push(() => jobs.dispose().then(() => undefined));
	const f = await setup([reply(SEED), reply(TARGET)], "continue", {
		family: "anthropic-messages",
		jobs,
	});
	await prompt(f, "Earlier context to summarize. ".repeat(100));
	f.events.length = 0;
	f.sessionEvents.length = 0;
	const job = holdOwnedJob(jobs);
	await prompt(f);
	expect(f.events).toEqual([end(TARGET, true, true)]);
	const held = holdHandoff();
	const handoff = f.session.compact(undefined, { mode: "handoff" });
	const debug = vi.spyOn(logger, "debug");
	try {
		await reached(held.started.promise, "the background handoff during the async wait");
		expect(f.session.isBackgroundCompacting).toBe(true);
		jobs.acknowledgeDeliveries([job.id]);
		job.finish();
		await job.job.promise;
		await reached(f.session.waitForRunEnd(), "the waiting run's terminal end");
		await idle(f);
		expect(debug.mock.calls).toContainEqual(["session_stop continuation refused", { route: "async-wait-ended" }]);
		expect(f.events).toEqual([end(TARGET, true, true), stop(TARGET), end(TARGET)]);
		expect(runEndTypes(f)).toEqual(["agent_pause", "agent_end"]);
		expect(f.mock.calls).toHaveLength(2);
	} finally {
		held.finish.resolve(SUMMARY);
		await handoff;
	}
});

function holdSoftCompaction() {
	const started = Promise.withResolvers<void>();
	const finish = gate<void>(undefined);
	vi.spyOn(compaction, "compact").mockImplementationOnce(async preparation => {
		started.resolve();
		await finish.promise;
		return {
			summary: SUMMARY,
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		};
	});
	return { started, finish };
}

async function withTodoContinuation(
	answer: Answer,
	mode: "compaction" | "manual handoff" | "speculation",
): Promise<void> {
	const speculative = mode === "speculation";
	const target = "The review is finished.";
	const todoReply = "I checked the remaining item.";
	const f = await setup(
		[reply(SEED), reply(target, speculative ? BAND : 40), reply(speculative ? todoReply : NEXT), reply(FOLLOW_UP)],
		answer,
		{
			family: "anthropic-messages",
			settings: {
				"todo.enabled": true,
				"todo.reminders": true,
				"todo.remindersMax": 1,
				...(mode === "compaction" ? { "compaction.methodOrder": ["soft"] } : {}),
			},
		},
	);
	await prompt(f, "Earlier context to summarize. ".repeat(100));
	f.events.length = 0;
	activateTodoTool(f.session, f.cwd);
	f.session.setTodoPhases([{ name: "Review", tasks: [{ content: "Finish the review", status: "pending" }] }]);
	const handoff = mode === "compaction" ? undefined : holdHandoff();
	const compact = mode === "compaction" ? holdSoftCompaction() : undefined;
	const debug = vi.spyOn(logger, "debug");
	let maintenance: SessionMaintenance | undefined;
	if (compact) {
		const check = SessionMaintenance.prototype.checkCompaction;
		vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementationOnce(function (
			this: SessionMaintenance,
			...args
		) {
			maintenance = this;
			return check.apply(this, args);
		});
	}
	let work: Promise<unknown> | undefined;
	const checkTodo = TodoTracker.prototype.checkCompletion;
	vi.spyOn(TodoTracker.prototype, "checkCompletion").mockImplementationOnce(async function (
		this: TodoTracker,
		message,
	) {
		if (compact && maintenance) {
			work = maintenance.runAutoCompaction("threshold", false, { autoContinue: false });
			await reached(compact.started.promise, "compaction during the todo check");
		} else if (mode === "manual handoff") {
			work = f.session.compact(undefined, { mode: "handoff" });
			await reached(handoff!.started.promise, "manual handoff during the todo check");
		} else {
			await reached(handoff!.started.promise, "speculation before the todo continuation");
		}
		return checkTodo.call(this, message);
	});
	if (mode === "manual handoff") f.arm(NEXT);
	else f.arm(speculative ? todoReply : target);
	try {
		await prompt(f);
		expect(f.sessionEvents.filter(event => event.type === "todo_reminder")).toHaveLength(1);
		if (speculative) {
			expect(handoff!.spy).toHaveBeenCalledTimes(1);
			expect(f.session.compactionSpeculation).toBe("running");
			// The todo reminder owns the first continuation, before any stop hook can run.
			verify(f, answer, "allowed", 3, todoReply, [end(target, true)]);
			return;
		}
		if (mode === "manual handoff") expect(f.session.isBackgroundCompacting).toBe(true);
		else expect(f.session.isCompacting).toBe(true);
	} finally {
		compact?.finish.resolve();
		handoff?.finish.resolve(SUMMARY);
		await work;
	}
	await idle(f);
	if (mode === "manual handoff") {
		// Background handoff lets the todo turn run, but its stop feedback must not start another turn.
		await verifyRefused(f, answer, 3, NEXT, [end(target, true)]);
	} else {
		// Blocking compaction dropped the todo turn; the next scripted reply belongs to the next user prompt.
		await verifyRefused(f, answer, 2, target, [end(target, true)]);
		expect(debug.mock.calls).toContainEqual(["session_stop continuation refused", { route: "continuation-dropped" }]);
	}
}

const dropped: Case[] = [
	{
		name: "todo continuation dropped during compaction notifies",
		continuation: "refused",
		drive: answer => withTodoContinuation(answer, "compaction"),
	},
	{
		name: "todo turn during background handoff notifies but refuses stop feedback",
		continuation: "refused",
		drive: answer => withTodoContinuation(answer, "manual handoff"),
	},
	{
		name: "speculative handoff lets the todo continuation run and notify",
		continuation: "allowed",
		drive: answer => withTodoContinuation(answer, "speculation"),
	},
];

function register(row: Case, control = false): void {
	const answers: Answer[] = control
		? ["observe"]
		: row.continuation === "allowed"
			? ["observe", "continue"]
			: ["observe", "continue", "block"];
	for (const answer of answers) it(`${row.name} (${answer})`, () => row.drive(answer));
}

for (const [route, row] of Object.entries(routes))
	register(row, route === "normal" || route === "no-assistant-message");

register({
	name: "background handoff refuses stop feedback but notifies",
	continuation: "refused",
	drive: withManualHandoff,
});

it("keeps a normal stop's block decision short-circuiting before its hidden continuation", async () => {
	const f = await setup([reply(TARGET), reply(FOLLOW_UP)], "block");
	await prompt(f);
	expect(f.events).toEqual([
		stop(TARGET),
		end(TARGET, true),
		stop(FOLLOW_UP),
		{ kind: "second handler", text: FOLLOW_UP },
		end(FOLLOW_UP),
	]);
	expect(f.mock.calls).toHaveLength(2);
	expect(requestContains(f, 1, HIDDEN)).toBe(true);
	expect(runEndTypes(f)).toEqual(["agent_pause", "agent_end"]);
});

register({
	name: "stop before the first model request refuses continuation but notifies",
	continuation: "refused",
	async drive(answer) {
		const f = await setup([reply(NEXT)], answer);
		let stopped = false;
		cleanups.push(
			f.session.agent.addBeforeModelCall(() => {
				if (stopped) return;
				stopped = true;
				return { stop: true, reason: "Stop before the first request." };
			}),
		);
		// The handler answers the end that has no reply.
		f.arm("");
		await prompt(f);
		await verifyRefused(f, answer, 0, "");
	},
});
for (const family of ["openai-responses", "anthropic-messages"] as const) {
	register({
		name: `${family} notifies while speculative handoff is pending`,
		continuation: "allowed",
		drive: answer => runningSpeculation(family, answer),
	});
}
register(
	{
		name: "trailing tool call with a scheduled compaction continuation settles as continuing",
		continuation: "allowed",
		async drive(answer) {
			const f = await setup(
				[
					reply(SEED),
					{
						...reply(TARGET),
						stopReason: "error",
						errorMessage: "context_length_exceeded: Your input exceeds the context window of this model.",
						content: [TARGET, toolCall],
					},
					reply(FOLLOW_UP),
				],
				answer,
				{
					family: "anthropic-messages",
					settings: { "compaction.methodOrder": ["soft"], "compaction.asyncEnabled": false },
				},
			);
			await prompt(f, "Earlier context to summarize. ".repeat(400));
			f.events.length = 0;
			f.sessionEvents.length = 0;
			const compact = holdSoftCompaction();
			const turn = prompt(f);
			try {
				await reached(compact.started.promise, "the overflow compaction request");
			} finally {
				compact.finish.resolve();
				await turn;
			}

			expect(f.sessionEvents.find(event => event.type === "auto_compaction_start")).toMatchObject({
				reason: "overflow",
			});
			const failedReply = f.sessionEvents.find(
				event =>
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					event.message.stopReason === "error",
			);
			expect(failedReply).toMatchObject({ message: { content: expect.arrayContaining([toolCall]) } });
			expect(f.events).toEqual([
				expect.objectContaining({ kind: "end", willContinue: true, awaitingAsyncWork: false }),
				stop(FOLLOW_UP),
				end(FOLLOW_UP),
			]);
			expect(f.mock.calls).toHaveLength(3);
			expect(f.sessionEvents.filter(event => event.type === "agent_pause")).toEqual([
				expect.objectContaining({ yielded: false, awaiting: false }),
			]);
			expect(f.sessionEvents.filter(event => event.type === "agent_end")).toHaveLength(1);
			expect(runEndTypes(f)).toEqual(["agent_pause", "agent_end"]);
		},
	},
	true,
);

it("passes the compacted history to stop handlers when compaction blocks continuation", async () => {
	const messagesAtStop: AgentMessage[][] = [];
	const f = await setup([reply(SEED), reply(TARGET, GRACE_BAND)], "continue", {
		family: "anthropic-messages",
		settings: { "compaction.methodOrder": ["soft"], "compaction.asyncEnabled": false },
		onStop: event => messagesAtStop.push(event.messages),
	});
	const removed = "Earlier context to summarize.";
	await prompt(f, `${removed} `.repeat(400));
	f.events.length = 0;
	messagesAtStop.length = 0;

	const compact = holdSoftCompaction();
	const turn = prompt(f);
	try {
		await reached(compact.started.promise, "the threshold compaction request");
		vi.spyOn(f.session, "getContextUsage").mockReturnValue({ tokens: 120_000, contextWindow: WINDOW, percent: 94 });
	} finally {
		compact.finish.resolve();
		await turn;
	}

	expect(f.session.messages).toContainEqual(expect.objectContaining({ role: "compactionSummary", summary: SUMMARY }));
	expect(f.events).toEqual([stop(TARGET), end(TARGET)]);
	expect(f.mock.calls).toHaveLength(2);
	expect(messagesAtStop).toHaveLength(1);
	expect(messagesAtStop[0]).toContainEqual(expect.objectContaining({ role: "compactionSummary", summary: SUMMARY }));
	expect(JSON.stringify(messagesAtStop[0])).not.toContain(removed);
});

type SettleCompactionStop = "a normal stop" | "a successful yield" | "an async wait";
const settleCompactionStops: SettleCompactionStop[] = ["a normal stop", "a successful yield", "an async wait"];
it.each(settleCompactionStops)("passes the compacted history after %s", async route => {
	const jobs = route === "an async wait" ? new AsyncJobManager({}) : undefined;
	if (jobs) cleanups.push(() => jobs.dispose().then(() => undefined));
	const target =
		route === "a successful yield"
			? { ...reply(TARGET, GRACE_BAND), content: [TARGET, toolCall], stopReason: "toolUse" as const }
			: reply(TARGET, GRACE_BAND);
	const messagesAtStop: AgentMessage[][] = [];
	const f = await setup([reply(SEED), target], "observe", {
		family: "anthropic-messages",
		settings: { "compaction.methodOrder": ["soft"], "compaction.asyncEnabled": false },
		tools: route === "a successful yield" ? [yieldTool] : undefined,
		jobs,
		onStop: event => messagesAtStop.push(event.messages),
	});
	const removed = "Earlier context to summarize.";
	await prompt(f, `${removed} `.repeat(400));
	f.events.length = 0;
	messagesAtStop.length = 0;
	if (route === "a successful yield") activateGoal(f);
	const held = jobs && holdOwnedJob(jobs);

	const compact = holdSoftCompaction();
	const turn = prompt(f);
	try {
		await reached(compact.started.promise, "the settle-time compaction request");
	} finally {
		compact.finish.resolve();
		await turn;
	}
	if (held && jobs) {
		expect(f.events).toEqual([end(TARGET, true, true)]);
		jobs.acknowledgeDeliveries([held.id]);
		held.finish();
		await held.job.promise;
		await idle(f);
	}

	const summary = expect.objectContaining({ role: "compactionSummary", summary: SUMMARY });
	expect(f.session.messages).toContainEqual(summary);
	expect(messagesAtStop).toHaveLength(1);
	expect(messagesAtStop[0]).toContainEqual(summary);
	expect(JSON.stringify(messagesAtStop[0])).not.toContain(removed);
});

it("passes the compacted history after a successful yield whose compaction resumes the goal", async () => {
	const messagesAtStop: AgentMessage[][] = [];
	const f = await setup(
		[
			reply(SEED),
			{ ...reply(TARGET, GRACE_BAND), content: [TARGET, toolCall], stopReason: "toolUse" },
			reply(FOLLOW_UP),
		],
		"observe",
		{
			family: "anthropic-messages",
			settings: {
				"compaction.methodOrder": ["soft"],
				"compaction.asyncEnabled": false,
				"compaction.autoContinue": true,
			},
			tools: [yieldTool],
			onStop: event => {
				// Copy at the hook: the continuation's run appends to the live history afterwards.
				if (assistantText(event.last_assistant_message) === TARGET) messagesAtStop.push([...event.messages]);
			},
		},
	);
	const removed = "Earlier context to summarize.";
	await prompt(f, `${removed} `.repeat(400));
	// An active goal lets the compaction resume a finished answer.
	activateGoal(f);

	const compact = holdSoftCompaction();
	const turn = prompt(f);
	try {
		await reached(compact.started.promise, "the settle-time compaction request");
	} finally {
		compact.finish.resolve();
		await turn;
	}
	await idle(f);

	// The compaction's own continuation ran after the yield stop.
	expect(f.mock.calls).toHaveLength(3);
	expect(messagesAtStop).toHaveLength(1);
	expect(messagesAtStop[0]).toContainEqual(expect.objectContaining({ role: "compactionSummary", summary: SUMMARY }));
	expect(JSON.stringify(messagesAtStop[0])).not.toContain(removed);
});

/**
 * Holds the older stop's compaction check while something newer takes the session: a prompt's whole run,
 * a run started at the core without a prompt, or a prompt still preparing its run after it flushed a bash result.
 * The older run ends on a successful yield, or on a normal stop whose handler answers `continue`.
 */
async function overtakenStop(
	newer: "prompt run" | "core run" | "prompt setup",
	{ checkFails = false, older = "yield" }: { checkFails?: boolean; older?: "yield" | "normal stop" } = {},
): Promise<{ olderMessages: AgentMessage[]; f: Fixture }> {
	const olderMessages = Promise.withResolvers<AgentMessage[]>();
	const newerStop = Promise.withResolvers<void>();
	const f = await setup(
		[
			() => {
				// A user's bash result recorded while the run streams waits for the next prompt.
				if (newer === "prompt setup") f.session.recordBashResult("echo note", bashNote);
				return older === "yield" ? { content: [TARGET, toolCall], stopReason: "toolUse" } : reply(TARGET);
			},
			reply(NEXT),
			reply(FOLLOW_UP),
		],
		older === "yield" ? "observe" : "continue",
		{
			tools: [yieldTool],
			onStop: event => {
				const text = assistantText(event.last_assistant_message);
				if (text === TARGET) olderMessages.resolve(event.messages);
				if (text === NEXT) newerStop.resolve();
			},
		},
	);
	// A yield stop checks compaction only for an active goal; a normal stop always does.
	if (older === "yield") activateGoal(f);
	const checkEntered = Promise.withResolvers<void>();
	const checkRelease = gate<void>(undefined);
	vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementationOnce(async () => {
		checkEntered.resolve();
		await checkRelease.promise;
		if (checkFails) throw new Error("Compaction check failed");
		return { continuationScheduled: false };
	});
	const setupEntered = Promise.withResolvers<void>();
	const setupRelease = gate<void>(undefined);
	if (newer === "prompt setup") {
		// Hold the newer prompt after its setup flushed the bash result, before its run starts.
		const prePrompt = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(async function (
			this: SessionMaintenance,
			...args
		) {
			setupEntered.resolve();
			await setupRelease.promise;
			return prePrompt.apply(this, args);
		});
	}

	// Start at the core so the older run's maintenance does not hold client admission.
	const turn = f.session.agent.prompt("Answer this request.");
	let next: Promise<unknown> | undefined;
	let messages: AgentMessage[];
	try {
		await reached(checkEntered.promise, "the yield stop's compaction check");
		await reached(turn, "the core yield stop");
		next =
			newer === "core run"
				? f.session.agent.prompt("Answer a new request.")
				: f.session.prompt("Answer a new request.");
		if (newer === "prompt setup") await reached(setupEntered.promise, "the newer prompt's setup");
		else await reached(newerStop.promise, "the newer run's stop");
		checkRelease.resolve();
		messages = await reached(olderMessages.promise, "the superseded yield stop");
	} finally {
		checkRelease.resolve();
		setupRelease.resolve();
		await Promise.all([turn, next]);
	}
	await idle(f);
	return { olderMessages: messages, f };
}

const bashNote = {
	output: "note",
	exitCode: 0,
	cancelled: false,
	truncated: false,
	totalLines: 1,
	totalBytes: 4,
	outputLines: 1,
	outputBytes: 4,
};

function replies(messages: AgentMessage[]): string[] {
	return messages.filter(message => message.role === "assistant").map(assistantText);
}

it("keeps a superseded yield stop's history separate from the newer reply", async () => {
	const { olderMessages, f } = await overtakenStop("prompt run");
	expect(replies(olderMessages)).toEqual([TARGET]);
	expect(f.events).toContainEqual(end(TARGET));
});

it("keeps a superseded yield stop's history when its compaction check fails", async () => {
	const { olderMessages, f } = await overtakenStop("prompt run", { checkFails: true });
	expect(replies(olderMessages)).toEqual([TARGET]);
	expect(f.events).toContainEqual(end(TARGET));
});

it("keeps a superseded yield stop's history when the newer run starts without a prompt", async () => {
	const { olderMessages, f } = await overtakenStop("core run");
	expect(replies(olderMessages)).toEqual([TARGET]);
	expect(f.events).toContainEqual(end(TARGET));
});

it("keeps a yield stop off the history a newer prompt's setup writes", async () => {
	const { olderMessages, f } = await overtakenStop("prompt setup");
	expect(olderMessages.map(message => message.role)).not.toContain("bashExecution");
	expect(replies(olderMessages)).toEqual([TARGET]);
	expect(f.events).toContainEqual(end(TARGET));
});

it("refuses a superseded normal stop's continuation when the newer run starts without a prompt", async () => {
	const { f } = await overtakenStop("core run", { older: "normal stop" });
	// The handler answered continue after the newer run took the session.
	expect(f.mock.calls).toHaveLength(2);
	expect(f.mock.calls.some((_, index) => requestContains(f, index, HIDDEN))).toBe(false);
	expect(f.sessionEvents.filter(event => event.type === "agent_start")).toHaveLength(2);
	expect(f.events).toContainEqual(end(TARGET));
});

it("drops deferred stop feedback when a new prompt is admitted during the hook", async () => {
	mockHealthyUsage();
	const jobs = new AsyncJobManager({});
	cleanups.push(() => jobs.dispose().then(() => undefined));
	const f = await setup([reply(TARGET), reply(NEXT), reply(FOLLOW_UP)], "continue", {
		jobs,
		settings: FAIL_CLOSED_USAGE_SETTINGS,
	});
	const held = holdOwnedJob(jobs);
	await prompt(f);
	expect(f.events).toEqual([end(TARGET, true, true)]);

	const hookEntered = Promise.withResolvers<void>();
	const hookRelease = gate<void>(undefined);
	const emit = ExtensionRunner.prototype.emitSessionStop;
	const stopHook = vi.spyOn(ExtensionRunner.prototype, "emitSessionStop").mockImplementationOnce(async function (
		this: ExtensionRunner,
		event,
		options,
	) {
		hookEntered.resolve();
		await hookRelease.promise;
		return emit.call(this, event, options);
	});
	const preflightEntered = Promise.withResolvers<void>();
	const preflightRelease = gate<void>(undefined);
	// The prompt's usage check runs after the prompt is admitted and before its run's first model request.
	const applyFallback = TurnRecovery.prototype.maybeApplyUsageAwareFallback;
	vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementationOnce(async function (
		this: TurnRecovery,
		signal,
		confirmer,
	) {
		preflightEntered.resolve();
		await preflightRelease.promise;
		return applyFallback.call(this, signal, confirmer);
	});

	jobs.acknowledgeDeliveries([held.id]);
	held.finish();
	await held.job.promise;
	await reached(hookEntered.promise, "the deferred stop hook");
	const newPrompt = "Answer a new user request.";
	const next = f.session.prompt(newPrompt);
	try {
		await reached(preflightEntered.promise, "the new prompt's preflight");
		hookRelease.resolve();
		// Let the obsolete hook finish, and enqueue any hidden prompt, before client setup resumes.
		await stopHook.mock.results[0]?.value;
	} finally {
		preflightRelease.resolve();
	}
	await expect(next).resolves.toBe(true);
	await idle(f);
	expect(f.mock.calls.some((_, index) => requestContains(f, index, HIDDEN))).toBe(false);
	expect(requestContains(f, 1, newPrompt)).toBe(true);
});

it("keeps a newer core loop's established continuation budget when an older hook finishes", async () => {
	const activeAtStop: boolean[] = [];
	let continueChain = true;
	const f = await setup(
		[reply(TARGET), reply(FOLLOW_UP), ...Array.from({ length: 10 }, () => reply(NEXT))],
		"continue",
		{
			onStop: event => {
				activeAtStop.push(event.stop_hook_active);
				if (continueChain) f.arm(assistantText(event.last_assistant_message));
			},
		},
	);
	const hookEntered = Promise.withResolvers<void>();
	const hookRelease = gate<void>(undefined);
	const emit = ExtensionRunner.prototype.emitSessionStop;
	vi.spyOn(ExtensionRunner.prototype, "emitSessionStop").mockImplementation(async function (
		this: ExtensionRunner,
		event,
		options,
	) {
		const result = await emit.call(this, event, options);
		if (assistantText(event.last_assistant_message) === FOLLOW_UP) {
			hookEntered.resolve();
			await hookRelease.promise;
		}
		return result;
	});
	const first = f.session.agent.prompt("Start a continuation chain.");
	let newer: Promise<void> | undefined;
	try {
		await reached(hookEntered.promise, "the continued loop's stop hook");
		await f.session.agent.waitForIdle();
		// The first hidden turn already spent one continuation before this core loop takes ownership.
		newer = f.session.agent.prompt("Take over the existing chain without admitting a prompt.");
		await reached(newer, "the newer core loop's end");
	} finally {
		hookRelease.resolve();
		await Promise.all([first, newer]);
	}
	await idle(f);

	expect(activeAtStop.slice(0, 3)).toEqual([false, true, true]);
	expect(f.mock.calls).toHaveLength(10);
	expect(passCount(f)).toBe(10);
	continueChain = false;
	await prompt(f, "Start a separate request after the cap.");
	expect(activeAtStop.at(-1)).toBe(false);
	expect(f.mock.calls).toHaveLength(11);
});

it("keeps an already-established newer continuation count when an overtaken stop notifies", async () => {
	const activeAtStop: Array<{ text: string; active: boolean }> = [];
	const olderCheckEntered = Promise.withResolvers<void>();
	const olderCheckRelease = gate<void>(undefined);
	const newerReplyEntered = Promise.withResolvers<void>();
	const newerReplyRelease = gate<void>(undefined);
	const olderStopFinished = Promise.withResolvers<void>();
	const f = await setup(
		[
			reply(TARGET),
			reply(NEXT),
			async () => {
				newerReplyEntered.resolve();
				await newerReplyRelease.promise;
				return reply(FOLLOW_UP);
			},
			...Array.from({ length: 8 }, () => reply(NEXT)),
		],
		"continue",
		{
			onStop: event => {
				const text = assistantText(event.last_assistant_message);
				activeAtStop.push({ text, active: event.stop_hook_active });
				if (text !== TARGET) f.arm(text);
			},
		},
	);
	const check = SessionMaintenance.prototype.checkCompaction;
	vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementation(async function (
		this: SessionMaintenance,
		message,
		...args
	) {
		if (assistantText(message) === TARGET) {
			olderCheckEntered.resolve();
			await olderCheckRelease.promise;
		}
		return check.call(this, message, ...args);
	});
	vi.spyOn(logger, "debug").mockImplementation((message, fields) => {
		if (message === "session_stop continuation refused" && fields?.route === "normal") {
			olderStopFinished.resolve();
		}
	});
	const older = f.session.agent.prompt("Hold this loop's post-turn maintenance.");
	let newer: Promise<boolean> | undefined;
	try {
		await reached(olderCheckEntered.promise, "the older loop's maintenance");
		await reached(older, "the older core loop's end");
		newer = f.session.prompt("Establish a newer continuation chain.");
		await reached(newerReplyEntered.promise, "the newer chain's first hidden model request");
		olderCheckRelease.resolve();
		await reached(olderStopFinished.promise, "the overtaken stop's refused feedback");
	} finally {
		olderCheckRelease.resolve();
		newerReplyRelease.resolve();
		await Promise.all([older, newer]);
	}
	await idle(f);

	expect(activeAtStop.slice(0, 3)).toEqual([
		{ text: NEXT, active: false },
		{ text: TARGET, active: false },
		{ text: FOLLOW_UP, active: true },
	]);
	expect(f.mock.calls).toHaveLength(10);
	expect(passCount(f)).toBe(10);
	expect(f.session.isRunActive).toBe(false);
});

it("clears active stop feedback when abort interrupts a blocked settle before cleanup finishes", async () => {
	const stopHookActive: boolean[] = [];
	const f = await setup([reply(TARGET), reply(FOLLOW_UP), reply(NEXT)], "continue", {
		onStop: event => stopHookActive.push(event.stop_hook_active),
	});
	const settling = Promise.withResolvers<void>();
	const release = gate<void>(undefined);
	const check = SessionMaintenance.prototype.checkCompaction;
	vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementation(async function (
		this: SessionMaintenance,
		msg,
		...args
	) {
		if (assistantText(msg) !== FOLLOW_UP) return check.call(this, msg, ...args);
		settling.resolve();
		await release.promise;
		return { continuationScheduled: false, automaticContinuationBlocked: true };
	});

	const turn = f.session.prompt("Start the turn the hook will continue.");
	await reached(settling.promise, "the continued turn's compaction check");
	// Fail after the interrupted end settles but before abort's own continuation reset.
	vi.spyOn(GoalRuntime.prototype, "onTaskAborted").mockRejectedValueOnce(new Error("Abort cleanup failed"));
	const aborted = f.session.abort({ reason: USER_INTERRUPT_LABEL });
	release.resolve();
	await expect(aborted).rejects.toThrow("Abort cleanup failed");
	await turn;
	await idle(f);
	expect(stopHookActive).toEqual([false]);

	await prompt(f, "Start a new turn.");
	expect(stopHookActive).toEqual([false, false]);
});

register({
	name: "provider abort with tool call refuses continuation but notifies",
	continuation: "refused",
	drive: answer => withProviderAbort(answer, true),
});
register(asyncWait);
register(deliveredAsyncWait);
for (const row of dropped) register(row);

const FAIL_CLOSED_USAGE_SETTINGS = {
	"retry.usageAwareFallback": true,
	"retry.usageReservePolicy": "fail-closed",
} as const;

function mockHealthyUsage() {
	return vi.spyOn(auth.health, "model").mockResolvedValue({ state: "healthy", accounts: [] });
}

it("publishes the terminal end when usage preflight refuses a hidden stop continuation", async () => {
	const usage = mockHealthyUsage();
	const f = await setup([reply(TARGET), reply(FOLLOW_UP)], "continue", {
		settings: FAIL_CLOSED_USAGE_SETTINGS,
		onStop: event => {
			if (assistantText(event.last_assistant_message) !== TARGET) return;
			usage.mockResolvedValueOnce({ state: "depleted", accounts: [] });
		},
	});

	await prompt(f);

	expect(f.mock.calls).toHaveLength(1);
	expect(passCount(f)).toBe(1);
	expect(f.events).toEqual([stop(TARGET), end(TARGET, true), end(TARGET)]);
	expect(runEndTypes(f)).toEqual(["agent_pause", "agent_end"]);
});

it("starts a fresh eight-turn stop continuation budget after a hidden turn is refused before dispatch", async () => {
	const usage = mockHealthyUsage();
	const activeAtStop: boolean[] = [];
	let continueChain = false;
	const f = await setup([reply(TARGET), ...Array.from({ length: 9 }, () => reply(NEXT))], "continue", {
		settings: FAIL_CLOSED_USAGE_SETTINGS,
		onStop: event => {
			activeAtStop.push(event.stop_hook_active);
			const text = assistantText(event.last_assistant_message);
			if (text === TARGET) usage.mockResolvedValueOnce({ state: "depleted", accounts: [] });
			else if (continueChain) f.arm(text);
		},
	});
	await prompt(f);
	expect(f.mock.calls).toHaveLength(1);
	expect(runEndTypes(f)).toEqual(["agent_pause", "agent_end"]);

	continueChain = true;
	await prompt(f, "Start a fresh continuation chain.");
	expect(activeAtStop.slice(0, 3)).toEqual([false, false, true]);
	expect(passCount(f)).toBe(10);
	expect(f.mock.calls).toHaveLength(10);
	expect(f.session.isRunActive).toBe(false);
});

it.each([
	{ name: "does not send a refused stop continuation on the next user prompt" },
	{
		name: "preserves unrelated next-turn context after refusing a stop continuation",
		extensionContext: "Background context queued by an extension.",
	},
])("$name", async ({ extensionContext }) => {
	const usage = mockHealthyUsage();
	const f = await setup(
		[
			async () => {
				if (extensionContext !== undefined) {
					// Queue during the first run so it waits alongside the stop continuation.
					await f.session.sendCustomMessage(
						{ customType: "extension-context", content: extensionContext, display: false },
						{ deliverAs: "nextTurn", triggerTurn: false },
					);
				}
				return reply(TARGET);
			},
			reply(NEXT),
		],
		"continue",
		{
			settings: FAIL_CLOSED_USAGE_SETTINGS,
			onStop: event => {
				if (assistantText(event.last_assistant_message) === TARGET) {
					usage.mockResolvedValueOnce({ state: "depleted", accounts: [] });
				}
			},
		},
	);

	await prompt(f, "Start the first request.");
	expect(f.mock.calls).toHaveLength(1);
	expect(f.events).toEqual([stop(TARGET), end(TARGET, true), end(TARGET)]);
	expect(runEndTypes(f)).toEqual(["agent_pause", "agent_end"]);

	const nextPrompt = "Answer the next user request.";
	await prompt(f, nextPrompt);
	expect(f.mock.calls).toHaveLength(2);
	const request = JSON.stringify(f.mock.calls[1]?.context.messages);
	expect(request).toContain(nextPrompt);
	if (extensionContext !== undefined) expect(request).toContain(extensionContext);
	expect(request).not.toContain(HIDDEN);
	expect(f.session.messages).not.toContainEqual(
		expect.objectContaining({ role: "custom", customType: "session-stop-continuation" }),
	);
});

it("publishes the terminal end when the cost cap refuses a hidden stop continuation", async () => {
	const f = await setup([reply(TARGET), reply(FOLLOW_UP)], "continue", {
		settings: { "session.maxCost": 1 },
		onStop: event => {
			if (assistantText(event.last_assistant_message) === TARGET) f.session.costGate.record(1);
		},
	});

	await prompt(f);

	expect(f.sessionEvents).toContainEqual(
		expect.objectContaining({ type: "notice", level: "error", source: COST_GATE_NOTICE_SOURCE }),
	);
	expect(f.mock.calls).toHaveLength(1);
	expect(passCount(f)).toBe(1);
	expect(f.events).toEqual([stop(TARGET), end(TARGET, true), end(TARGET)]);
	expect(runEndTypes(f)).toEqual(["agent_pause", "agent_end"]);
});

it("passes the compacted history when the compaction's own continuation is dropped before its run", async () => {
	const usage = mockHealthyUsage();
	const messagesAtStop: AgentMessage[][] = [];
	const f = await setup([reply(SEED), reply(TARGET, GRACE_BAND), reply(FOLLOW_UP)], "observe", {
		family: "anthropic-messages",
		settings: {
			"compaction.methodOrder": ["soft"],
			"compaction.asyncEnabled": false,
			"compaction.autoContinue": true,
			...FAIL_CLOSED_USAGE_SETTINGS,
		},
		onStop: event => messagesAtStop.push(event.messages),
	});
	const removed = "Earlier context to summarize.";
	await prompt(f, `${removed} `.repeat(400));
	f.events.length = 0;
	f.sessionEvents.length = 0;
	messagesAtStop.length = 0;
	// An active goal lets the compaction resume a finished answer.
	activateGoal(f);

	const compact = holdSoftCompaction();
	const turn = prompt(f);
	try {
		await reached(compact.started.promise, "the settle-time compaction request");
		// The next preflight is the compaction's own continuation prompt's.
		usage.mockResolvedValueOnce({ state: "depleted", accounts: [] });
	} finally {
		compact.finish.resolve();
		await turn;
	}
	await idle(f);

	expect(f.mock.calls).toHaveLength(2);
	expect(f.events).toEqual([end(TARGET, true), stop(TARGET), end(TARGET)]);
	expect(runEndTypes(f)).toEqual(["agent_pause", "agent_end"]);
	expect(f.session.isRunActive).toBe(false);
	const summary = expect.objectContaining({ role: "compactionSummary", summary: SUMMARY });
	expect(messagesAtStop).toHaveLength(1);
	expect(messagesAtStop[0]).toContainEqual(summary);
	expect(JSON.stringify(messagesAtStop[0])).not.toContain(removed);
});

it("publishes the terminal end when the cost cap refuses the compaction's own continuation", async () => {
	const f = await setup([reply(SEED), reply(TARGET, GRACE_BAND), reply(FOLLOW_UP)], "observe", {
		family: "anthropic-messages",
		settings: {
			"compaction.methodOrder": ["soft"],
			"compaction.asyncEnabled": false,
			"compaction.autoContinue": true,
			"session.maxCost": 1,
		},
	});
	await prompt(f, "Earlier context to summarize. ".repeat(400));
	f.events.length = 0;
	f.sessionEvents.length = 0;
	// An active goal lets the compaction resume a finished answer.
	activateGoal(f);

	const compact = holdSoftCompaction();
	const turn = prompt(f);
	try {
		await reached(compact.started.promise, "the settle-time compaction request");
		// The cap is reached before the compaction's own continuation prompt can start its run.
		f.session.costGate.record(1);
	} finally {
		compact.finish.resolve();
		await turn;
	}
	await idle(f);

	expect(
		f.sessionEvents.some(
			event => event.type === "notice" && event.level === "error" && event.source === COST_GATE_NOTICE_SOURCE,
		),
	).toBe(true);
	expect(f.mock.calls).toHaveLength(2);
	expect(f.events).toEqual([end(TARGET, true), stop(TARGET), end(TARGET)]);
	expect(runEndTypes(f)).toEqual(["agent_pause", "agent_end"]);
	expect(f.session.isRunActive).toBe(false);
});

it("publishes only the new run's terminal end when a user prompt overtakes the hidden continuation", async () => {
	const inPreflight = Promise.withResolvers<void>();
	const release = gate<void>(undefined);
	const usage = mockHealthyUsage();
	const f = await setup([reply(TARGET), reply(NEXT), reply(FOLLOW_UP)], "continue", {
		settings: FAIL_CLOSED_USAGE_SETTINGS,
		onStop: event => {
			if (assistantText(event.last_assistant_message) !== TARGET) return;
			usage.mockImplementationOnce(async () => {
				inPreflight.resolve();
				await release.promise;
				return { state: "depleted", accounts: [] };
			});
		},
	});

	const first = f.session.prompt("Start the first request.");
	try {
		await reached(inPreflight.promise, "the hidden continuation's preflight");
		await f.session.prompt("Answer the next user request.", { streamingBehavior: "followUp" });
	} finally {
		release.resolve();
		await first;
	}
	await idle(f);

	expect(f.mock.calls).toHaveLength(2);
	expect(requestContains(f, 1, "Answer the next user request.")).toBe(true);
	expect(passCount(f)).toBe(2);
	expect(f.events).toEqual([stop(TARGET), end(TARGET, true), stop(NEXT), end(NEXT)]);
	expect(runEndTypes(f)).toEqual(["agent_pause", "agent_end"]);
});

it("user interrupt during the reply runs no stop handler", async () => {
	const entered = Promise.withResolvers<void>();
	const f = await setup(
		[
			() => {
				entered.resolve();
				return { ...reply(TARGET), delayMs: 30_000 };
			},
		],
		"observe",
	);
	const turn = f.session.prompt("Interrupt the reply.");
	await reached(entered.promise, "the model request");
	await f.session.abort({ reason: USER_INTERRUPT_LABEL });
	await turn;
	await idle(f);
	expect(f.mock.calls).toHaveLength(1);
	expect(f.session.getLastAssistantMessage()).toMatchObject({ stopReason: "aborted" });
	expect(passCount(f)).toBe(0);
});

it("disposal during settle runs no stop handler", async () => {
	const f = await setup([reply(TARGET)], "observe");
	const entered = Promise.withResolvers<void>();
	const release = gate<void>(undefined);
	vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementationOnce(async () => {
		entered.resolve();
		await release.promise;
		return { continuationScheduled: false };
	});
	const turn = f.session.prompt("Dispose during settle.");
	await reached(entered.promise, "the settle's compaction check");
	const disposed = f.session.dispose();
	release.resolve();
	await Promise.all([turn, disposed]);
	await idle(f);
	expect(f.mock.calls).toHaveLength(1);
	expect(passCount(f)).toBe(0);
});

for (const autoContinue of [false, true]) {
	it(`manual compaction during the reply runs no stop handler before ${autoContinue ? "the resume" : "going idle"}`, async () => {
		const entered = Promise.withResolvers<void>();
		const f = await setup(
			[
				reply(SEED),
				() => {
					entered.resolve();
					return { ...reply(TARGET), delayMs: 30_000 };
				},
				reply(FOLLOW_UP),
			],
			"observe",
			{
				family: "anthropic-messages",
				settings: { "compaction.methodOrder": ["soft"], "compaction.autoContinue": autoContinue },
			},
		);
		await prompt(f, "Establish earlier context.");
		f.events.length = 0;
		const held = holdSoftCompaction();
		const turn = f.session.prompt("Compact during the reply.");
		await reached(entered.promise, "the model request to interrupt");
		const compacting = f.session.compact();
		try {
			await reached(held.started.promise, "the manual summary request");
			expect(passCount(f)).toBe(0);
		} finally {
			held.finish.resolve();
			await Promise.all([compacting, turn]);
		}
		await idle(f);
		expect(f.mock.calls).toHaveLength(autoContinue ? 3 : 2);
		expect(f.events.filter(event => event.kind === "stop")).toEqual(autoContinue ? [stop(FOLLOW_UP)] : []);
	});
}

it("subagent terminal reply emits agent_end but not session_stop", async () => {
	const f = await setup([reply(TARGET)], "observe", { kind: "sub" });
	await prompt(f);
	expect(f.mock.calls).toHaveLength(1);
	expect(f.events).toEqual([end(TARGET)]);
});

function captureSpeculationCompletion(): () => Promise<void> | undefined {
	const start = SessionMaintenance.prototype.maybeStartSpeculativeCompaction;
	let maintenance: SessionMaintenance | undefined;
	vi.spyOn(SessionMaintenance.prototype, "maybeStartSpeculativeCompaction").mockImplementation(function (
		this: SessionMaintenance,
		...args
	) {
		maintenance = this;
		return start.apply(this, args);
	});
	return () => maintenance?.speculationCompletion();
}

it("cancelled speculation does not clear the threshold compaction's admission barrier", async () => {
	const f = await setup([reply(SEED, BAND), reply(TARGET)], "observe", { family: "anthropic-messages" });
	const first = Promise.withResolvers<AbortSignal>();
	const second = Promise.withResolvers<AbortSignal>();
	const speculative = gate(SUMMARY);
	const threshold = gate(SUMMARY);
	const spy = vi
		.spyOn(compaction, "generateHandoffFromContext")
		.mockImplementationOnce((_context, _model, options) => {
			first.resolve(options.streamOptions.signal!);
			return speculative.promise;
		})
		.mockImplementationOnce((_context, _model, options) => {
			second.resolve(options.streamOptions.signal!);
			return threshold.promise;
		});
	const speculationCompletion = captureSpeculationCompletion();
	await prompt(f, "Establish earlier context.");
	const speculationSignal = await reached(first.promise, "the speculative handoff");
	const finishedSpeculation = speculationCompletion();
	if (!finishedSpeculation) throw new Error("Expected the speculation to be running");
	// A large pending prompt raises the pre-prompt estimate above the 119,808-token grace cap.
	const turn = f.session.prompt("Additional context for this request. ".repeat(3_000));
	try {
		const thresholdSignal = await reached(second.promise, "the threshold handoff");
		expect(spy).toHaveBeenCalledTimes(2);
		expect(f.mock.calls).toHaveLength(1);
		expect(speculationSignal.aborted).toBe(true);
		expect(thresholdSignal.aborted).toBe(false);
		expect(f.session.isCompacting).toBe(true);
		speculative.resolve(SUMMARY);
		await finishedSpeculation;
		expect(f.session.isCompacting).toBe(true);
		expect(thresholdSignal.aborted).toBe(false);
	} finally {
		speculative.resolve(SUMMARY);
		threshold.resolve(SUMMARY);
		await turn;
	}
	await idle(f);
	expect(f.session.isCompacting).toBe(false);
});

it("does not resume old speculative maintenance after a new core loop starts without a prompt", async () => {
	const f = await setup(
		[reply(SEED, BAND), { ...reply(TARGET, BAND), stopReason: "length" }, reply(NEXT)],
		"continue",
		{ family: "openai-responses" },
	);
	const held = holdHandoff();
	await startSpeculation(f, held.started.promise);
	const check = vi.spyOn(SessionMaintenance.prototype, "checkCompaction");
	const debug = vi.spyOn(logger, "debug");
	const turn = f.session.agent.prompt("End at the context limit.");
	let newer: Promise<void> | undefined;
	try {
		await reached(turn, "the core length stop");
		await scheduler.yield();
		expect(passCount(f)).toBe(0);
		newer = f.session.agent.prompt("Start another core loop without a session prompt.");
		await reached(newer, "the newer core loop's end");
	} finally {
		held.finish.resolve(SUMMARY);
		await Promise.all([turn, newer]);
	}
	await idle(f);

	expect(check.mock.calls.some(([message]) => assistantText(message) === TARGET)).toBe(false);
	expect(debug.mock.calls).toContainEqual([
		"agent_end maintenance routing",
		expect.objectContaining({ route: "skip-superseded-speculative-maintenance" }),
	]);
	expect(debug.mock.calls).not.toContainEqual([
		"agent_end maintenance routing",
		expect.objectContaining({ route: "resume-post-turn-maintenance" }),
	]);
	expect(f.events).toEqual([stop(TARGET), end(TARGET), stop(NEXT), end(NEXT)]);
	expect(f.mock.calls).toHaveLength(3);
	expect(f.mock.calls.some((_, index) => requestContains(f, index, HIDDEN))).toBe(false);
});

it("speculative states: no speculation at stop notifies normally", async () => {
	const f = await setup([reply(TARGET)], "observe", { family: "openai-responses" });
	const held = holdHandoff();
	await prompt(f);
	expect(held.spy).not.toHaveBeenCalled();
	verify(f, "observe", "allowed", 1);
});

it("speculative states: armed handoff at stop notifies normally", async () => {
	const f = await setup([reply(SEED, BAND), reply(TARGET, BAND)], "observe", { family: "openai-responses" });
	const speculationCompletion = captureSpeculationCompletion();
	const held = holdHandoff();
	await startSpeculation(f, held.started.promise, "Stored context to summarize. ".repeat(100));
	const speculation = speculationCompletion();
	if (!speculation) throw new Error("Expected the speculation to be running");
	held.finish.resolve(SUMMARY);
	await speculation;
	expect(f.session.compactionSpeculation).toBe("armed");
	expect(speculationCompletion()).toBe(speculation);
	await prompt(f);
	expect(held.spy).toHaveBeenCalledTimes(1);
	verify(f, "observe", "allowed", 2);
});

it("speculative states: a length stop waits for the handoff and then notifies", () => withLengthStop("observe", false));

it("speculative states: retryable error retries before any stop notification", async () => {
	const f = await setup(
		[reply(SEED, BAND), { stopReason: "error", errorMessage: "503 Service Unavailable" }, reply(TARGET)],
		"observe",
		{
			family: "openai-responses",
			settings: { "retry.enabled": true, "retry.baseDelayMs": 1, "retry.maxRetries": 1 },
		},
	);
	const held = holdHandoff();
	await startSpeculation(f, held.started.promise);
	await prompt(f);
	expect(held.spy).toHaveBeenCalledTimes(1);
	expect(f.session.compactionSpeculation).toBe("running");
	expect(passCount(f)).toBe(1);
	expect(f.mock.calls).toHaveLength(3);
	expect(f.events.map(event => event.kind)).toEqual(["end", "stop", "end"]);
	expect(f.events[0]).toMatchObject({ kind: "end", willContinue: true });
	expect(f.events.slice(1)).toEqual([stop(TARGET), end(TARGET)]);
});

it("speculative states: grace-band stop notifies without starting a threshold handoff", () =>
	runningSpeculation("openai-responses", "observe", GRACE_BAND));

it.each<{ name: string; content: AssistantMessage["content"]; keptInContext: boolean }>([
	{
		name: "unsigned thinking-only",
		content: [{ type: "thinking", thinking: "Unfinished reasoning." }],
		keptInContext: false,
	},
	{
		name: "signed thinking-only",
		content: [{ type: "thinking", thinking: "Unfinished reasoning.", thinkingSignature: "sig" }],
		keptInContext: true,
	},
])("recovers $name stops while speculative handoff is still running", async ({ content, keptInContext }) => {
	const f = await setup([reply(SEED, BAND)], "observe", {
		family: "anthropic-messages",
		settings: { "features.unexpectedStopDetection": "mechanical" },
	});
	const held = holdHandoff();
	await startSpeculation(f, held.started.promise, "Earlier context to summarize. ".repeat(100));
	const seed = f.session.getLastAssistantMessage();
	if (!seed) throw new Error("Expected the earlier assistant reply");
	// Inject provider-native blocks the mock stream cannot encode.
	const message: AssistantMessage = { ...seed, content, timestamp: seed.timestamp + 1 };
	const continueSpy = vi.spyOn(f.session.agent, "continue").mockResolvedValue();
	// message_end appends the turn to live context once, as the agent loop does.
	f.session.agent.emitExternalEvent({ type: "message_end", message });
	await scheduler.yield();
	f.session.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
	await idle(f);

	expect(held.spy).toHaveBeenCalledTimes(1);
	expect(f.session.compactionSpeculation).toBe("running");

	expect(continueSpy).toHaveBeenCalledTimes(1);
	// The mocked continuation starts no turn, so the deferred stop hook runs before the run ends.
	expect(f.events).toEqual([end("", true), stop(""), end("")]);
	// Empty-stop recovery drops an unsigned stop; unexpected-stop recovery keeps a signed one.
	expect(
		f.session.agent.state.messages.some(
			candidate => candidate.role === "assistant" && candidate.timestamp === message.timestamp,
		),
	).toBe(keptInContext);
	if (!keptInContext) {
		expect(f.session.sessionManager.getBranch()).not.toContainEqual(
			expect.objectContaining({ type: "message", message }),
		);
	}
	// message_end persisted both stops; only empty-stop recovery discards the entry.
	expect(
		f.session.sessionManager
			.getBranch()
			.some(
				entry =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					entry.message.timestamp === message.timestamp,
			),
	).toBe(keptInContext);
});

it.each<{ name: string; content: AssistantMessage["content"] }>([
	{
		name: "signed thinking with completed server-tool output",
		content: [
			{ type: "thinking", thinking: "Review the search result.", thinkingSignature: "sig" },
			{ type: "anthropicServerTool", block: { type: "server_tool_use", id: "search-1", name: "web_search" } },
			{
				type: "anthropicServerTool",
				block: { type: "web_search_tool_result", tool_use_id: "search-1", content: [] },
			},
		],
	},
	{
		name: "signed narration",
		content: [{ type: "thinking", thinking: "Here is the result.", thinkingSignature: "sig", narration: true }],
	},
])("settles $name without retry during speculative handoff", async ({ content }) => {
	const f = await setup([reply(SEED, BAND)], "observe", {
		family: "anthropic-messages",
		settings: { "features.unexpectedStopDetection": "mechanical" },
	});
	const held = holdHandoff();
	await startSpeculation(f, held.started.promise, "Earlier context to summarize. ".repeat(100));
	const seed = f.session.getLastAssistantMessage();
	if (!seed) throw new Error("Expected the earlier assistant reply");
	// Inject provider-native blocks the mock stream cannot encode.
	const message: AssistantMessage = { ...seed, content, timestamp: seed.timestamp + 1 };
	const continueSpy = vi.spyOn(f.session.agent, "continue").mockResolvedValue();
	f.session.agent.appendMessage(message);
	f.session.agent.emitExternalEvent({ type: "message_end", message });
	await scheduler.yield();
	f.session.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
	await idle(f);

	expect(held.spy).toHaveBeenCalledTimes(1);
	expect(f.session.compactionSpeculation).toBe("running");
	expect(continueSpy).not.toHaveBeenCalled();
	expect(f.events).toEqual([stop(""), end("")]);
});
