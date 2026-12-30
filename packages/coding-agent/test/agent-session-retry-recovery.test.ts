import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent, AgentBusyError, type AgentEventOrder, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type {
	ApiKey,
	AssistantMessage,
	AssistantRetryRecovery,
	DispatchHold,
	Model,
	SimpleStreamOptions,
	Usage,
} from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockHandler, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { resolveAssistantErrorPresentation } from "@oh-my-pi/pi-tui/chat/transcript-render-helpers";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { ASYNC_RESULT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SILENT_ABORT_MARKER } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as requestCapture from "@oh-my-pi/pi-coding-agent/session/provider-request-capture";
import { retryOwnershipChecks } from "@oh-my-pi/pi-coding-agent/session/retry-ownership";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as computerSupervisor from "@oh-my-pi/pi-coding-agent/tools/computer/supervisor";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { localSession } from "./helpers/local-session";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

type AutoRetryEndEvent = Extract<AgentSessionEvent, { type: "auto_retry_end" }>;

type RecoveryRun = {
	session: AgentSession;
	sessionManager: SessionManager;
	retryEndEvents: AutoRetryEndEvent[];
	requestedKeys: string[];
};

const RATE_LIMIT_ERROR =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}} retry-after-ms=11180000';
const SOCKET_CLOSE_MID_STREAM =
	"The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
const RETRIABLE_SERVER_ERROR = "503 service unavailable: overloaded_error";
const CODEX_STEER_REJECTION =
	"Codex error event: The experimental native turn lane cannot accept stateful WebSocket messages while a native turn is running. Start a new independent response.create turn instead. (code=unsupported_native_inflight_message)";
/** A gateway's own chunked-transfer diagnostic for a cut SSE body — no HTTP status. */
const TRANSFER_ENCODING_CUT = "TransferEncodingError: the chunked response body ended before its terminating chunk";
/** A gateway 5xx raised before the request ever reached a model. */
const GATEWAY_KEY_LOOKUP_500 = "500 Internal Server Error: key lookup did not answer within 10s";
const RATE_LIMIT_429 = "429 Too Many Requests: rate limit exceeded";
/** The reply a call the usage check refused inside a run ends with, under the `fail-closed` reserve policy. */
const USAGE_REFUSED_IN_RUN =
	"Usage preflight blocked: reserve reached for openai/retry-after-tool; reserve policy is fail-closed.";
/** A request-validation rejection: it replays identically, so no retry takes it. */
const INVALID_REQUEST_400 = "400 Bad Request: messages: text content blocks must be non-empty";
/** The model-cooldown guard's refusal of a request to a cooling route: the turn goes on in a new run on another. */
const COOLING_ROUTE_HOLD = "The route is cooling; no request goes to anthropic/claude-sonnet-4-5 for now.";
/** The error a retry run's model-call setup throws before its request goes out. */
const RETRY_SETUP_FAILED = "Request setup failed before send";
/** Why a retry run is stopped before its request goes out. */
const RETRY_STOPPED = "Stopped before send";
const OVERLOADED_529 = "529 Overloaded";
/** A gateway naming its upstream's throttle beside its own wire diagnostic — no HTTP status. */
const THROTTLE_WITH_WIRE_WORDING = "TooManyRequests: upstream closed the connection";
/** What the Anthropic client reports once its own provider retries are spent. */
const PROVIDER_CONNECTION_ERROR = "Connection error.";
/**
 * Envoy's own diagnostic for an upstream that never answered. It reads as both
 * a wire failure and a timeout, which is what makes it test the timeout
 * exclusion rather than pass because no flag was set at all.
 */
const ENVOY_CONNECTION_TIMEOUT =
	"upstream connect error or disconnect/reset before headers. reset reason: connection timeout";

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		},
	};
}

function assistantMessage(overrides: Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: 1,
		...overrides,
	};
}

function retryRecovery(recovery: AssistantRetryRecovery["recovery"], note: string): AssistantRetryRecovery {
	return {
		kind: "auto-retry",
		status: "recovered",
		attempt: 1,
		recoveredAt: "2026-07-04T00:00:00.000Z",
		recovery,
		note,
	};
}

function resolveInitialApiKey(apiKey: ApiKey | undefined): string {
	const resolved = typeof apiKey === "function" ? apiKey({ lastChance: false, error: undefined }) : apiKey;
	const bearer =
		typeof resolved === "string" ? resolved : resolved && "apiKey" in resolved ? resolved.apiKey : undefined;
	if (typeof bearer !== "string") {
		throw new Error("Expected API key to be resolved before streaming");
	}
	return bearer;
}

interface AssistantEntry {
	entry: SessionMessageEntry;
	message: AssistantMessage;
}

function assistantEntries(sessionManager: SessionManager): AssistantEntry[] {
	const result: AssistantEntry[] = [];
	for (const entry of sessionManager.getEntries()) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role !== "assistant") continue;
		result.push({ entry, message });
	}
	return result;
}

function recoveredAssistantEntry(sessionManager: SessionManager): AssistantEntry {
	const found = assistantEntries(sessionManager).find(
		candidate => candidate.message.retryRecovery?.status === "recovered",
	);
	if (!found) {
		throw new Error("Expected a recovered assistant entry");
	}
	return found;
}

function successfulAssistantEntry(sessionManager: SessionManager, text: string): AssistantEntry {
	const found = assistantEntries(sessionManager).find(candidate =>
		candidate.message.content.some(block => block.type === "text" && block.text === text),
	);
	if (!found) {
		throw new Error(`Expected successful assistant entry containing ${text}`);
	}
	return found;
}

describe("AgentSession retry recovery", () => {
	let tempDir: TempDir;
	let fixtureDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let sessions: AgentSession[];
	let managers: SessionManager[];
	/** Retry-ownership violations the transition reported during the test: each test must end with none. */
	const violations: string[] = [];

	beforeAll(async () => {
		fixtureDir = TempDir.createSync("@pi-retry-recovery-fixture-");
		authStorage = await AuthStorage.create(path.join(fixtureDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(fixtureDir.path(), "models.yml"));
	});

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-retry-recovery-");
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		await authStorage.credentials.remove("anthropic");
		authStorage.keys.removeRuntime("anthropic");
		modelRegistry.clearSuppressedSelectors();
		sessions = [];
		managers = [];
		violations.length = 0;
		retryOwnershipChecks.onViolation = violation => violations.push(violation);
	});

	afterEach(async () => {
		for (const activeSession of sessions.splice(0).reverse()) {
			await activeSession.dispose();
		}
		for (const manager of managers.splice(0).reverse()) {
			await manager.close();
		}
		tempDir.removeSync();
		vi.restoreAllMocks();
		setSystemTime();
		retryOwnershipChecks.onViolation = undefined;
		expect(violations).toEqual([]);
	});

	afterAll(() => {
		authStorage.close();
		fixtureDir.removeSync();
	});

	async function runCredentialRecovery(): Promise<RecoveryRun> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) {
			throw new Error("Expected bundled Anthropic test model to exist");
		}

		authStorage.keys.removeRuntime("anthropic");
		await authStorage.credentials.set("anthropic", [
			{ type: "api_key", key: "anthropic-key-1" },
			{ type: "api_key", key: "anthropic-key-2" },
		]);

		const mock = createMockModel();
		const requestedKeys: string[] = [];
		const agent = new Agent({
			getApiKey: requestedModel => modelRegistry.resolver(requestedModel, agent.sessionId),
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: (requestedModel, context, options) => {
				const apiKey = resolveInitialApiKey(options?.apiKey);
				requestedKeys.push(apiKey);
				if (requestedKeys.length === 1) {
					mock.push({ throw: RATE_LIMIT_ERROR });
				} else {
					mock.push({ content: ["recovered after credential switch"], stopReason: "stop" });
				}
				return mock.stream(requestedModel, context, options);
			},
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 100,
			"retry.maxRetries": 1,
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);

		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
		});
		sessions.push(session);

		mockSchedulerWaitWithClock();
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Trigger account rate limit recovery");
		await session.waitForIdle();
		await sessionManager.flush();

		return { session, sessionManager, retryEndEvents, requestedKeys };
	}

	it("waitForIdle waits for retry recovery event delivery", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const mock = createMockModel({
			responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered after retry."], stopReason: "stop" }],
		});
		const agent = new Agent({
			getApiKey: requestedModel => modelRegistry.resolver(requestedModel, agent.sessionId),
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: mock.stream,
		});
		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": true,
				"retry.baseDelayMs": 5,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
				"features.unexpectedStopDetection": "none",
			}),
			modelRegistry,
		});
		sessions.push(session);
		mockSchedulerWaitWithClock();

		const recordStarted = Promise.withResolvers<void>();
		const resumeRecord = Promise.withResolvers<void>();
		const patchEntries = sessionManager.patchEntries.bind(sessionManager);
		vi.spyOn(sessionManager, "patchEntries").mockImplementation(async patches => {
			recordStarted.resolve();
			await resumeRecord.promise;
			await patchEntries(patches);
		});
		const retryEndEvents: AutoRetryEndEvent[] = [];
		const unsubscribe = session.subscribe(event => {
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});
		let idleResolved = false;
		const completion = (async () => {
			await session.prompt("Recover from the transient failure.");
			await session.waitForIdle();
			idleResolved = true;
			unsubscribe();
		})();

		try {
			await Promise.race([recordStarted.promise, completion]);
			// Drain runnable work without releasing the recovery persistence gate.
			const nextImmediate = Promise.withResolvers<void>();
			setImmediate(nextImmediate.resolve);
			await nextImmediate.promise;
			// The recovered retry's end goes out while its outcome write is held (the next retry's start must not wait
			// on that write), but the saga is released only after the write: the session is not idle yet.
			expect(idleResolved).toBe(false);
			expect(retryEndEvents.map(({ success, attempt }) => ({ success, attempt }))).toEqual([
				{ success: true, attempt: 1 },
			]);
		} finally {
			resumeRecord.resolve();
			try {
				await completion;
			} finally {
				unsubscribe();
			}
		}

		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: true, attempt: 1 });
	});

	it("marks a recovered retry error, emits it, persists it, and excludes only model-context replay", async () => {
		const { sessionManager, retryEndEvents, requestedKeys } = await runCredentialRecovery();

		expect(new Set(requestedKeys)).toEqual(new Set(["anthropic-key-1", "anthropic-key-2"]));
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: true, attempt: 1 });
		expect(retryEndEvents[0].retryErrors).toHaveLength(1);

		const recoveredEntry = recoveredAssistantEntry(sessionManager);
		const successfulEntry = successfulAssistantEntry(sessionManager, "recovered after credential switch");
		const recoveredEvent = retryEndEvents[0].retryErrors?.[0];
		if (!recoveredEvent) {
			throw new Error("Expected a recovered error payload on auto_retry_end");
		}
		const recoveredMarker = recoveredEntry.message.retryRecovery;
		if (recoveredMarker?.status !== "recovered") {
			throw new Error("Expected recovered marker on superseded assistant message");
		}
		expect(recoveredEvent.entryId).toBe(recoveredEntry.entry.id);
		expect(recoveredEvent.persistenceKey).toBeString();
		expect(recoveredEvent.note).toBe("rate-limited; switched account; retried");
		expect(recoveredEvent.retryRecovery).toEqual(recoveredMarker);
		expect(recoveredEntry.message.stopReason).toBe("error");
		expect(recoveredEntry.message.retryRecovery).toMatchObject({
			kind: "auto-retry",
			status: "recovered",
			attempt: 1,
			recovery: "credential",
			note: "rate-limited; switched account; retried",
			supersededBy: {
				provider: successfulEntry.message.provider,
				model: successfulEntry.message.model,
				timestamp: successfulEntry.message.timestamp,
			},
		});
		expect(Date.parse(recoveredMarker.recoveredAt)).not.toBeNaN();

		const modelContext = sessionManager.buildSessionContext();
		expect(modelContext.messages.map(message => message.role)).toEqual(["user", "assistant"]);
		expect(
			modelContext.messages.some(message => message.role === "assistant" && message.stopReason === "error"),
		).toBe(false);
		expect(modelContext.messages.at(-1)).toMatchObject({
			role: "assistant",
			content: [{ type: "text", text: "recovered after credential switch" }],
		});

		const transcriptContext = sessionManager.buildSessionContext({ transcript: true });
		expect(transcriptContext.messages.map(message => message.role)).toEqual(["user", "assistant", "assistant"]);
		expect(
			transcriptContext.messages.some(
				message => message.role === "assistant" && message.retryRecovery?.status === "recovered",
			),
		).toBe(true);
	});

	it("waits through a local busy overlap before continuing an automatic retry", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) {
			throw new Error("Expected bundled Anthropic test model to exist");
		}
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");

		const mock = createMockModel({
			responses: [
				{ throw: RETRIABLE_SERVER_ERROR },
				{ content: ["recovered after local overlap"], stopReason: "stop" },
			],
		});
		const agent = new Agent({
			getApiKey: requestedModel => `${requestedModel.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});
		const continueAgent = agent.continue.bind(agent);
		let continueCalls = 0;
		const continueSpy = vi.spyOn(agent, "continue").mockImplementation(async signal => {
			continueCalls++;
			if (continueCalls === 1) throw new AgentBusyError();
			await continueAgent(signal);
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 100,
			"retry.maxRetries": 1,
			"retry.modelFallback": false,
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);

		const sessionManager = SessionManager.inMemory();
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
		});
		sessions.push(session);
		mockSchedulerWaitWithClock();
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Recover after a local continuation overlap");
		await session.waitForIdle();

		expect(continueSpy).toHaveBeenCalledTimes(2);
		expect(mock.calls).toHaveLength(2);
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: true, attempt: 1 });
		const last = session.agent.state.messages.at(-1);
		expect(last).toMatchObject({
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "recovered after local overlap" }],
		});
	});

	it("does not issue another provider request when a retry races session abort", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const mock = createMockModel({
			responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["resumed on request"], stopReason: "stop" }],
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: mock.stream,
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 100,
			"retry.maxRetries": 4,
			"retry.modelFallback": false,
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});
		sessions.push(session);
		mockSchedulerWaitWithClock();
		const abortCompleted = Promise.withResolvers<void>();
		const unsubscribeAbort = agent.subscribe(event => {
			if (event.type === "agent_end") {
				void session.abort().then(abortCompleted.resolve, abortCompleted.reject);
			}
		});

		await session.prompt("Stop after the provider failure");
		await abortCompleted.promise;
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		unsubscribeAbort();
		await session.prompt("Resume explicitly after abort");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		expect(agent.state.messages.at(-1)).toMatchObject({
			role: "assistant",
			content: [{ type: "text", text: "resumed on request" }],
		});
	});

	it("collapses exhausted retries into one terminal error naming the spent budget", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) {
			throw new Error("Expected bundled Anthropic test model to exist");
		}
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");

		const mock = createMockModel({
			responses: [{ throw: RETRIABLE_SERVER_ERROR }, { throw: RETRIABLE_SERVER_ERROR }],
		});
		const agent = new Agent({
			getApiKey: requestedModel => `${requestedModel.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: (requestedModel, context, options) => mock.stream(requestedModel, context, options),
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 100,
			"retry.maxRetries": 1,
			"retry.modelFallback": false,
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);

		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
		});
		sessions.push(session);
		mockSchedulerWaitWithClock();
		vi.spyOn(Date, "now").mockReturnValue(1_750_000_000_000);
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Exhaust retry attempts");
		await session.waitForIdle();
		await sessionManager.flush();

		expect(mock.calls).toHaveLength(2);
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: false, attempt: 1 });
		expect(retryEndEvents[0].retryErrors).toHaveLength(1);
		expect(retryEndEvents[0].retryErrors?.[0].retryRecovery).toMatchObject({
			status: "superseded",
			attempt: 1,
		});

		const errors = assistantEntries(sessionManager).filter(candidate => candidate.message.stopReason === "error");
		expect(errors).toHaveLength(2);
		expect(errors[0].message.retryRecovery).toMatchObject({ status: "superseded", attempt: 1 });
		expect(resolveAssistantErrorPresentation(errors[0].message)).toEqual({ kind: "none" });

		const terminalError = errors[1].message;
		const terminalErrorText = terminalError.errorMessage;
		if (!terminalErrorText) {
			throw new Error("Expected an aggregated terminal error message");
		}
		expect(terminalError.retryRecovery).toBeUndefined();
		expect(terminalErrorText).toBe(`Retry budget exhausted after 1 retry: ${RETRIABLE_SERVER_ERROR}`);
		expect(resolveAssistantErrorPresentation(terminalError)).toEqual({
			kind: "full",
			text: terminalErrorText,
			isError: true,
		});

		const visibleErrors = errors
			.map(candidate => resolveAssistantErrorPresentation(candidate.message))
			.filter(presentation => presentation.kind !== "none");
		expect(visibleErrors).toHaveLength(1);
		expect(sessionManager.buildSessionContext().messages.map(message => message.role)).toEqual(["user"]);
	});
	/**
	 * Runs one prompt against a primary model with a single-entry fallback chain,
	 * scripting each provider attempt in order. Returns the model each request
	 * went to and the fallback switches the session announced.
	 */
	async function runFallbackChainRecovery(
		responses: MockResponse[],
		maxRetries = 2,
		models: { primary: Model; fallback: Model } = {
			primary: getBundledModel("anthropic", "claude-sonnet-4-5"),
			fallback: getBundledModel("openai", "gpt-5.5"),
		},
	): Promise<{
		primary: string;
		fallback: string;
		requestedModels: string[];
		fallbackEvents: Array<Extract<AgentSessionEvent, { type: "retry_fallback_applied" }>>;
		sessionManager: SessionManager;
		retryStartDelaysMs: number[];
	}> {
		const { primary: model, fallback: fallbackModel } = models;
		if (!model || !fallbackModel) {
			throw new Error("Expected bundled primary and fallback test models to exist");
		}
		authStorage.keys.setRuntime(model.provider, `${model.provider}-test-key`);
		authStorage.keys.setRuntime(fallbackModel.provider, `${fallbackModel.provider}-test-key`);
		const primary = `${model.provider}/${model.id}`;
		const fallback = `${fallbackModel.provider}/${fallbackModel.id}`;

		const requestedModels: string[] = [];
		const mock = createMockModel({ responses });
		const agent = new Agent({
			getApiKey: requestedModel => modelRegistry.resolver(requestedModel, agent.sessionId),
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (requestedModel, context, options) => {
				requestedModels.push(`${requestedModel.provider}/${requestedModel.id}`);
				return mock.stream(requestedModel, context, options);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 100,
			"retry.maxRetries": maxRetries,
			"retry.modelFallback": true,
			"retry.fallbackChains": { default: [fallback] },
		});
		settings.setModelRole("default", primary);

		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
		managers.push(sessionManager);
		const session = new AgentSession({ agent, sessionManager, settings, modelRegistry });
		sessions.push(session);
		mockSchedulerWaitWithClock();
		const fallbackEvents: Array<Extract<AgentSessionEvent, { type: "retry_fallback_applied" }>> = [];
		const retryStartDelaysMs: number[] = [];
		session.subscribe(event => {
			if (event.type === "retry_fallback_applied") fallbackEvents.push(event);
			if (event.type === "auto_retry_start") retryStartDelaysMs.push(event.delayMs);
		});

		await session.prompt("Trigger a socket drop");
		await session.waitForIdle();
		await sessionManager.flush();
		return { primary, fallback, requestedModels, fallbackEvents, sessionManager, retryStartDelaysMs };
	}

	const droppedAfterThinking: MockResponse = {
		content: [{ type: "thinking", thinking: "partial plan for the edit" }],
		stopReason: "error",
		errorMessage: SOCKET_CLOSE_MID_STREAM,
	};

	it("retries a mid-stream socket drop on the same model before consulting the fallback chain", async () => {
		// The transport died after the model had already emitted reasoning, so the
		// failure says nothing about model health: the first attempt stays on the
		// primary instead of switching to the fallback chain.
		const { primary, requestedModels, fallbackEvents, sessionManager } = await runFallbackChainRecovery([
			droppedAfterThinking,
			{ content: ["recovered on the same model"], stopReason: "stop" },
		]);

		expect(requestedModels).toEqual([primary, primary]);
		expect(fallbackEvents).toEqual([]);
		successfulAssistantEntry(sessionManager, "recovered on the same model");
		const errors = assistantEntries(sessionManager).filter(candidate => candidate.message.stopReason === "error");
		expect(errors).toHaveLength(1);
		expect(errors[0].message.retryRecovery).toMatchObject({ recovery: "plain", note: "error; retried" });
	});

	it("keeps a repeated wire failure on the same model for two retries, then consults the fallback chain", async () => {
		// The same-model hold is bounded: a third drop falls through to the chain
		// rather than keep retrying the primary for ever.
		const { primary, fallback, requestedModels, fallbackEvents } = await runFallbackChainRecovery([
			droppedAfterThinking,
			droppedAfterThinking,
			droppedAfterThinking,
			{ content: ["recovered on fallback"], stopReason: "stop" },
		]);

		expect(requestedModels).toEqual([primary, primary, primary, fallback]);
		expect(fallbackEvents).toHaveLength(1);
	});

	it("still consults the fallback chain when no same-model retry is left", async () => {
		// With `retry.maxRetries: 0` the first attempt is already over budget, so the
		// chain is the only recovery: the socket-drop gate must not suppress it.
		const { primary, fallback, requestedModels, fallbackEvents } = await runFallbackChainRecovery(
			[droppedAfterThinking, { content: ["recovered on fallback"], stopReason: "stop" }],
			0,
		);

		expect(requestedModels).toEqual([primary, fallback]);
		expect(fallbackEvents).toHaveLength(1);
	});

	it("keeps the immediate fallback for a wire failure that streamed nothing", async () => {
		// Nothing streamed means the layers below turn recovery have already
		// replayed this request on their own budgets — up to eleven times on the
		// Anthropic route. Holding the chain here would run those loops again,
		// so the first attempt still switches.
		const { primary, fallback, requestedModels, fallbackEvents, sessionManager } = await runFallbackChainRecovery([
			{ stopReason: "error", errorMessage: SOCKET_CLOSE_MID_STREAM },
			{ content: ["recovered on fallback"], stopReason: "stop" },
		]);

		expect(requestedModels).toEqual([primary, fallback]);
		expect(fallbackEvents).toHaveLength(1);
		successfulAssistantEntry(sessionManager, "recovered on fallback");
	});

	it("keeps the immediate fallback for a provider connection error wrapping a wire cause", async () => {
		// `Connection error.` is what the Anthropic client reports once its own
		// ten provider retries are spent; the wire wording rides in on the
		// cause. The chain must not wait behind a request already replayed.
		const { primary, fallback, requestedModels, fallbackEvents } = await runFallbackChainRecovery([
			{ stopReason: "error", errorMessage: PROVIDER_CONNECTION_ERROR },
			{ content: ["recovered on fallback"], stopReason: "stop" },
		]);

		expect(requestedModels).toEqual([primary, fallback]);
		expect(fallbackEvents).toHaveLength(1);
	});

	it("retries a cut chunked transfer on the same model instead of advancing the chain", async () => {
		// A gateway relaying SSE reports its own transfer-encoding diagnostic
		// rather than the runtime's socket wording. Before this was classified
		// the wording matched no transport pattern, so the turn advanced the
		// chain on the first failure instead of replaying a route that works.
		const { primary, requestedModels, fallbackEvents, sessionManager } = await runFallbackChainRecovery([
			{
				content: [{ type: "thinking", thinking: "partial plan for the edit" }],
				stopReason: "error",
				errorMessage: TRANSFER_ENCODING_CUT,
			},
			{ content: ["recovered on the same model"], stopReason: "stop" },
		]);

		expect(requestedModels).toEqual([primary, primary]);
		expect(fallbackEvents).toEqual([]);
		successfulAssistantEntry(sessionManager, "recovered on the same model");
	});

	it("advances the fallback chain at once for a timeout that streamed reasoning", async () => {
		// A held replay of a timeout costs a whole first-event window each, so
		// the timeout exclusion must hold even where every other condition of
		// the hold is met.
		const { primary, fallback, requestedModels, fallbackEvents } = await runFallbackChainRecovery([
			{
				content: [{ type: "thinking", thinking: "partial plan for the edit" }],
				stopReason: "error",
				errorMessage: ENVOY_CONNECTION_TIMEOUT,
			},
			{ content: ["recovered on fallback"], stopReason: "stop" },
		]);

		expect(requestedModels).toEqual([primary, fallback]);
		expect(fallbackEvents).toHaveLength(1);
	});

	it("waits a full-jitter backoff on a held retry, not the narrow band", async () => {
		// With `Math.random()` pinned at 0, full jitter is 0ms while the usual
		// 0.75-1.0 band is the whole capped delay. A fleet cut together must be
		// able to land anywhere in the window, not only in its last quarter.
		vi.spyOn(Math, "random").mockReturnValue(0);
		const { requestedModels, primary, retryStartDelaysMs } = await runFallbackChainRecovery([
			droppedAfterThinking,
			{ content: ["recovered on the same model"], stopReason: "stop" },
		]);

		expect(requestedModels).toEqual([primary, primary]);
		expect(retryStartDelaysMs).toEqual([0]);
	});

	it("advances the fallback chain at once for an account-policy denial worded as a wire failure", async () => {
		// The denial is account-scoped and reproduces on replay; another
		// credential or another model is the recovery, not a third try here.
		const { primary, fallback, requestedModels, fallbackEvents } = await runFallbackChainRecovery([
			{
				content: [{ type: "thinking", thinking: "partial plan for the edit" }],
				stopReason: "error",
				errorMessage: "permission_error: socket is closed",
			},
			{ content: ["recovered on fallback"], stopReason: "stop" },
		]);

		expect(requestedModels).toEqual([primary, fallback]);
		expect(fallbackEvents).toHaveLength(1);
	});

	it("retries a refusal worded as a wire failure as a refusal: at once on the same model, then the walk", async () => {
		// A refusal takes the refusal path however the stream then died: its two
		// same-model retries go at once, not after the wire-failure hold's jittered
		// backoff (non-zero with `Math.random()` pinned at 0.5), and then the walk.
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		const refusal: MockResponse = {
			content: [{ type: "thinking", thinking: "partial plan for the edit" }],
			stopReason: "error",
			stopDetails: { type: "refusal" },
			errorMessage: "socket is closed",
		};
		const { primary, fallback, requestedModels, fallbackEvents, retryStartDelaysMs } = await runFallbackChainRecovery(
			[refusal, refusal, refusal, { content: ["recovered on fallback"], stopReason: "stop" }],
		);

		expect(requestedModels).toEqual([primary, primary, primary, fallback]);
		expect(fallbackEvents).toHaveLength(1);
		expect(retryStartDelaysMs).toEqual([0, 0, 0]);
	});

	it("retries a cut that streamed nothing when no provider loop would have replayed it", async () => {
		// `premature close` matches no transient transport pattern, so every
		// provider loop declined it and this is its first and only request.
		const { primary, requestedModels, fallbackEvents } = await runFallbackChainRecovery([
			{ stopReason: "error", errorMessage: "premature close" },
			{ content: ["recovered on the same model"], stopReason: "stop" },
		]);

		expect(requestedModels).toEqual([primary, primary]);
		expect(fallbackEvents).toEqual([]);
	});

	it("keeps the immediate fallback for a provider failure event its own loop retries", async () => {
		// Codex decides its replay from the event's code, not the prose, and
		// retries up to five times while nothing has streamed; holding the chain
		// on the wording would run that loop again.
		const { primary, fallback, requestedModels, fallbackEvents } = await runFallbackChainRecovery([
			{ stopReason: "error", errorMessage: "Codex error event: upstream closed the connection (code=model_error)" },
			{ content: ["recovered on fallback"], stopReason: "stop" },
		]);

		expect(requestedModels).toEqual([primary, fallback]);
		expect(fallbackEvents).toHaveLength(1);
	});

	it.each([
		["a gateway 5xx raised before any model output", GATEWAY_KEY_LOOKUP_500],
		["a rate limit", RATE_LIMIT_429],
		["an overload", OVERLOADED_529],
		["a statusless throttle reported as the wire died", THROTTLE_WITH_WIRE_WORDING],
	])("advances the fallback chain on the first failure for %s", async (_label, errorMessage) => {
		// The first three carry a status, so the transport retry and the
		// provider's pre-output retry have already replayed the same model many
		// times. The fourth carries none, but names a cap the replay re-hits
		// while a chain entry may sit under a different one. None may hold the
		// chain.
		const { primary, fallback, requestedModels, fallbackEvents } = await runFallbackChainRecovery([
			{ stopReason: "error", errorMessage },
			{ content: ["recovered on fallback"], stopReason: "stop" },
		]);

		expect(requestedModels).toEqual([primary, fallback]);
		expect(fallbackEvents).toHaveLength(1);
	});

	it("ends on the retry budget when the wire keeps failing past the chain", async () => {
		// The hold delays the chain, it does not replace the budget: once the
		// chain entry fails the same way the turn must terminate, not loop.
		const { primary, fallback, requestedModels } = await runFallbackChainRecovery(
			[
				droppedAfterThinking,
				droppedAfterThinking,
				droppedAfterThinking,
				droppedAfterThinking,
				droppedAfterThinking,
				droppedAfterThinking,
				droppedAfterThinking,
				droppedAfterThinking,
			],
			2,
		);

		// Three tries on the primary, the chain's one entry, its own held retry,
		// then the spent budget ends the turn — eight scripted failures, five requests.
		expect(requestedModels).toEqual([primary, primary, primary, fallback, fallback]);
	});

	const codexModels = {
		primary: getBundledModel("openai-codex", "gpt-6-astra"),
		fallback: getBundledModel("openai-codex", "gpt-6.1-sol"),
	};
	const steerRejectedAfterThinking: MockResponse = {
		content: [{ type: "thinking", thinking: "planning the next tool call" }],
		stopReason: "error",
		errorMessage: CODEX_STEER_REJECTION,
	};

	it("retries a Codex steering rejection on the same model instead of consulting the fallback chain", async () => {
		// Codex dropped the response because omp steered it mid-stream, after
		// reasoning had streamed. The provider already stopped steering the
		// session, so the primary replays cleanly; switching models fixes nothing.
		const { primary, requestedModels, fallbackEvents, sessionManager } = await runFallbackChainRecovery(
			[steerRejectedAfterThinking, { content: ["recovered on the same model"], stopReason: "stop" }],
			2,
			codexModels,
		);

		expect(requestedModels).toEqual([primary, primary]);
		expect(fallbackEvents).toEqual([]);
		successfulAssistantEntry(sessionManager, "recovered on the same model");
		const errors = assistantEntries(sessionManager).filter(candidate => candidate.message.stopReason === "error");
		expect(errors).toHaveLength(1);
		expect(errors[0].message.retryRecovery).toMatchObject({ recovery: "plain" });
	});

	it("still consults the fallback chain for a Codex steering rejection when no same-model retry is left", async () => {
		// With `retry.maxRetries: 0` the chain is the only recovery left.
		const { primary, fallback, requestedModels, fallbackEvents } = await runFallbackChainRecovery(
			[steerRejectedAfterThinking, { content: ["recovered on fallback"], stopReason: "stop" }],
			0,
			codexModels,
		);

		expect(requestedModels).toEqual([primary, fallback]);
		expect(fallbackEvents).toHaveLength(1);
	});

	it("maps assistant error presentation for recovered, unrecovered, and silent abort turns", () => {
		const recoveredCases: Array<{
			name: string;
			recovery: AssistantRetryRecovery["recovery"];
			note: string;
		}> = [
			{ name: "credential", recovery: "credential", note: "rate-limited; switched account; retried" },
			{ name: "model", recovery: "model", note: "rate-limited; switched model; retried" },
			{ name: "wait", recovery: "wait", note: "rate-limited; waited; retried" },
			{ name: "plain", recovery: "plain", note: "error; retried" },
		];

		for (const testCase of recoveredCases) {
			expect(
				resolveAssistantErrorPresentation(
					assistantMessage({
						stopReason: "error",
						errorMessage: `${testCase.name} retry was superseded`,
						retryRecovery: retryRecovery(testCase.recovery, testCase.note),
					}),
				),
			).toEqual({ kind: "compact-recovered", text: testCase.note, isError: false });
		}

		expect(
			resolveAssistantErrorPresentation(
				assistantMessage({ stopReason: "error", errorMessage: "503 service unavailable" }),
			),
		).toEqual({ kind: "full", text: "503 service unavailable", isError: true });
		expect(
			resolveAssistantErrorPresentation(
				assistantMessage({ stopReason: "aborted", errorMessage: SILENT_ABORT_MARKER }),
			),
		).toEqual({ kind: "none" });
	});

	it("keeps recovered markers durable across session reload and still excludes them from model context", async () => {
		const { sessionManager } = await runCredentialRecovery();
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) {
			throw new Error("Expected recovery run to persist a session file");
		}

		const reloadedManager = await SessionManager.open(sessionFile, path.join(tempDir.path(), "sessions"), undefined, {
			suppressBreadcrumb: true,
		});
		managers.push(reloadedManager);
		const recoveredEntry = recoveredAssistantEntry(reloadedManager);
		expect(recoveredEntry.message.retryRecovery).toMatchObject({
			kind: "auto-retry",
			status: "recovered",
			recovery: "credential",
			note: "rate-limited; switched account; retried",
		});

		const modelContext = reloadedManager.buildSessionContext();
		expect(modelContext.messages.map(message => message.role)).toEqual(["user", "assistant"]);
		expect(
			modelContext.messages.some(message => message.role === "assistant" && message.stopReason === "error"),
		).toBe(false);
		expect(modelContext.messages.at(-1)).toMatchObject({
			role: "assistant",
			content: [{ type: "text", text: "recovered after credential switch" }],
		});
	});

	/** Waits until `condition` holds, polling each millisecond. */
	async function until(condition: () => boolean, label: string): Promise<void> {
		await withTimeout(
			(async () => {
				while (!condition()) await Bun.sleep(1);
			})(),
			10_000,
			label,
		);
	}

	const carries = (messages: readonly AgentMessage[], text: string): boolean =>
		JSON.stringify(messages).includes(text);

	type RetryAfterTool = {
		/** Whether the reply that called the tool ends its handling before (`in-order`) or after the 429 armed a retry. */
		bookkeeping: "in-order" | "delayed";
		/**
		 * What becomes of the retry the 429 armed. `refused by the usage check`: the usage check before its run refuses
		 * it under the `fail-closed` reserve policy. `refused in its run`: its run ends on the reply a refused call ends
		 * with (`Usage preflight blocked: …`, which the test model returns as that reply).
		 */
		retry:
			| "answers"
			| "fails too"
			| "cannot start"
			| "no route"
			| "skipped"
			| "refused by the usage check"
			| "refused in its run"
			| "setup throws before send"
			| "stopped before send";
		structured?: boolean;
		/** The stop reason of the reply that calls the tool: some providers end such a reply with `stop`. */
		toolReplyStop?: "toolUse" | "stop";
		/**
		 * What the 429 follows: the task's reply that calls a tool (the default); the task's reply a stream rule aborted
		 * after text, whose yield reminder is the request that gets the 429 (structured mode); or an earlier task's plain
		 * answer or aborted reply the transcript ends in, the task's first request getting the 429.
		 */
		before?: "tool call" | "aborted reply" | "earlier answer" | "earlier aborted reply";
		/** The reply to the request after the 429's, in place of the retry's answer. */
		retryReply?: MockResponse;
		/** Runs in the executor's wait for the session once the retry ended, before the result is read. */
		beforeResultRead?: (session: AgentSession) => Promise<void>;
	};

	/** Numbers each run's subagent id: a run that leaves its id registered refuses no later run. */
	let retryAfterToolRuns = 0;

	/**
	 * The incident: a subagent's reply that called a tool finishes its handling late (an extension's message_end handler
	 * holds it), after the next request failed with a 429 and its retry was armed. The retry's continuation waits until
	 * that late handling is done.
	 */
	async function runRetryAfterTool(run: RetryAfterTool) {
		const id = `RetryAfterTool${++retryAfterToolRuns}`;
		const modelId = "openai/retry-after-tool";
		const mockApiSource = "test/retry-after-tool";
		const answer = "Recovered after the tool.";
		const toolBookkeepingDone = Promise.withResolvers<void>();
		const inputFile = path.join(tempDir.path(), "input.txt");
		await Bun.write(inputFile, "tool input");
		const before = run.before ?? "tool call";
		const opening: MockHandler[] =
			before === "tool call"
				? [
						{
							content: [{ type: "toolCall", name: "read", arguments: { path: inputFile } }],
							usage: { input: 11 },
							...(run.toolReplyStop === "stop" ? { stopReason: "stop" as const } : {}),
						},
					]
				: before === "aborted reply"
					? [{ content: ["Partial work."], stopReason: "aborted", errorMessage: "Stopped by a stream rule." }]
					: [];
		const mock = createMockModel({
			id: "retry-after-tool",
			provider: "openai",
			responses: [
				...opening,
				async () => {
					if (run.bookkeeping === "in-order" && before === "tool call") await toolBookkeepingDone.promise;
					return { throw: RATE_LIMIT_429 };
				},
				run.retryReply ??
					(run.retry === "fails too"
						? { throw: RATE_LIMIT_429 }
						: run.retry === "refused in its run"
							? { content: [], stopReason: "error", errorMessage: USAGE_REFUSED_IN_RUN }
							: { content: [answer] }),
			],
		});
		authStorage.keys.setRuntime("openai", "test-key");
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		vi.spyOn(registry, "getAvailable").mockReturnValue([mock]);

		let session: AgentSession | undefined;
		let finalMessage: AssistantMessage | undefined;
		let toolRuns = 0;
		let retryArmed = false;
		const prompts: string[] = [];
		const retryEnds: AutoRetryEndEvent[] = [];
		const releaseToolMessage = Promise.withResolvers<void>();
		const retryScheduled = Promise.withResolvers<void>();
		const releaseRetry = Promise.withResolvers<void>();
		const observe = authStorage.usage.observe.bind(authStorage.usage);
		vi.spyOn(authStorage.usage, "observe").mockImplementation(sample => {
			observe(sample);
			if (sample.usage.input === 11) toolBookkeepingDone.resolve();
		});
		const wait = scheduler.wait.bind(scheduler);
		vi.spyOn(scheduler, "wait").mockImplementation(async (delay, waitOptions) => {
			if (delay === 1 && retryArmed) {
				retryScheduled.resolve();
				await releaseRetry.promise;
			}
			await wait(delay, waitOptions);
		});
		let rewriting: { mockRestore(): void } | undefined;
		const extension: ExtensionFactory = pi => {
			pi.on("session_start", () => {
				const handle = AgentRegistry.global().get(id)?.session;
				if (!handle) throw new Error("Subagent was not registered during startup");
				const live = localSession(handle);
				session = live;
				if (before === "earlier answer" || before === "earlier aborted reply") {
					// The transcript ends in an earlier task's reply, which no request of this process produced.
					live.agent.appendMessage({ role: "user", content: "An earlier task.", timestamp: Date.now() });
					live.agent.appendMessage(
						before === "earlier answer"
							? assistantMessage({ content: [{ type: "text", text: "Answer to the earlier task." }] })
							: assistantMessage({
									content: [{ type: "text", text: "Partial work." }],
									stopReason: "aborted",
									errorMessage: "Stopped by a stream rule.",
								}),
					);
				}
				const prompt = live.prompt.bind(live);
				vi.spyOn(live, "prompt").mockImplementation((...args: Parameters<AgentSession["prompt"]>) => {
					prompts.push(String(args[0]));
					return prompt(...args);
				});
				const beforeResultRead = run.beforeResultRead;
				if (beforeResultRead) {
					const waitForIdle = live.waitForIdle.bind(live);
					let ran = false;
					vi.spyOn(live, "waitForIdle").mockImplementation(async () => {
						await waitForIdle();
						if (ran || retryEnds.length === 0) return;
						ran = true;
						await beforeResultRead(live);
						await waitForIdle();
					});
				}
				live.subscribe(event => {
					if (event.type === "auto_retry_start") retryArmed = true;
					if (event.type === "auto_retry_end") {
						retryEnds.push(event);
						rewriting?.mockRestore();
					}
					if (
						event.type === "message_end" &&
						event.message.role === "assistant" &&
						event.message.stopReason === "stop" &&
						!event.message.content.some(block => block.type === "toolCall")
					) {
						finalMessage = event.message;
					}
					if (event.type === "tool_execution_end" && event.toolName === "read") {
						expect(event.isError).toBe(false);
						toolRuns++;
					}
				});
			});
			pi.on("message_end", async ({ message }) => {
				if (
					run.bookkeeping === "delayed" &&
					message.role === "assistant" &&
					message.content.some(block => block.type === "toolCall")
				) {
					await releaseToolMessage.promise;
				}
			});
		};
		registerMockApi(mockApiSource);
		const running = runSubprocess({
			cwd: tempDir.path(),
			artifactsDir: tempDir.path(),
			agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
			task: "Read the file, then report back.",
			index: 0,
			id,
			modelOverride: modelId,
			structured: run.structured === true,
			keepAlive: false,
			authStorage,
			modelRegistry: registry,
			preloadedPreparedExtensions: [
				{ path: "<inline-0>", scope: "inline", resolvedPath: "<inline-0>", factory: extension, error: null },
			],
			settings: Settings.isolated({
				"async.enabled": false,
				"compaction.enabled": false,
				"retry.enabled": true,
				"retry.modelFallback": false,
				"retry.usageAwareFallback": run.retry === "refused by the usage check",
				"retry.usageReservePolicy": "fail-closed",
				"retry.baseDelayMs": 25,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": 1,
				"todo.enabled": false,
				"advisor.enabled": false,
				modelRoles: { default: modelId },
			}),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		try {
			await Promise.race([
				retryScheduled.promise,
				running.then(result => {
					throw new Error(`Subagent settled before the retry was scheduled: ${result.stderr}`);
				}),
			]);
			expect(mock.calls).toHaveLength(before === "tool call" || before === "aborted reply" ? 2 : 1);
			expect(toolRuns).toBe(before === "tool call" ? 1 : 0);
			if (!session) throw new Error("Expected the live subagent session");
			if (run.retry === "cannot start") {
				// The only retry cannot start a provider request: a local failure, not a second provider error.
				vi.spyOn(session.agent, "continue").mockRejectedValueOnce(new Error("Unable to start a retry locally"));
			}
			if (run.retry === "no route") {
				// The only route cools past the wait bound before the retry's run chooses its route.
				registry.suppressSelector(modelId, Date.now() + 60 * 60_000, "usage: the test's hour");
			}
			if (run.retry === "refused by the usage check") {
				// The usage check before the retry's run finds the only route at its reserve.
				vi.spyOn(authStorage.health, "model").mockResolvedValueOnce({ state: "reserve", accounts: [] });
			}
			if (run.retry === "setup throws before send" || run.retry === "stopped before send") {
				// The retry's own run ends before it sends anything: its model call's setup throws, or the run is stopped there.
				const live = session;
				live.agent.addBeforeModelCall(() => {
					if (run.retry === "setup throws before send") throw new Error(RETRY_SETUP_FAILED);
					live.agent.abort(new Error(RETRY_STOPPED));
				});
			}
			if (run.retry === "skipped") {
				// The session is rewriting its history when the retry's continuation comes due, so it skips it. Bun's
				// spyOn takes no accessor, so the getter is replaced and put back.
				const prototype = SessionMaintenance.prototype;
				const original = Object.getOwnPropertyDescriptor(prototype, "isRewritingHistory");
				if (!original) throw new Error("Expected SessionMaintenance.isRewritingHistory");
				Object.defineProperty(prototype, "isRewritingHistory", { configurable: true, get: () => true });
				rewriting = {
					mockRestore: () => Object.defineProperty(prototype, "isRewritingHistory", original),
				};
			}
			releaseToolMessage.resolve();
			if (before === "tool call") await toolBookkeepingDone.promise;
			releaseRetry.resolve();
			const result = await withTimeout(running, 30_000, "The subagent did not finish");
			return {
				result,
				calls: mock.calls,
				retryEnds,
				toolRuns,
				finalMessage,
				answer,
				routeStop: session.lastRouteStop,
				reminders: prompts.length - 1,
				failure: session.unresolvedRetryFailure,
			};
		} finally {
			releaseToolMessage.resolve();
			releaseRetry.resolve();
			rewriting?.mockRestore();
			try {
				await withTimeout(running, 30_000, "The subagent did not finish");
			} catch {
				// A run that never finishes fails its test above; the next test must not wait on it.
			} finally {
				unregisterCustomApis(mockApiSource);
				authStorage.keys.removeRuntime("openai");
			}
		}
	}

	it.each(["in-order", "delayed"] as const)("recovers after a tool and a 429 (%s bookkeeping)", async bookkeeping => {
		const { result, calls, retryEnds, toolRuns, finalMessage, answer } = await runRetryAfterTool({
			bookkeeping,
			retry: "answers",
		});
		expect({
			calls: calls.length,
			toolRuns,
			exitCode: result.exitCode,
			output: result.output,
			retriedRequestCarriesTheError: calls[2]?.context.messages.some(
				msg => msg.role === "assistant" && msg.stopReason === "error",
			),
			retryEnds: retryEnds.map(({ success, attempt }) => ({ success, attempt })),
		}).toEqual({
			calls: 3,
			toolRuns: 1,
			exitCode: 0,
			output: answer,
			retriedRequestCarriesTheError: false,
			retryEnds: [{ success: true, attempt: 1 }],
		});
		expect(retryEnds[0]?.retryErrors?.[0]?.retryRecovery).toMatchObject({
			status: "recovered",
			attempt: 1,
			supersededBy: { provider: "openai", model: "retry-after-tool", timestamp: finalMessage?.timestamp },
		});
	});

	it("reports the attributed 429 when the retry after delayed tool bookkeeping fails too", async () => {
		const { result, calls, toolRuns } = await runRetryAfterTool({ bookkeeping: "delayed", retry: "fails too" });
		expect({ calls: calls.length, toolRuns, exitCode: result.exitCode }).toEqual({
			calls: 3,
			toolRuns: 1,
			exitCode: 1,
		});
		expect(result.stderr).toStartWith("[openai/retry-after-tool] ");
		expect(result.stderr).toContain(RATE_LIMIT_429);
		expect(result.error).toBe(result.stderr);
	});

	it.each([
		{ bookkeeping: "delayed", structured: false, toolReplyStop: "toolUse" },
		{ bookkeeping: "delayed", structured: true, toolReplyStop: "toolUse" },
		{ bookkeeping: "delayed", structured: false, toolReplyStop: "stop" },
		{ bookkeeping: "delayed", structured: true, toolReplyStop: "stop" },
		{ bookkeeping: "in-order", structured: false, toolReplyStop: "toolUse" },
		{ bookkeeping: "in-order", structured: true, toolReplyStop: "toolUse" },
	] as const)(
		"reports the attributed 429 and why no route could take its retry ($bookkeeping bookkeeping, structured: $structured, tool reply stops on $toolReplyStop)",
		async ({ bookkeeping, structured, toolReplyStop }) => {
			const { result, calls, toolRuns, retryEnds, routeStop, reminders } = await runRetryAfterTool({
				bookkeeping,
				retry: "no route",
				structured,
				toolReplyStop,
			});
			expect({
				calls: calls.length,
				toolRuns,
				reminders,
				exitCode: result.exitCode,
				retryEnds: retryEnds.map(({ success, attempt }) => ({ success, attempt })),
				routeStop: routeStop && { code: routeStop.code, route: routeStop.route },
				stderr: result.stderr,
				errorIsStderr: result.error === result.stderr,
			}).toEqual({
				calls: 2,
				toolRuns: 1,
				reminders: 0,
				exitCode: 1,
				retryEnds: [{ success: false, attempt: 1 }],
				routeStop: { code: "model_cooldown", route: "openai/retry-after-tool" },
				stderr: `[openai/retry-after-tool] ${RATE_LIMIT_429}\n${routeStop?.reason}`,
				errorIsStderr: true,
			});
		},
	);

	it.each([
		{ structured: false, toolReplyStop: "toolUse" },
		{ structured: true, toolReplyStop: "toolUse" },
		{ structured: false, toolReplyStop: "stop" },
		{ structured: true, toolReplyStop: "stop" },
	] as const)(
		"reports the attributed 429 when the retry after delayed tool bookkeeping cannot start (structured: $structured, tool reply stops on $toolReplyStop)",
		async ({ structured, toolReplyStop }) => {
			const { result, calls, toolRuns, reminders } = await runRetryAfterTool({
				bookkeeping: "delayed",
				retry: "cannot start",
				structured,
				toolReplyStop,
			});
			// The retained outcome holds the provider error and why its retry could not run (the local refusal).
			const [providerLine, reasonLine, ...rest] = result.stderr.split("\n");
			expect({
				calls: calls.length,
				toolRuns,
				reminders,
				exitCode: result.exitCode,
				providerLine,
				reasonIsTheLocalRefusal:
					reasonLine?.startsWith("Retry continuation failed locally: Unable to start a retry locally") === true,
				rest,
				errorIsStderr: result.error === result.stderr,
			}).toEqual({
				calls: 2,
				toolRuns: 1,
				reminders: 0,
				exitCode: 1,
				providerLine: `[openai/retry-after-tool] ${RATE_LIMIT_429}`,
				reasonIsTheLocalRefusal: true,
				rest: [],
				errorIsStderr: true,
			});
		},
	);

	it("keeps the task's 429 and its route stop through a new prompt before the result is read", async () => {
		// A prompt the session opens after the retry ended (a compaction's continuation does the same) resets the
		// per-prompt recovery state; the task's unresolved error and why no route took its retry survive it.
		const { result, calls, routeStop } = await runRetryAfterTool({
			bookkeeping: "delayed",
			retry: "no route",
			beforeResultRead: async live => {
				await live.prompt("A prompt the task opens after its retry.").catch(() => {});
			},
		});
		expect({ calls: calls.length, exitCode: result.exitCode, stderr: result.stderr }).toEqual({
			calls: 2,
			exitCode: 1,
			stderr: `[openai/retry-after-tool] ${RATE_LIMIT_429}\n${routeStop?.reason}`,
		});
	});

	/**
	 * A session whose run ends can be held as they begin, before they read their reply (`GoalRuntime.onAgentEnd` is the
	 * first wait of every end's maintenance), whose settled ends are observed through their extension notification
	 * (the session holds its own `agent_end` frame back while a prompt is open), and whose retry continuation can be
	 * held. `continueTask` makes a second request of the first prompt's own task while that prompt is still open: a
	 * synthetic follow-up, taken by a session-owned continuation that starts no task and resets nothing.
	 *
	 * Its stream function reports each request's dispatch to the loop's hold before the model answers, as a transport
	 * does once it put the request on the wire (`reportsDispatch` false for a call: a request refused before it left).
	 * `holdContinuation(n)` holds the n-th retry continuation at the delay it is scheduled with (counted from 0 once a
	 * retry was announced), before it claims any run. `holdEndDone(n)` holds the n-th run end's completion after its
	 * maintenance routine returned (the computer-control revocation every end awaits beside it), so a run end can be
	 * kept unfinished after its decision. `when` resolves once its test holds, re-checked on every session event,
	 * settled end, model call and held wait.
	 */
	function createEndHoldingSession(
		responses: MockHandler[],
		heldEnds: readonly number[],
		/** `deadline`: the agent's deadline, past which a run that has not sent its first request ends with no reply. */
		agentOptions: { deadline?: number; maxRetries?: number; reportsDispatch?: (call: number) => boolean } = {},
	) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const mock = createMockModel({ responses });
		const waiters: Array<{ test: () => boolean; resolve: () => void }> = [];
		const recheck = () => {
			for (const waiter of [...waiters]) {
				if (!waiter.test()) continue;
				waiters.splice(waiters.indexOf(waiter), 1);
				waiter.resolve();
			}
		};
		const when = (test: () => boolean, label: string, timeoutMs = 10_000): Promise<void> => {
			if (test()) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			waiters.push({ test, resolve });
			return withTimeout(promise, timeoutMs, label);
		};
		const agent = new Agent({
			getApiKey: requestedModel => modelRegistry.resolver(requestedModel, agent.sessionId),
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			// As a transport does: the request goes out past the loop's hold, which hears of it, before the model answers.
			streamFn: (requestedModel, context, options?: SimpleStreamOptions) => {
				if (agentOptions.reportsDispatch?.(mock.calls.length) !== false) {
					(options?.beforeDispatch as DispatchHold | undefined)?.onDispatch?.();
				}
				const stream = mock.stream(requestedModel, context, options);
				recheck();
				return stream;
			},
			...(agentOptions.deadline !== undefined ? { deadline: agentOptions.deadline } : {}),
		});
		const settledEnds: AgentMessage[][] = [];
		const settledEndWillContinue: Array<boolean | undefined> = [];
		const settledEndListeners: Array<(messages: AgentMessage[]) => void> = [];
		const extensionRunner = {
			hasHandlers: (type: string) => type === "agent_end",
			emit: async (event: { type: string; messages?: AgentMessage[]; willContinue?: boolean }) => {
				if (event.type === "agent_end" && event.messages) {
					for (const listener of settledEndListeners) listener(event.messages);
					settledEnds.push(event.messages);
					settledEndWillContinue.push(event.willContinue);
					recheck();
				}
				return undefined;
			},
			emitBeforeAgentStart: async () => undefined,
		};
		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": true,
				"retry.baseDelayMs": 25,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": agentOptions.maxRetries ?? 1,
				"retry.modelFallback": false,
				"features.unexpectedStopDetection": "none",
			}),
			modelRegistry,
			extensionRunner: extensionRunner as never,
		});
		sessions.push(session);
		const retryEvents: string[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryEvents.push(`start ${event.attempt}`);
			if (event.type === "auto_retry_end") {
				retryEvents.push(`end ${event.attempt}: ${event.success ? "success" : event.finalError}`);
			}
			recheck();
		});
		const ends = heldEnds.map(() => ({
			held: Promise.withResolvers<void>(),
			release: Promise.withResolvers<void>(),
		}));
		let endCount = 0;
		/** Run ends whose goal accounting throws, by the order their maintenance began in. */
		const endFailures = new Map<number, Error>();
		const onAgentEnd = GoalRuntime.prototype.onAgentEnd;
		vi.spyOn(GoalRuntime.prototype, "onAgentEnd").mockImplementation(async function (
			this: GoalRuntime,
			...args: Parameters<GoalRuntime["onAgentEnd"]>
		) {
			const index = endCount++;
			const end = ends[heldEnds.indexOf(index)];
			if (end) {
				end.held.resolve();
				recheck();
				await end.release.promise;
			}
			const failure = endFailures.get(index);
			if (failure) throw failure;
			return onAgentEnd.apply(this, args);
		});
		type Hold = { held: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> };
		const newHold = (): Hold => ({ held: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() });
		const retryContinuation = {
			hold: false,
			held: Promise.withResolvers<void>(),
			release: Promise.withResolvers<void>(),
		};
		const continuationHolds = new Map<number, Hold>();
		/** Retry continuations whose scheduled delay rejects, with no abort, by the order they were scheduled in. */
		const continuationFailures = new Map<number, Error>();
		let continuationWaits = 0;
		const wait = scheduler.wait.bind(scheduler);
		vi.spyOn(scheduler, "wait").mockImplementation(async (delay, waitOptions) => {
			if (delay === 1 && retryEvents.length > 0) {
				const index = continuationWaits++;
				const hold = continuationHolds.get(index);
				if (hold) {
					hold.held.resolve();
					recheck();
					await hold.release.promise;
				} else if (retryContinuation.hold) {
					retryContinuation.held.resolve();
					recheck();
					await retryContinuation.release.promise;
				}
				const failure = continuationFailures.get(index);
				if (failure) throw failure;
			}
			await wait(delay, waitOptions);
		});
		const endDoneHolds = new Map<number, Hold>();
		let runEnds = 0;
		const revoke = computerSupervisor.revokeComputerControlForOwner;
		vi.spyOn(computerSupervisor, "revokeComputerControlForOwner").mockImplementation(async ownerId => {
			const hold = endDoneHolds.get(runEnds++);
			await revoke(ownerId);
			if (hold) {
				hold.held.resolve();
				recheck();
				await hold.release.promise;
			}
		});
		const continueTask = async (text: string): Promise<void> => {
			await session.agent.waitForIdle();
			await session.followUp(text, undefined, { synthetic: true });
			session.resumeAfterAskReanswer();
		};
		const holdAt = (holds: Map<number, Hold>, index: number): Hold => {
			const hold = holds.get(index) ?? newHold();
			holds.set(index, hold);
			return hold;
		};
		return {
			session,
			sessionManager,
			mock,
			deadline: agentOptions.deadline,
			retryEvents,
			ends,
			retryContinuation,
			holdContinuation: (index: number) => holdAt(continuationHolds, index),
			holdEndDone: (index: number) => holdAt(endDoneHolds, index),
			failEnd: (index: number, message: string) => endFailures.set(index, new Error(message)),
			failContinuationDelay: (index: number, message: string) => continuationFailures.set(index, new Error(message)),
			releaseAll: () => {
				for (const end of ends) end.release.resolve();
				retryContinuation.release.resolve();
				for (const hold of [...continuationHolds.values(), ...endDoneHolds.values()]) hold.release.resolve();
			},
			continueTask,
			settledEnds,
			settledEndWillContinue,
			onSettledEnd: (listener: (messages: AgentMessage[]) => void) => settledEndListeners.push(listener),
			when,
		};
	}

	/**
	 * How a held model-call gate ends: it lets the request go out, the run is stopped there, or the gate throws (a setup
	 * error no retry takes, or a retryable 503 or 529 raised before anything is sent).
	 */
	type GateExit = "send" | "stop" | "throw" | "throw retryable" | "throw overloaded";

	/** A model call held in its gate ({@link holdNextModelCall}). */
	interface HeldModelCall {
		/** Resolves once the call reached the gate. */
		readonly entered: Promise<void>;
		/** Whether the gate still waits for the next call. */
		readonly armed: boolean;
		/** Ends the gate the way `how` says. */
		open(how: GateExit): void;
	}

	/**
	 * Holds the next model call of `session`'s agent in its gate, after the run started and before its request goes out:
	 * a live run that has sent nothing. `open` ends the gate one way; later calls pass.
	 */
	function holdNextModelCall(session: AgentSession): HeldModelCall {
		const entered = Promise.withResolvers<void>();
		const exit = Promise.withResolvers<GateExit>();
		let armed = true;
		session.agent.addBeforeModelCall(async () => {
			if (!armed) return;
			armed = false;
			entered.resolve();
			const how = await exit.promise;
			if (how === "throw") throw new Error(RETRY_SETUP_FAILED);
			if (how === "throw retryable") throw new Error(RETRIABLE_SERVER_ERROR);
			if (how === "throw overloaded") throw new Error(OVERLOADED_529);
			if (how === "stop") session.agent.abort(new Error(RETRY_STOPPED));
		});
		return {
			entered: entered.promise,
			get armed() {
				return armed;
			},
			open: (how: GateExit) => exit.resolve(how),
		};
	}

	/** Whether `events` form retry sequences of one or more starts and one end, each end on its last start's attempt. */
	function formsRetrySequences(events: readonly string[]): boolean {
		let open: string | undefined;
		for (const event of events) {
			const start = /^start (\d+)$/.exec(event);
			if (start) {
				open = start[1];
				continue;
			}
			const end = /^end (\d+): /.exec(event);
			if (!end || open === undefined || end[1] !== open) return false;
			open = undefined;
		}
		return open === undefined;
	}

	/** Where the older failure's end is when the newer request goes out, fails, or arms the retry. */
	const OLDER_FAILURE_END_CASES = [
		"while the newer request is in flight",
		"after the newer failure arrived",
		"from usage accounting",
	] as const;

	it.each([...OLDER_FAILURE_END_CASES])(
		"lets only the newer request's failure decide the task's retry when the older failure's end goes on %s",
		async when => {
			const newerRequestSent = Promise.withResolvers<void>();
			const answerNewerRequest = Promise.withResolvers<void>();
			const held = createEndHoldingSession(
				[
					{ throw: RETRIABLE_SERVER_ERROR },
					async () => {
						newerRequestSent.resolve();
						await answerNewerRequest.promise;
						return { throw: RETRIABLE_SERVER_ERROR };
					},
					{ content: ["Recovered."] },
				],
				when === "while the newer request is in flight"
					? [0]
					: when === "after the newer failure arrived"
						? [0, 1]
						: [],
			);
			// The older failure's end passed its first awaits and waits in usage accounting, before its retry decision.
			const usageHeld = Promise.withResolvers<void>();
			const releaseUsage = Promise.withResolvers<void>();
			if (when === "from usage accounting") {
				let first = true;
				const recordUsageLimitOutcome = TurnRecovery.prototype.recordUsageLimitOutcome;
				vi.spyOn(TurnRecovery.prototype, "recordUsageLimitOutcome").mockImplementation(async function (
					this: TurnRecovery,
					message: AssistantMessage,
				) {
					if (first && message.stopReason === "error") {
						first = false;
						usageHeld.resolve();
						await releaseUsage.promise;
					}
					return recordUsageLimitOutcome.call(this, message);
				});
			}
			held.retryContinuation.hold = when !== "while the newer request is in flight";
			const olderFailureHeld = when === "from usage accounting" ? usageHeld.promise : held.ends[0]!.held.promise;
			const releaseOlderFailure = () =>
				when === "from usage accounting" ? releaseUsage.resolve() : held.ends[0]!.release.resolve();
			const olderEndSettled = () => held.settledEnds.some(messages => !carries(messages, "Second request."));
			const first = held.session.prompt("First task.");
			try {
				await withTimeout(olderFailureHeld, 10_000, "The older failure's end was not held");
				await held.continueTask("Second request.");
				await withTimeout(newerRequestSent.promise, 10_000, "The newer request was not sent");
				if (when === "while the newer request is in flight") {
					releaseOlderFailure();
					await until(olderEndSettled, "The older failure's end did not settle");
					answerNewerRequest.resolve();
				} else {
					answerNewerRequest.resolve();
					if (when === "after the newer failure arrived") {
						await withTimeout(held.ends[1]!.held.promise, 10_000, "The newer failure's end was not held");
					} else {
						await withTimeout(held.retryContinuation.held.promise, 10_000, "The newer failure armed no retry");
					}
					releaseOlderFailure();
					await until(olderEndSettled, "The older failure's end did not settle");
					held.ends[1]?.release.resolve();
					await until(() => held.settledEnds.length >= 2, "The newer failure's end did not settle");
					held.retryContinuation.release.resolve();
				}
				await until(() => held.retryEvents.length >= 2, "The retry did not end");
			} finally {
				answerNewerRequest.resolve();
				releaseOlderFailure();
				for (const end of held.ends) end.release.resolve();
				held.retryContinuation.release.resolve();
				await first.catch(() => {});
			}
			await held.session.waitForIdle();
			await held.sessionManager.flush();
			const nextRequest = held.mock.calls[2]?.context.messages ?? [];
			const newerInputAt = nextRequest.findIndex(message => carries([message], "Second request."));
			expect({
				calls: held.mock.calls.length,
				retryEvents: held.retryEvents,
				last: held.session.getLastAssistantMessage()?.content,
				// The older failure is not moved after the newer request's input, in the request or the stored transcript.
				newerInputSent: newerInputAt >= 0,
				errorAfterNewerInput: nextRequest
					.slice(newerInputAt + 1)
					.some(message => message.role === "assistant" && message.stopReason === "error"),
				storedErrors: assistantEntries(held.sessionManager)
					.filter(({ message }) => message.stopReason === "error")
					.map(({ message }) => message.retryRecovery?.status ?? "unmarked"),
			}).toEqual({
				calls: 3,
				retryEvents: ["start 1", "end 1: success"],
				last: [{ type: "text", text: "Recovered." }],
				newerInputSent: true,
				errorAfterNewerInput: false,
				storedErrors: ["recovered"],
			});
		},
	);

	it("keeps a newer request's retry open when the end of an older answer settles after it", async () => {
		const held = createEndHoldingSession(
			[{ content: ["First answer."] }, { throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered."] }],
			[0],
		);
		held.retryContinuation.hold = true;
		let retryingAtOlderEnd: boolean | undefined;
		held.onSettledEnd(messages => {
			if (!carries(messages, "Second request.")) retryingAtOlderEnd = held.session.isRetrying;
		});
		const first = held.session.prompt("First task.");
		try {
			await withTimeout(held.ends[0]!.held.promise, 10_000, "The older answer's end was not held");
			await held.continueTask("Second request.");
			await withTimeout(held.retryContinuation.held.promise, 10_000, "The newer failure armed no retry");
			await until(() => held.settledEnds.length >= 1, "The newer failure's end did not settle");
			held.ends[0]!.release.resolve();
			await until(() => retryingAtOlderEnd !== undefined, "The older answer's end did not settle");
			held.retryContinuation.release.resolve();
			await until(() => held.retryEvents.length >= 2, "The retry did not end");
		} finally {
			for (const end of held.ends) end.release.resolve();
			held.retryContinuation.release.resolve();
			await first.catch(() => {});
		}
		await held.session.waitForIdle();
		expect({
			retryingAtOlderEnd,
			calls: held.mock.calls.length,
			retryEvents: held.retryEvents,
			last: held.session.getLastAssistantMessage()?.content,
		}).toEqual({
			retryingAtOlderEnd: true,
			calls: 3,
			retryEvents: ["start 1", "end 1: success"],
			last: [{ type: "text", text: "Recovered." }],
		});
	});

	it("reports the attributed 429 when the session skips the retry's continuation", async () => {
		const { result, calls, retryEnds } = await runRetryAfterTool({ bookkeeping: "delayed", retry: "skipped" });
		expect({
			calls: calls.length,
			exitCode: result.exitCode,
			retryEnds: retryEnds.map(({ success, attempt }) => ({ success, attempt })),
			stderr: result.stderr,
		}).toEqual({
			calls: 2,
			exitCode: 1,
			retryEnds: [{ success: false, attempt: 1 }],
			// The 429, then why its retry could not run: the session skipped the retry's continuation.
			stderr: `[openai/retry-after-tool] ${RATE_LIMIT_429}\nRetry continuation failed locally: Scheduled retry was skipped`,
		});
	});

	it.each([
		{ before: "earlier answer", structured: false },
		{ before: "earlier answer", structured: true },
		{ before: "earlier aborted reply", structured: false },
		{ before: "aborted reply", structured: true },
	] as const)(
		"reports the attributed 429 and why no route could take its retry when the transcript ends in an older reply ($before, structured: $structured)",
		async ({ before, structured }) => {
			const { result, calls, retryEnds, routeStop, reminders } = await runRetryAfterTool({
				bookkeeping: "in-order",
				retry: "no route",
				structured,
				before,
			});
			expect({
				calls: calls.length,
				reminders,
				exitCode: result.exitCode,
				retryEnds: retryEnds.map(({ success, attempt }) => ({ success, attempt })),
				stderr: result.stderr,
				errorIsStderr: result.error === result.stderr,
			}).toEqual({
				// The aborted reply's task gets the 429 on its yield reminder; the others on their first request.
				calls: before === "aborted reply" ? 2 : 1,
				reminders: before === "aborted reply" ? 1 : 0,
				exitCode: 1,
				retryEnds: [{ success: false, attempt: 1 }],
				stderr: `[openai/retry-after-tool] ${RATE_LIMIT_429}\n${routeStop?.reason}`,
				errorIsStderr: true,
			});
		},
	);

	it.each([false, true])(
		"reports the attributed 429 and the usage check's refusal of its retry before the retry's run (structured: %p)",
		async structured => {
			const { result, calls, retryEnds, routeStop, reminders } = await runRetryAfterTool({
				bookkeeping: "in-order",
				retry: "refused by the usage check",
				structured,
			});
			const [providerLine, refusalLine, ...rest] = result.stderr.split("\n");
			expect({
				calls: calls.length,
				reminders,
				exitCode: result.exitCode,
				retryEnds: retryEnds.map(({ success, attempt }) => ({ success, attempt })),
				refusedLocally: retryEnds[0]?.finalError?.includes("reserve policy is fail-closed"),
				// No run carried the refusal: the session's route stop is not where it is read from.
				routeStop,
				providerLine,
				refusalLine,
				rest,
				errorIsStderr: result.error === result.stderr,
			}).toEqual({
				calls: 2,
				reminders: 0,
				exitCode: 1,
				retryEnds: [{ success: false, attempt: 1 }],
				refusedLocally: true,
				routeStop: undefined,
				providerLine: `[openai/retry-after-tool] ${RATE_LIMIT_429}`,
				refusalLine: expect.stringMatching(
					/^Usage preflight blocked: reserve reached for .+; reserve policy is fail-closed\.$/,
				),
				rest: [],
				errorIsStderr: true,
			});
		},
	);

	it.each([false, true])(
		"reports the attributed 429 and the usage refusal that ended its retry's run (structured: %p)",
		async structured => {
			const { result, calls, retryEnds, reminders, failure } = await runRetryAfterTool({
				bookkeeping: "in-order",
				retry: "refused in its run",
				structured,
			});
			expect({
				calls: calls.length,
				reminders,
				exitCode: result.exitCode,
				retryEnds: retryEnds.map(({ success, attempt }) => ({ success, attempt })),
				reason: failure?.reason,
				stderr: result.stderr,
				errorIsStderr: result.error === result.stderr,
			}).toEqual({
				calls: 3,
				reminders: 0,
				exitCode: 1,
				retryEnds: [{ success: false, attempt: 1 }],
				reason: USAGE_REFUSED_IN_RUN,
				stderr: `[openai/retry-after-tool] ${RATE_LIMIT_429}\n${USAGE_REFUSED_IN_RUN}`,
				errorIsStderr: true,
			});
		},
	);

	it("reports a newer terminal reply, not the task's older 429, though a rebuild copied that reply", async () => {
		const { result, calls } = await runRetryAfterTool({
			bookkeeping: "delayed",
			retry: "cannot start",
			retryReply: { throw: INVALID_REQUEST_400 },
			beforeResultRead: async live => {
				await live.prompt("A request after the retry.").catch(() => {});
				// A model-context rebuild hands each failed reply out as a copy of the stored one.
				live.agent.replaceMessages(live.agent.state.messages.map(message => ({ ...message })));
			},
		});
		expect({ calls: calls.length, exitCode: result.exitCode, stderr: result.stderr }).toEqual({
			calls: 3,
			exitCode: 1,
			stderr: `[openai/retry-after-tool] ${INVALID_REQUEST_400}`,
		});
	});

	it("keeps a newer request's retry open when the end of an older aborted reply settles after it", async () => {
		const held = createEndHoldingSession(
			[
				{ content: ["Partial."], stopReason: "aborted", errorMessage: "Stopped by a stream rule." },
				{ throw: RETRIABLE_SERVER_ERROR },
				{ content: ["Recovered."] },
			],
			[0],
		);
		held.retryContinuation.hold = true;
		let retryingAtOlderEnd: boolean | undefined;
		held.onSettledEnd(messages => {
			if (!carries(messages, "Second request.")) retryingAtOlderEnd = held.session.isRetrying;
		});
		const first = held.session.prompt("First task.");
		try {
			await withTimeout(held.ends[0]!.held.promise, 10_000, "The older aborted reply's end was not held");
			await held.continueTask("Second request.");
			await withTimeout(held.retryContinuation.held.promise, 10_000, "The newer failure armed no retry");
			await until(() => held.settledEnds.length >= 1, "The newer failure's end did not settle");
			held.ends[0]!.release.resolve();
			await until(() => retryingAtOlderEnd !== undefined, "The older aborted reply's end did not settle");
			held.retryContinuation.release.resolve();
			await until(() => held.retryEvents.length >= 2, "The retry did not end");
		} finally {
			for (const end of held.ends) end.release.resolve();
			held.retryContinuation.release.resolve();
			await first.catch(() => {});
		}
		await held.session.waitForIdle();
		expect({
			retryingAtOlderEnd,
			calls: held.mock.calls.length,
			retryEvents: held.retryEvents,
			last: held.session.getLastAssistantMessage()?.content,
		}).toEqual({
			retryingAtOlderEnd: true,
			calls: 3,
			retryEvents: ["start 1", "end 1: success"],
			last: [{ type: "text", text: "Recovered." }],
		});
	});

	/**
	 * A retry whose answer finishes its handling late (`onAssistantSettledSuccessfully` held, as an extension's
	 * message_end hook holds it), then a second request of the same task that `successor` answers. Returns once the
	 * successor's failure was decided, with the retry's attempt count read while the answer was held.
	 */
	async function runLateAnswerThenSuccessor(successor: MockResponse, extra: MockResponse[] = []) {
		const held = createEndHoldingSession(
			[{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Retry answer."] }, successor, ...extra],
			[],
		);
		const answerHeld = Promise.withResolvers<void>();
		const releaseAnswer = Promise.withResolvers<void>();
		const settle = TurnRecovery.prototype.onAssistantSettledSuccessfully;
		vi.spyOn(TurnRecovery.prototype, "onAssistantSettledSuccessfully").mockImplementation(async function (
			this: TurnRecovery,
			message: AssistantMessage,
			order?: AgentEventOrder,
		) {
			if (carries([message], "Retry answer.")) {
				answerHeld.resolve();
				await releaseAnswer.promise;
			}
			return settle.call(this, message, order);
		});
		const first = held.session.prompt("First task.");
		let attemptWhileAnswerHeld: number | undefined;
		try {
			await withTimeout(answerHeld.promise, 10_000, "The retry's answer was not held");
			// The answer's message_end arrived: its retry is over before any later request goes out.
			attemptWhileAnswerHeld = held.session.retryAttempt;
			await held.continueTask("Second request.");
			await until(
				() => held.settledEnds.some(messages => carries(messages, "Second request.")),
				"The second request's end did not settle",
			);
			releaseAnswer.resolve();
			await until(
				() =>
					held.retryEvents.filter(event => event.startsWith("end")).length >= (extra.length > 0 ? 2 : 1) ||
					held.retryEvents.some(event => event.startsWith("end") && !event.endsWith("success")),
				"The retries did not end",
			);
		} finally {
			releaseAnswer.resolve();
			await first.catch(() => {});
		}
		await held.session.waitForIdle();
		return { held, attemptWhileAnswerHeld };
	}

	it("closes a retry its late-settling answer recovered before a newer failure of the task begins a retry", async () => {
		const { held, attemptWhileAnswerHeld } = await runLateAnswerThenSuccessor({ throw: RETRIABLE_SERVER_ERROR }, [
			{ content: ["Recovered."] },
		]);
		expect({
			attemptWhileAnswerHeld,
			calls: held.mock.calls.length,
			retryEvents: held.retryEvents,
			last: held.session.getLastAssistantMessage()?.content,
		}).toEqual({
			attemptWhileAnswerHeld: 0,
			calls: 4,
			retryEvents: ["start 1", "end 1: success", "start 1", "end 1: success"],
			last: [{ type: "text", text: "Recovered." }],
		});
	});

	it("closes a retry its late-settling answer recovered as recovered when the next request fails for good", async () => {
		const { held } = await runLateAnswerThenSuccessor({ throw: INVALID_REQUEST_400 });
		expect({
			calls: held.mock.calls.length,
			retryEvents: held.retryEvents,
			last: held.session.getLastAssistantMessage()?.errorMessage,
		}).toEqual({
			calls: 3,
			retryEvents: ["start 1", "end 1: success"],
			last: INVALID_REQUEST_400,
		});
	});

	it("closes a retry its late-settling answer recovered before a cooling-route refusal continues on another route", async () => {
		const { held } = await runLateAnswerThenSuccessor({ throw: COOLING_ROUTE_HOLD }, [{ content: ["Recovered."] }]);
		expect({
			calls: held.mock.calls.length,
			retryEvents: held.retryEvents,
			last: held.session.getLastAssistantMessage()?.content,
		}).toEqual({
			calls: 4,
			retryEvents: ["start 1", "end 1: success", "start 1", "end 1: success"],
			last: [{ type: "text", text: "Recovered." }],
		});
	});

	it("publishes the end of a retry its answer recovered when that answer's own handling throws", async () => {
		const held = createEndHoldingSession([{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered."] }], []);
		const settle = TurnRecovery.prototype.onAssistantSettledSuccessfully;
		vi.spyOn(TurnRecovery.prototype, "onAssistantSettledSuccessfully").mockImplementation(async function (
			this: TurnRecovery,
			message: AssistantMessage,
			order?: AgentEventOrder,
		) {
			if (carries([message], "Recovered.")) throw new Error("A serving notice threw");
			return settle.call(this, message, order);
		});
		const first = held.session.prompt("First task.");
		try {
			await until(() => held.retryEvents.length >= 2, "The retry's end was not published");
		} finally {
			await first.catch(() => {});
		}
		expect({
			calls: held.mock.calls.length,
			retryEvents: held.retryEvents,
			retrying: held.session.isRetrying,
		}).toEqual({ calls: 2, retryEvents: ["start 1", "end 1: success"], retrying: false });
	});

	it("orders a kept retry failure against the newest reply by the runs and requests they come from", async () => {
		const held = createEndHoldingSession([{ content: ["Answer."] }], []);
		await held.session.prompt("First task.");
		await held.session.waitForIdle();
		const reply = held.session.getLastAssistantMessage();
		if (!reply) throw new Error("Expected the task's answer");
		// The answer is the reply to the agent's first request (ordinal 2), which its first run (ordinal 1) began.
		const outranks = (order: AgentEventOrder) =>
			held.session.retryFailureOutranks({
				error: assistantMessage({ stopReason: "error", errorMessage: RETRIABLE_SERVER_ERROR }),
				order,
			});
		expect({
			newerRequest: outranks({ run: 3, ordinal: 4, request: 2 }),
			newerRunBeforeItsRequest: outranks({ run: 3, ordinal: 3 }),
			laterInTheSameRun: outranks({ run: 1, ordinal: 2 }),
			sameRequest: outranks({ run: 1, ordinal: 2, request: 1 }),
			earlierInTheSameRun: outranks({ run: 1, ordinal: 1 }),
			itself: held.session.retryFailureOutranks({ error: reply, order: { run: 1, ordinal: 2, request: 1 } }),
		}).toEqual({
			newerRequest: true,
			newerRunBeforeItsRequest: true,
			laterInTheSameRun: true,
			sameRequest: false,
			earlierInTheSameRun: false,
			itself: true,
		});
	});

	/**
	 * Runs one subagent task on the test model `openai/<name>` and returns its result. The model answers each request with
	 * the next of `responses`, or, given `handler`, by what the request carries. `extraModels` join the model list (a
	 * fallback a chain names); `blockRetry` cools the only route once a retry is armed, before the retry's run chooses its
	 * route, and `unblockRetryRoute`, handed to `onSession` with the live session at startup, clears that cooldown.
	 */
	async function runSubagentTask(task: {
		/** The subagent's id, and its test model's name. */
		id: string;
		name: string;
		responses?: MockHandler[];
		handler?: MockHandler;
		structured: boolean;
		extraModels?: Model[];
		settings?: Parameters<typeof Settings.isolated>[0];
		blockRetry?: boolean;
		onSession?: (
			session: AgentSession,
			retryEnds: readonly AutoRetryEndEvent[],
			unblockRetryRoute: () => void,
		) => void;
	}) {
		const { id } = task;
		const modelId = `openai/${task.name}`;
		const mockApiSource = `test/${task.name}`;
		const mock = createMockModel({
			id: task.name,
			provider: "openai",
			...(task.handler ? { handler: task.handler } : { responses: task.responses ?? [] }),
		});
		authStorage.keys.setRuntime("openai", "test-key");
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		vi.spyOn(registry, "getAvailable").mockReturnValue([mock, ...(task.extraModels ?? [])]);
		let session: AgentSession | undefined;
		let retryArmed = false;
		let blocked = false;
		const retryEnds: AutoRetryEndEvent[] = [];
		const wait = scheduler.wait.bind(scheduler);
		vi.spyOn(scheduler, "wait").mockImplementation(async (delay, waitOptions) => {
			if (task.blockRetry && delay === 1 && retryArmed && !blocked) {
				blocked = true;
				registry.suppressSelector(modelId, Date.now() + 60 * 60_000, "usage: the test's hour");
			}
			await wait(delay, waitOptions);
		});
		const extension: ExtensionFactory = pi => {
			pi.on("session_start", () => {
				const handle = AgentRegistry.global().get(id)?.session;
				if (!handle) throw new Error("Subagent was not registered during startup");
				const live = localSession(handle);
				session = live;
				live.subscribe(event => {
					if (event.type === "auto_retry_start") retryArmed = true;
					if (event.type === "auto_retry_end") retryEnds.push(event);
				});
				task.onSession?.(live, retryEnds, () => registry.clearSuppressedSelectors());
			});
		};
		registerMockApi(mockApiSource);
		try {
			const result = await withTimeout(
				runSubprocess({
					cwd: tempDir.path(),
					artifactsDir: tempDir.path(),
					agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
					task: "Report back.",
					index: 0,
					id,
					modelOverride: modelId,
					structured: task.structured,
					keepAlive: false,
					authStorage,
					modelRegistry: registry,
					preloadedPreparedExtensions: [
						{ path: "<inline-0>", scope: "inline", resolvedPath: "<inline-0>", factory: extension, error: null },
					],
					settings: Settings.isolated({
						"async.enabled": false,
						"compaction.enabled": false,
						"retry.enabled": true,
						"retry.modelFallback": false,
						"retry.usageAwareFallback": false,
						"retry.baseDelayMs": 25,
						"retry.maxDelayMs": 100,
						"retry.maxRetries": 1,
						"todo.enabled": false,
						"advisor.enabled": false,
						modelRoles: { default: modelId },
						...task.settings,
					}),
					enableLsp: false,
					enableMCP: false,
					enableIrc: false,
				}),
				30_000,
				"The subagent did not finish",
			);
			return { result, calls: mock.calls, retryEnds, routeStop: session?.lastRouteStop };
		} finally {
			unregisterCustomApis(mockApiSource);
			authStorage.keys.removeRuntime("openai");
		}
	}

	/** The newest input a request carries: its last message that is not an assistant reply, as JSON. */
	const lastInput = (context: { messages: readonly AgentMessage[] }): string => {
		for (let i = context.messages.length - 1; i >= 0; i--) {
			const message = context.messages[i]!;
			if (message.role !== "assistant") return JSON.stringify(message);
		}
		return "";
	};

	/** A model call of a yield of `data`. */
	const yieldCall = (data: string): MockResponse => ({
		content: [{ type: "toolCall", id: `yield-${data.length}`, name: "yield", arguments: { type: "result", data } }],
	});

	it("keeps a yielded result when the notice after the yield gets a 429 whose retry finds no route", async () => {
		let noticeCalls = 0;
		const { result, retryEnds } = await runSubagentTask({
			id: "YieldThenNotice",
			name: "yield-then-notice",
			handler: context => {
				// The executor's notice names the background job still running when the subagent yielded.
				if (lastInput(context).includes("job-1")) {
					noticeCalls++;
					return noticeCalls === 1 ? { throw: RATE_LIMIT_429 } : { content: ["Not sent."] };
				}
				if (context.messages.at(-1)?.role === "toolResult") return { content: ["ok"] };
				return yieldCall("Reported.");
			},
			structured: true,
			blockRetry: true,
			onSession: (live, retryEnds) => {
				// A background job still runs when the subagent yields: the executor names it in one notice turn, whose
				// request gets the 429. The job settles once that retry ended.
				vi.spyOn(live, "hasPendingAsyncWork").mockImplementation(() => retryEnds.length === 0);
				vi.spyOn(live, "getAsyncJobSnapshot").mockReturnValue({
					running: [{ id: "job-1", label: "a background job" }],
				} as never);
			},
		});
		// The yield delivered the task's result before that request: the failure after it does not take it back.
		expect({
			noticeCalls,
			retryEnds: retryEnds.map(({ success }) => success),
			exitCode: result.exitCode,
			stderr: result.stderr,
			outputHasReport: String(result.output).includes("Reported."),
		}).toEqual({
			noticeCalls: 1,
			retryEnds: [false],
			exitCode: 0,
			stderr: "",
			outputHasReport: true,
		});
	});

	it("reports the provider error and why no route could take its retry when the walk ends it before any run", async () => {
		const fallback = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!fallback) throw new Error("Expected bundled Anthropic test model to exist");
		const fallbackSelector = `${fallback.provider}/${fallback.id}`;
		// The chain's only fallback has a key, so it is a candidate (one without configured auth never is), but its usage
		// is spent: the walk passes it over and finds no route.
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		vi.spyOn(authStorage.health, "model").mockImplementation(async provider =>
			provider === "anthropic"
				? ({
						state: "depleted",
						accounts: [
							{
								credentialId: 1,
								credentialType: "api_key",
								selected: true,
								state: "depleted",
								depletedBy: "usage",
							},
						],
					} as never)
				: ({ state: "healthy", accounts: [] } as never),
		);
		// The next test's setup removes the Anthropic key again.
		const { result, calls, retryEnds } = await runSubagentTask({
			id: "WalkRefused",
			name: "walk-refused",
			responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Not sent."] }],
			structured: false,
			extraModels: [fallback],
			settings: {
				"retry.modelFallback": true,
				"retry.usageAwareFallback": true,
				"retry.maxRetries": 0,
				"retry.fallbackChains": { default: [fallbackSelector], "openai/walk-refused": [fallbackSelector] },
			},
		});
		const [providerLine, refusalLine, ...rest] = result.stderr.split("\n");
		expect({
			calls: calls.length,
			exitCode: result.exitCode,
			retryEnds: retryEnds.map(({ success }) => success),
			providerLine,
			refusalLine,
			rest,
		}).toEqual({
			calls: 1,
			exitCode: 1,
			retryEnds: [false],
			providerLine: expect.stringMatching(/^\[openai\/walk-refused\] .*503 service unavailable: overloaded_error$/),
			refusalLine: `No route could take the retry: usage spent for ${fallbackSelector}.`,
			rest: [],
		});
	});

	it.each([false, true])(
		"reports the attributed 429 and why its retry could not run when the retry's request setup fails before send (structured: %p)",
		async structured => {
			const { result, calls, retryEnds, reminders, failure } = await runRetryAfterTool({
				bookkeeping: "in-order",
				retry: "setup throws before send",
				structured,
			});
			expect({
				calls: calls.length,
				reminders,
				exitCode: result.exitCode,
				retryEnds: retryEnds.map(({ success, attempt }) => ({ success, attempt })),
				kept: failure?.error.errorMessage,
				reason: failure?.reason,
				stderr: result.stderr,
				errorIsStderr: result.error === result.stderr,
			}).toEqual({
				calls: 2,
				reminders: 0,
				exitCode: 1,
				retryEnds: [{ success: false, attempt: 1 }],
				kept: RATE_LIMIT_429,
				reason: RETRY_SETUP_FAILED,
				stderr: `[openai/retry-after-tool] ${RATE_LIMIT_429}\n${RETRY_SETUP_FAILED}`,
				errorIsStderr: true,
			});
		},
	);

	it.each([false, true])(
		"reports the attributed 429 and why its retry could not run when the retry's run is stopped before send (structured: %p)",
		async structured => {
			const { result, calls, retryEnds, reminders } = await runRetryAfterTool({
				bookkeeping: "in-order",
				retry: "stopped before send",
				structured,
			});
			expect({
				calls: calls.length,
				reminders,
				exitCode: result.exitCode,
				retryEnds: retryEnds.map(({ success, attempt }) => ({ success, attempt })),
				stderr: result.stderr,
			}).toEqual({
				calls: 2,
				reminders: 0,
				exitCode: 1,
				retryEnds: [{ success: false, attempt: 1 }],
				stderr: `[openai/retry-after-tool] ${RATE_LIMIT_429}\n${RETRY_STOPPED}`,
			});
		},
	);

	it("keeps a newer request's retry open when the end of an older run stopped before its request settles after it", async () => {
		const held = createEndHoldingSession([{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered."] }], [0]);
		held.retryContinuation.hold = true;
		let retryingAtOlderEnd: boolean | undefined;
		held.onSettledEnd(messages => {
			if (!carries(messages, "Second request.")) retryingAtOlderEnd = held.session.isRetrying;
		});
		// The first run is stopped in its model-call gate: it sends nothing, and its aborted reply carries no request.
		let firstGate = true;
		held.session.agent.addBeforeModelCall(() => {
			if (!firstGate) return;
			firstGate = false;
			held.session.agent.abort(new Error(RETRY_STOPPED));
		});
		const first = held.session.prompt("First task.");
		let sentBeforeTheNewerRequest: number | undefined;
		try {
			await withTimeout(held.ends[0]!.held.promise, 10_000, "The older run's end was not held");
			sentBeforeTheNewerRequest = held.mock.calls.length;
			await held.continueTask("Second request.");
			await withTimeout(held.retryContinuation.held.promise, 10_000, "The newer failure armed no retry");
			await until(() => held.settledEnds.length >= 1, "The newer failure's end did not settle");
			held.ends[0]!.release.resolve();
			await until(() => retryingAtOlderEnd !== undefined, "The older run's end did not settle");
			held.retryContinuation.release.resolve();
			await until(() => held.retryEvents.length >= 2, "The retry did not end");
		} finally {
			for (const end of held.ends) end.release.resolve();
			held.retryContinuation.release.resolve();
			await first.catch(() => {});
		}
		await held.session.waitForIdle();
		expect({
			sentBeforeTheNewerRequest,
			retryingAtOlderEnd,
			calls: held.mock.calls.length,
			retryEvents: held.retryEvents,
			last: held.session.getLastAssistantMessage()?.content,
		}).toEqual({
			sentBeforeTheNewerRequest: 0,
			retryingAtOlderEnd: true,
			calls: 2,
			retryEvents: ["start 1", "end 1: success"],
			last: [{ type: "text", text: "Recovered." }],
		});
	});

	it("keeps a retry failure from before any request against an older answer whose handling ends late", async () => {
		const held = createEndHoldingSession([{ content: ["First answer."] }, { content: ["Not sent."] }], []);
		const answerHeld = Promise.withResolvers<void>();
		const releaseAnswer = Promise.withResolvers<void>();
		const settle = TurnRecovery.prototype.onAssistantSettledSuccessfully;
		vi.spyOn(TurnRecovery.prototype, "onAssistantSettledSuccessfully").mockImplementation(async function (
			this: TurnRecovery,
			message: AssistantMessage,
			order?: AgentEventOrder,
		) {
			if (carries([message], "First answer.")) {
				answerHeld.resolve();
				await releaseAnswer.promise;
			}
			return settle.call(this, message, order);
		});
		const first = held.session.prompt("First task.");
		try {
			await withTimeout(answerHeld.promise, 10_000, "The first answer was not held");
			// Every later run fails in its model-call setup with a retryable error, before any request goes out.
			held.session.agent.addBeforeModelCall(() => {
				throw new Error(RETRIABLE_SERVER_ERROR);
			});
			await held.continueTask("Second request.");
			await until(
				() => held.retryEvents.some(event => event.startsWith("end")),
				"The setup failure's retry did not end",
			);
			releaseAnswer.resolve();
		} finally {
			releaseAnswer.resolve();
			await first.catch(() => {});
		}
		await held.session.waitForIdle();
		expect({
			calls: held.mock.calls.length,
			kept: held.session.unresolvedRetryFailure?.error.errorMessage?.includes(RETRIABLE_SERVER_ERROR),
		}).toEqual({ calls: 1, kept: true });
	});

	/** The background job a structured executor names in its notice after the yield ({@link deliverAfterFirstReply}). */
	const NOTICE_JOB = "job-1";

	/**
	 * Once the subagent delivered (its first reply ended; structured, its reply that calls yield), delivers `text` as a
	 * background turn of its own, a custom message of `customType`, while the executor waits for the session to go idle
	 * (as an idle delivery, a peer's wake or an extension's turn runs then), and holds the executor until the retry that
	 * turn's request starts has ended; then runs `afterRetry`. A message-result run's executor waits for idle when its
	 * run ends. A structured one, after its yield, waits there only after its notice about owner work still running: a
	 * background job ({@link NOTICE_JOB}) is reported running until the delivery's retry ended, and the model answers
	 * the notice.
	 */
	function deliverAfterFirstReply(
		live: AgentSession,
		retryEnds: readonly AutoRetryEndEvent[],
		customType: string,
		text: string,
		structured: boolean,
		afterRetry?: () => void,
	): void {
		const kind = `${customType}-test`;
		live.yieldQueue.register<string>(kind, {
			build: entries => ({
				role: "custom",
				customType,
				content: entries.join("\n"),
				display: true,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
		// Structured: the yield was called (owner work reports pending from then on), and the executor's notice about it
		// went out, after the yield's turn-stop settled. The delivery waits for the notice; a message-result run's for its
		// first reply.
		let yieldSeen = false;
		let ready = false;
		let delivered = false;
		let done = false;
		live.subscribe(event => {
			if (event.type !== "message_end") return;
			if (event.message.role === "assistant") {
				const callsYield = event.message.content.some(part => part.type === "toolCall" && part.name === "yield");
				if (!structured) ready = true;
				else if (callsYield) yieldSeen = true;
			} else if (structured && yieldSeen && JSON.stringify(event.message).includes(NOTICE_JOB)) {
				ready = true;
			}
		});
		if (structured) {
			const hasPendingAsyncWork = live.hasPendingAsyncWork.bind(live);
			const settleAsyncWork = live.settleAsyncWork.bind(live);
			vi.spyOn(live, "hasPendingAsyncWork").mockImplementation(() => (yieldSeen && !done) || hasPendingAsyncWork());
			vi.spyOn(live, "getAsyncJobSnapshot").mockImplementation(
				() => ({ running: done ? [] : [{ id: NOTICE_JOB, label: "a background job" }] }) as never,
			);
			// While the delivery's retry runs, settling owner work waits for it.
			vi.spyOn(live, "settleAsyncWork").mockImplementation(async () => {
				if (delivered && !done) await until(() => done, "The background turn did not settle");
				else await settleAsyncWork();
			});
		}
		const waitForIdle = live.waitForIdle.bind(live);
		vi.spyOn(live, "waitForIdle").mockImplementation(async () => {
			await waitForIdle();
			if (!ready || delivered) return;
			delivered = true;
			void live.yieldQueue.enqueueWithReceipt(kind, text).catch(() => {});
			await until(() => retryEnds.length >= 1, "The background turn's retry did not end");
			afterRetry?.();
			await waitForIdle();
			done = true;
		});
	}

	const UNRELATED_RESULT = "An unrelated background result.";

	it.each([false, true])(
		"keeps a delivered result when an unrelated delivery after it gets a 429 whose retry finds no route (structured: %p)",
		async structured => {
			const answer = "The answer to the parent.";
			let unrelatedCalls = 0;
			const { result, retryEnds } = await runSubagentTask({
				id: structured ? "DeliveredThenUnrelatedStructured" : "DeliveredThenUnrelatedMessage",
				name: "delivered-then-unrelated",
				handler: context => {
					if (lastInput(context).includes(NOTICE_JOB)) return { content: ["Noted."] };
					if (lastInput(context).includes(UNRELATED_RESULT)) {
						unrelatedCalls++;
						return unrelatedCalls === 1 ? { throw: RATE_LIMIT_429 } : { content: ["Not sent."] };
					}
					if (context.messages.at(-1)?.role === "toolResult") return { content: ["ok"] };
					return structured ? yieldCall(answer) : { content: [answer] };
				},
				structured,
				blockRetry: true,
				onSession: (live, retryEnds) =>
					deliverAfterFirstReply(live, retryEnds, "unrelated-background", UNRELATED_RESULT, structured),
			});
			expect({
				unrelatedCalls,
				retryEnds: retryEnds.map(({ success }) => success),
				exitCode: result.exitCode,
				stderr: result.stderr,
				outputHasAnswer: String(result.output).includes(answer),
			}).toEqual({
				unrelatedCalls: 1,
				retryEnds: [false],
				exitCode: 0,
				stderr: "",
				outputHasAnswer: true,
			});
		},
	);

	it("keeps a delivered yield when an async result after it gets a 429 whose retry finds no route, and takes the refreshed yield", async () => {
		const answer = "The answer to the parent.";
		let asyncResultCalls = 0;
		let yields = 0;
		const { result, retryEnds } = await runSubagentTask({
			id: "YieldThenAsyncResult",
			name: "yield-then-async-result",
			handler: context => {
				if (lastInput(context).includes(NOTICE_JOB)) return { content: ["Noted."] };
				if (lastInput(context).includes(UNRELATED_RESULT)) {
					asyncResultCalls++;
					return asyncResultCalls === 1 ? { throw: RATE_LIMIT_429 } : { content: ["Not sent."] };
				}
				if (context.messages.at(-1)?.role === "toolResult") return { content: ["ok"] };
				yields++;
				return yieldCall(answer);
			},
			structured: true,
			blockRetry: true,
			// A background job's result, delivered after the yield: it supersedes that yield, so the executor asks for a
			// fresh one.
			// The route cools for the async result's retry only: the fresh yield the executor then asks for goes out.
			onSession: (live, retryEnds, unblockRetryRoute) =>
				deliverAfterFirstReply(
					live,
					retryEnds,
					ASYNC_RESULT_MESSAGE_TYPE,
					UNRELATED_RESULT,
					true,
					unblockRetryRoute,
				),
		});
		expect({
			asyncResultCalls,
			yields,
			retryEnds: retryEnds.map(({ success }) => success),
			exitCode: result.exitCode,
			stderr: result.stderr,
			outputHasAnswer: String(result.output).includes(answer),
		}).toEqual({
			asyncResultCalls: 1,
			yields: 2,
			retryEnds: [false],
			exitCode: 0,
			stderr: "",
			outputHasAnswer: true,
		});
	});

	it("asks for and takes a refreshed yield when an async result after the yield gets a 429 whose retry fails in its own setup", async () => {
		const answer = "The answer to the parent.";
		let asyncResultCalls = 0;
		let yields = 0;
		let reason: string | undefined;
		const { result, retryEnds } = await runSubagentTask({
			id: "YieldThenAsyncSetupFail",
			name: "yield-then-async-setup-fail",
			handler: context => {
				if (lastInput(context).includes(NOTICE_JOB)) return { content: ["Noted."] };
				if (lastInput(context).includes(UNRELATED_RESULT)) {
					asyncResultCalls++;
					return asyncResultCalls === 1 ? { throw: RATE_LIMIT_429 } : { content: ["Not sent."] };
				}
				if (context.messages.at(-1)?.role === "toolResult") return { content: ["ok"] };
				yields++;
				return yieldCall(answer);
			},
			structured: true,
			onSession: (live, retryEnds) => {
				deliverAfterFirstReply(live, retryEnds, ASYNC_RESULT_MESSAGE_TYPE, UNRELATED_RESULT, true);
				// The async result's retry fails in its own model call's setup, once, before its request goes out.
				let armed = false;
				let thrown = false;
				live.subscribe(event => {
					if (event.type === "auto_retry_start" && !armed) {
						armed = true;
						live.agent.addBeforeModelCall(() => {
							if (thrown) return;
							thrown = true;
							throw new Error(RETRY_SETUP_FAILED);
						});
					}
					if (event.type === "auto_retry_end") reason = live.unresolvedRetryFailure?.reason;
				});
			},
		});
		expect({
			asyncResultCalls,
			yields,
			retryEnds: retryEnds.map(({ success }) => success),
			reason,
			exitCode: result.exitCode,
			stderr: result.stderr,
			outputHasAnswer: String(result.output).includes(answer),
		}).toEqual({
			asyncResultCalls: 1,
			yields: 2,
			retryEnds: [false],
			reason: RETRY_SETUP_FAILED,
			exitCode: 0,
			stderr: "",
			outputHasAnswer: true,
		});
	});

	it.each([
		{ structured: false, rebuilt: false },
		{ structured: true, rebuilt: false },
		{ structured: false, rebuilt: true },
		{ structured: true, rebuilt: true },
	])(
		"keeps a delivered result when an unrelated delivery's retry fails in its own setup before send (structured: $structured, transcript rebuilt: $rebuilt)",
		async ({ structured, rebuilt }) => {
			const answer = "The answer to the parent.";
			let reason: string | undefined;
			const { result, retryEnds } = await runSubagentTask({
				id: `DeliveredThenSetupFail${structured ? "Structured" : "Message"}${rebuilt ? "Rebuilt" : ""}`,
				name: "delivered-then-setup-fail",
				handler: context => {
					if (lastInput(context).includes(NOTICE_JOB)) return { content: ["Noted."] };
					if (lastInput(context).includes(UNRELATED_RESULT)) return { throw: RATE_LIMIT_429 };
					if (context.messages.at(-1)?.role === "toolResult") return { content: ["ok"] };
					return structured ? yieldCall(answer) : { content: [answer] };
				},
				structured,
				onSession: (live, retryEnds) => {
					deliverAfterFirstReply(live, retryEnds, "unrelated-background", UNRELATED_RESULT, structured);
					// The unrelated turn's retry fails in its own model call's setup, before its request goes out.
					let armed = false;
					live.subscribe(event => {
						if (event.type === "auto_retry_start" && !armed) {
							armed = true;
							live.agent.addBeforeModelCall(() => {
								throw new Error(RETRY_SETUP_FAILED);
							});
						}
						if (event.type !== "auto_retry_end") return;
						reason = live.unresolvedRetryFailure?.reason;
						// A model-context rebuild hands each failed reply out as a copy of the stored one.
						if (rebuilt) {
							live.agent.replaceMessages(live.agent.state.messages.map(message => ({ ...message })));
						}
					});
				},
			});
			expect({
				retryEnds: retryEnds.map(({ success }) => success),
				reason,
				exitCode: result.exitCode,
				stderr: result.stderr,
				outputHasAnswer: String(result.output).includes(answer),
			}).toEqual({
				retryEnds: [false],
				reason: RETRY_SETUP_FAILED,
				exitCode: 0,
				stderr: "",
				outputHasAnswer: true,
			});
		},
	);

	it.each(["is stopped", "fails in its setup"] as const)(
		"keeps the open retry when another run %s before it sent anything while the retry waits",
		async how => {
			const held = createEndHoldingSession([{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered."] }], []);
			held.retryContinuation.hold = true;
			const first = held.session.prompt("First task.");
			let afterOtherRun: { retrying: boolean; retryEvents: string[]; reason: string | undefined } | undefined;
			try {
				await withTimeout(held.retryContinuation.held.promise, 10_000, "The failure armed no retry");
				// Another run of the agent starts while the retry waits, and ends in its model-call gate: stopped there, or
				// failing there with an error no retry takes.
				let gate = true;
				held.session.agent.addBeforeModelCall(() => {
					if (!gate) return;
					gate = false;
					if (how === "fails in its setup") throw new Error(RETRY_SETUP_FAILED);
					held.session.agent.abort(new Error(RETRY_STOPPED));
				});
				await held.session.agent.continue().catch(() => {});
				// The other run's reply: an abort or a failure, not the task's 503.
				const endedBeforeSend = (message: AgentMessage) =>
					message.role === "assistant" &&
					(message.stopReason === "aborted" || message.stopReason === "error") &&
					!carries([message], RETRIABLE_SERVER_ERROR);
				await until(
					() => held.settledEnds.some(messages => messages.some(endedBeforeSend)),
					"The other run's end did not settle",
				);
				afterOtherRun = {
					retrying: held.session.isRetrying,
					retryEvents: [...held.retryEvents],
					reason: held.session.unresolvedRetryFailure?.reason,
				};
			} finally {
				held.retryContinuation.release.resolve();
				await withTimeout(
					first.catch(() => {}),
					10_000,
					"The task did not settle",
				).catch(() => {});
			}
			expect(afterOtherRun).toEqual({ retrying: true, retryEvents: ["start 1"], reason: undefined });
		},
	);

	it("ends the open retry when its own run is stopped after it sent a request", async () => {
		// The retry's own run claims the agent and sends its request; while that request is in flight the run is stopped:
		// the abort is the reply to that request.
		const requestInFlight = Promise.withResolvers<void>();
		const held = createEndHoldingSession(
			[
				{ throw: RETRIABLE_SERVER_ERROR },
				async () => {
					requestInFlight.resolve();
					return { content: ["Not received."], delayMs: 60_000 };
				},
			],
			[],
		);
		void requestInFlight.promise.then(() => held.session.agent.abort(new Error(RETRY_STOPPED)));
		const first = held.session.prompt("First task.");
		let settled = false;
		try {
			await withTimeout(
				first.then(
					() => undefined,
					() => undefined,
				),
				10_000,
				"The task waited on its retry for good",
			);
			settled = true;
		} catch {
			settled = false;
		}
		expect({ settled, retryEvents: held.retryEvents, retrying: held.session.isRetrying }).toEqual({
			settled: true,
			retryEvents: ["start 1", "end 1: Retry cancelled"],
			retrying: false,
		});
	});

	it("ends the open retry, keeping the error and why, when its own run ends with no reply", async () => {
		const deadlineMs = 1_000;
		const held = createEndHoldingSession([{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Not sent."] }], [], {
			deadline: Date.now() + deadlineMs,
		});
		held.retryContinuation.hold = true;
		const first = held.session.prompt("First task.");
		try {
			await withTimeout(held.retryContinuation.held.promise, 10_000, "The failure armed no retry");
			// The retry's run reaches its loop after the agent's deadline passed: it ends with no reply.
			await until(() => Date.now() > (held.deadline ?? 0) + 50, "The deadline did not pass");
			held.retryContinuation.release.resolve();
			await until(() => held.retryEvents.length >= 2, "The retry did not end");
		} finally {
			held.retryContinuation.release.resolve();
			await withTimeout(
				first.catch(() => {}),
				10_000,
				"The task did not settle",
			).catch(() => {});
		}
		expect({
			calls: held.mock.calls.length,
			retryEvents: held.retryEvents,
			kept: held.session.unresolvedRetryFailure?.error.errorMessage?.includes(RETRIABLE_SERVER_ERROR),
			reason: held.session.unresolvedRetryFailure?.reason,
		}).toEqual({
			calls: 1,
			retryEvents: ["start 1", "end 1: The retry's run ended before it sent a request."],
			kept: true,
			reason: "The retry's run ended before it sent a request.",
		});
	});

	it("lets a newer run that has not sent its request yet decide over an older failure's retry", async () => {
		const gateHeld = Promise.withResolvers<void>();
		const releaseGate = Promise.withResolvers<void>();
		const held = createEndHoldingSession([{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Answer."] }], [0]);
		const first = held.session.prompt("First task.");
		let retryEventsAtOlderEnd: string[] | undefined;
		try {
			await withTimeout(held.ends[0]!.held.promise, 10_000, "The older failure's end was not held");
			// The newer run waits in its model-call gate: started, its request not sent.
			let gate = true;
			held.session.agent.addBeforeModelCall(async () => {
				if (!gate) return;
				gate = false;
				gateHeld.resolve();
				await releaseGate.promise;
			});
			await held.continueTask("Second request.");
			await withTimeout(gateHeld.promise, 10_000, "The newer run did not reach its gate");
			held.ends[0]!.release.resolve();
			await until(
				() => held.settledEnds.some(messages => !carries(messages, "Second request.")),
				"The older failure's end did not settle",
			);
			retryEventsAtOlderEnd = [...held.retryEvents];
			releaseGate.resolve();
		} finally {
			held.ends[0]!.release.resolve();
			releaseGate.resolve();
			await first.catch(() => {});
		}
		await held.session.waitForIdle();
		expect({
			retryEventsAtOlderEnd,
			calls: held.mock.calls.length,
			retryEvents: held.retryEvents,
			last: held.session.getLastAssistantMessage()?.content,
		}).toEqual({
			retryEventsAtOlderEnd: [],
			calls: 2,
			retryEvents: [],
			last: [{ type: "text", text: "Answer." }],
		});
	});

	/** Whether `work` settles (resolves or rejects) within `timeoutMs`; false when it is still pending past the bound. */
	async function settlesWithin(work: Promise<unknown>, timeoutMs = 10_000): Promise<boolean> {
		try {
			await withTimeout(
				work.then(
					() => undefined,
					() => undefined,
				),
				timeoutMs,
				"The work did not settle",
			);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Starts another run of the session's agent with `text` as its input, once the agent is free, as an idle delivery
	 * starts one: its input is the run's own from its start, whether or not the run then sends.
	 */
	async function startOtherRun(session: AgentSession, text: string): Promise<void> {
		await session.agent.waitForIdle();
		void session.agent.prompt(text).catch(() => {});
	}

	/** Lets every task already runnable finish (microtasks and immediates), without waiting on any timer. */
	async function drainRunnableWork(): Promise<void> {
		for (let turn = 0; turn < 3; turn++) await new Promise<void>(resolve => setImmediate(resolve));
	}

	/** The run-end maintenance error the goal-accounting probes inject. */
	const GOAL_ACCOUNTING_FAILED = "Goal accounting failed";
	/** A reply a request gets when a local check refuses it before it leaves: no provider output. */
	const REFUSED_BEFORE_SEND = "Refused before the request left";

	it.each(["is rejected", "succeeds"] as const)(
		"lets only the open attempt's continuation run the retry when an advanced attempt's continuation preparation %s",
		async preparation => {
			// Attempt 1's continuation waits in its preparation, before it claims any run. Meanwhile a newer run of the task
			// fails with a 503 that begins attempt 2, whose continuation is registered and held at its scheduled delay. Then
			// attempt 1's preparation ends.
			const held = createEndHoldingSession(
				[{ throw: RETRIABLE_SERVER_ERROR }, { throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered."] }],
				[],
				{ maxRetries: 2 },
			);
			const attempt2 = held.holdContinuation(1);
			const preparationHeld = Promise.withResolvers<void>();
			const endPreparation = Promise.withResolvers<void>();
			const applyPendingPrompt = held.session.applyPendingPrompt.bind(held.session);
			let preparing = false;
			vi.spyOn(held.session, "applyPendingPrompt").mockImplementation(async reason => {
				if (!preparing && held.retryEvents.length > 0) {
					preparing = true;
					preparationHeld.resolve();
					await endPreparation.promise;
					if (preparation === "is rejected") throw new Error("Preparing the continuation failed");
				}
				return applyPendingPrompt(reason);
			});
			const first = held.session.prompt("First task.");
			let settled = false;
			let continuesBeforeRelease: number | undefined;
			try {
				await withTimeout(
					preparationHeld.promise,
					10_000,
					"Attempt 1's continuation did not reach its preparation",
				);
				void held.session.agent.prompt("Second request.").catch(() => {});
				await withTimeout(
					attempt2.held.promise,
					10_000,
					"The newer failure registered no continuation for attempt 2",
				);
				// Attempt 1's continuation must not start a run of its own: count its agent.continue calls from here.
				const continueSpy = vi.spyOn(held.session.agent, "continue");
				endPreparation.resolve();
				// Attempt 1's continuation handles how its preparation ended (no timer, no I/O on that path) before attempt 2's
				// continuation is let go.
				await drainRunnableWork();
				continuesBeforeRelease = continueSpy.mock.calls.length;
				attempt2.release.resolve();
				settled = await settlesWithin(first.then(() => held.session.waitForIdle()));
			} finally {
				endPreparation.resolve();
				held.releaseAll();
				await settlesWithin(first);
			}
			expect({
				settled,
				continuesBeforeRelease,
				calls: held.mock.calls.length,
				retryEvents: held.retryEvents,
				retrying: held.session.isRetrying,
				last: held.session.getLastAssistantMessage()?.content,
			}).toEqual({
				settled: true,
				continuesBeforeRelease: 0,
				calls: 3,
				retryEvents: ["start 1", "start 2", "end 2: success"],
				retrying: false,
				last: [{ type: "text", text: "Recovered." }],
			});
		},
	);

	it("settles the retry once and goes idle when goal accounting throws in the end of the retry's own run that sent nothing", async () => {
		const deadline = Date.now() + 60 * 60_000;
		const held = createEndHoldingSession([{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Not sent."] }], [], {
			deadline,
		});
		// The retry's own run is the second run to end: its goal accounting throws.
		held.failEnd(1, GOAL_ACCOUNTING_FAILED);
		held.retryContinuation.hold = true;
		const first = held.session.prompt("First task.");
		let settled = false;
		try {
			await withTimeout(held.retryContinuation.held.promise, 10_000, "The failure armed no retry");
			// The retry's run reaches its loop after the agent's deadline: it ends with no reply, having sent nothing.
			setSystemTime(new Date(deadline + 60_000));
			held.retryContinuation.release.resolve();
			settled = await settlesWithin(first.then(() => held.session.waitForIdle()));
		} finally {
			held.releaseAll();
			await settlesWithin(first);
			setSystemTime();
		}
		expect({
			settled,
			retrying: held.session.isRetrying,
			calls: held.mock.calls.length,
			retryEvents: held.retryEvents,
			kept: held.session.unresolvedRetryFailure?.error.errorMessage?.includes(RETRIABLE_SERVER_ERROR),
		}).toEqual({
			settled: true,
			retrying: false,
			calls: 1,
			retryEvents: ["start 1", `end 1: Post-turn maintenance failed: ${GOAL_ACCOUNTING_FAILED}`],
			kept: true,
		});
	});

	it.each([false, true])(
		"keeps a delivered result when the live replies are cleared after an unrelated delivery's retry found no route (structured: %p)",
		async structured => {
			const answer = "The answer to the parent.";
			let unrelatedCalls = 0;
			const { result, retryEnds } = await runSubagentTask({
				id: structured ? "ClearedTailStructured" : "ClearedTailMessage",
				name: "cleared-tail",
				handler: context => {
					if (lastInput(context).includes(NOTICE_JOB)) return { content: ["Noted."] };
					if (lastInput(context).includes(UNRELATED_RESULT)) {
						unrelatedCalls++;
						return unrelatedCalls === 1 ? { throw: RATE_LIMIT_429 } : { content: ["Not sent."] };
					}
					if (context.messages.at(-1)?.role === "toolResult") return { content: ["ok"] };
					return structured ? yieldCall(answer) : { content: [answer] };
				},
				structured,
				blockRetry: true,
				onSession: (live, retryEnds) =>
					deliverAfterFirstReply(live, retryEnds, "unrelated-background", UNRELATED_RESULT, structured, () => {
						// A context rebuild leaves no assistant reply in the live history; the delivered report stays recorded.
						live.agent.replaceMessages(live.agent.state.messages.filter(message => message.role !== "assistant"));
					}),
			});
			expect({
				unrelatedCalls,
				retryEnds: retryEnds.map(({ success }) => success),
				exitCode: result.exitCode,
				stderr: result.stderr,
				outputHasAnswer: String(result.output).includes(answer),
			}).toEqual({
				unrelatedCalls: 1,
				retryEnds: [false],
				exitCode: 0,
				stderr: "",
				outputHasAnswer: true,
			});
		},
	);

	it.each(["no other run starts", "another run is stopped before the check"] as const)(
		"decides the failure of the retry's own run on the retry's budget when %s",
		async other => {
			const held = createEndHoldingSession(
				[{ throw: RETRIABLE_SERVER_ERROR }, { throw: RETRIABLE_SERVER_ERROR }, { content: ["Not sent."] }],
				[1],
			);
			const first = held.session.prompt("First task.");
			let settled = false;
			let gate: HeldModelCall | undefined;
			try {
				await withTimeout(held.ends[0]!.held.promise, 10_000, "The retry's own failure's end was not held");
				if (other === "another run is stopped before the check") {
					// Another run starts while that end waits, and is stopped in its model-call gate before it sends.
					gate = holdNextModelCall(held.session);
					await startOtherRun(held.session, "Another request.");
					await withTimeout(gate.entered, 10_000, "The other run did not reach its gate");
					gate.open("stop");
					await held.when(
						() => held.settledEnds.some(messages => carries(messages, "Another request.")),
						"The other run's end did not settle",
					);
				}
				held.ends[0]!.release.resolve();
				settled = await settlesWithin(first.then(() => held.session.waitForIdle()));
			} finally {
				gate?.open("stop");
				held.releaseAll();
				await settlesWithin(first);
			}
			expect({
				settled,
				retrying: held.session.isRetrying,
				calls: held.mock.calls.length,
				retryEvents: held.retryEvents,
			}).toEqual({
				settled: true,
				retrying: false,
				calls: 2,
				retryEvents: ["start 1", `end 1: ${RETRIABLE_SERVER_ERROR}`],
			});
		},
	);

	it.each(["throws", "is stopped"] as const)(
		"resumes the failure of the retry's own run, parked on a newer run that %s in its gate before sending, and recovers",
		async exit => {
			const held = createEndHoldingSession(
				[{ throw: RETRIABLE_SERVER_ERROR }, { throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered."] }],
				[1],
				{ maxRetries: 2 },
			);
			const first = held.session.prompt("First task.");
			let settled = false;
			let gate: HeldModelCall | undefined;
			try {
				await withTimeout(held.ends[0]!.held.promise, 10_000, "The retry's own failure's end was not held");
				gate = holdNextModelCall(held.session);
				await startOtherRun(held.session, "Another request.");
				await withTimeout(gate.entered, 10_000, "The newer run did not reach its gate");
				// The failure is decided while the newer run waits in its gate, started and unsent.
				held.ends[0]!.release.resolve();
				await held.when(
					() => held.settledEnds.filter(messages => !carries(messages, "Another request.")).length >= 2,
					"The failure's end did not settle",
				);
				gate.open(exit === "throws" ? "throw" : "stop");
				settled = await settlesWithin(first.then(() => held.session.waitForIdle()));
			} finally {
				gate?.open("stop");
				held.releaseAll();
				await settlesWithin(first);
			}
			expect({
				settled,
				retrying: held.session.isRetrying,
				calls: held.mock.calls.length,
				retryEvents: held.retryEvents,
				last: held.session.getLastAssistantMessage()?.content,
			}).toEqual({
				settled: true,
				retrying: false,
				calls: 3,
				retryEvents: ["start 1", "start 2", "end 2: success"],
				last: [{ type: "text", text: "Recovered." }],
			});
		},
	);

	it("retries a first failure whose newer run was stopped before it sent anything, and recovers", async () => {
		const held = createEndHoldingSession([{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered."] }], [0]);
		const first = held.session.prompt("First task.");
		let settled = false;
		let gate: HeldModelCall | undefined;
		try {
			await withTimeout(held.ends[0]!.held.promise, 10_000, "The failure's end was not held");
			gate = holdNextModelCall(held.session);
			await startOtherRun(held.session, "Another request.");
			await withTimeout(gate.entered, 10_000, "The newer run did not reach its gate");
			gate.open("stop");
			await held.when(
				() => held.settledEnds.some(messages => carries(messages, "Another request.")),
				"The newer run's end did not settle",
			);
			held.ends[0]!.release.resolve();
			settled = await settlesWithin(first.then(() => held.session.waitForIdle()));
		} finally {
			gate?.open("stop");
			held.releaseAll();
			await settlesWithin(first);
		}
		expect({
			settled,
			retrying: held.session.isRetrying,
			calls: held.mock.calls.length,
			retryEvents: held.retryEvents,
			last: held.session.getLastAssistantMessage()?.content,
		}).toEqual({
			settled: true,
			retrying: false,
			calls: 2,
			retryEvents: ["start 1", "end 1: success"],
			last: [{ type: "text", text: "Recovered." }],
		});
	});

	it("lets a newer run that sends and answers recover the retry whose own run's failure was decided while it waited in its gate", async () => {
		const held = createEndHoldingSession(
			[{ throw: RETRIABLE_SERVER_ERROR }, { throw: RETRIABLE_SERVER_ERROR }, { content: ["Answer."] }],
			[1],
		);
		const first = held.session.prompt("First task.");
		let settled = false;
		let gate: HeldModelCall | undefined;
		try {
			await withTimeout(held.ends[0]!.held.promise, 10_000, "The retry's own failure's end was not held");
			gate = holdNextModelCall(held.session);
			await startOtherRun(held.session, "Another request.");
			await withTimeout(gate.entered, 10_000, "The newer run did not reach its gate");
			held.ends[0]!.release.resolve();
			await held.when(
				() => held.settledEnds.filter(messages => !carries(messages, "Another request.")).length >= 2,
				"The failure's end did not settle",
			);
			gate.open("send");
			settled = await settlesWithin(first.then(() => held.session.waitForIdle()));
		} finally {
			gate?.open("stop");
			held.releaseAll();
			await settlesWithin(first);
		}
		expect({
			settled,
			retrying: held.session.isRetrying,
			calls: held.mock.calls.length,
			retryEvents: held.retryEvents,
			last: held.session.getLastAssistantMessage()?.content,
		}).toEqual({
			settled: true,
			retrying: false,
			calls: 3,
			retryEvents: ["start 1", "end 1: success"],
			last: [{ type: "text", text: "Answer." }],
		});
	});

	it("resumes two parked failures, oldest first, when the run they wait on ends without sending", async () => {
		// The first request fails with a 503 (no attempt open) while a newer run waits in its gate: the failure is parked on
		// it, and its end is kept unfinished. That run's gate then throws a retryable 529 before it sends: a second failure,
		// whose own evidence is none, so it cannot supersede the first. It is decided while a third run waits in its gate:
		// parked on it. The first failure's end then finishes: its resume finds the third run live and unsent, and parks
		// again on it. When the third run ends without sending, the woken parks run as one chain in failure order: the
		// older failure decides first and begins the retry; the younger is decided elsewhere.
		const held = createEndHoldingSession([{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered."] }], [0, 1], {
			maxRetries: 2,
		});
		const retriedErrors: Array<string | undefined> = [];
		held.session.subscribe(event => {
			if (event.type === "auto_retry_start") retriedErrors.push(event.errorMessage);
		});
		const firstEndDone = held.holdEndDone(0);
		const first = held.session.prompt("First task.");
		let settled = false;
		let secondRun: HeldModelCall | undefined;
		let thirdRun: HeldModelCall | undefined;
		try {
			await withTimeout(held.ends[0]!.held.promise, 10_000, "The first failure's end was not held");
			secondRun = holdNextModelCall(held.session);
			await startOtherRun(held.session, "Second request.");
			await withTimeout(secondRun.entered, 10_000, "The second run did not reach its gate");
			held.ends[0]!.release.resolve();
			await withTimeout(firstEndDone.held.promise, 10_000, "The first failure's end did not finish its routine");
			secondRun.open("throw overloaded");
			await withTimeout(held.ends[1]!.held.promise, 10_000, "The second failure's end was not held");
			thirdRun = holdNextModelCall(held.session);
			await startOtherRun(held.session, "Third request.");
			await withTimeout(thirdRun.entered, 10_000, "The third run did not reach its gate");
			held.ends[1]!.release.resolve();
			await held.when(
				() =>
					held.settledEnds.some(
						messages => carries(messages, "Second request.") && !carries(messages, "Third request."),
					),
				"The second failure's end did not settle",
			);
			firstEndDone.release.resolve();
			// Both parked failures wait on the third run, which ends without sending.
			thirdRun.open("stop");
			settled = await settlesWithin(first.then(() => held.session.waitForIdle()));
		} finally {
			secondRun?.open("stop");
			thirdRun?.open("stop");
			held.releaseAll();
			await settlesWithin(first);
		}
		expect({
			settled,
			retrying: held.session.isRetrying,
			calls: held.mock.calls.length,
			retryEvents: held.retryEvents,
			// The retry that starts is the older failure's: had the younger park dropped it, the 529 would be retried.
			retriedErrors,
			last: held.session.getLastAssistantMessage()?.content,
		}).toEqual({
			settled: true,
			retrying: false,
			calls: 2,
			retryEvents: ["start 1", "end 1: success"],
			retriedErrors: [RETRIABLE_SERVER_ERROR],
			last: [{ type: "text", text: "Recovered." }],
		});
	});

	it("retries a failure parked on a newer run whose request was refused before it left, though a local transform gave the reply text", async () => {
		const held = createEndHoldingSession(
			[
				{ throw: RETRIABLE_SERVER_ERROR },
				{ content: [], stopReason: "error", errorMessage: REFUSED_BEFORE_SEND },
				{ content: ["Recovered."] },
			],
			[0],
			// The newer run's request (the second call) never left: no dispatch, and the reply carries no provider output.
			{ reportsDispatch: call => call !== 1 },
		);
		// An extension's transform gives the refused reply text: local content, not provider output.
		held.session.agent.transformAssistantMessage = async message => {
			if (message.errorMessage === REFUSED_BEFORE_SEND) {
				message.content = [{ type: "text", text: "Added by an extension." }];
			}
		};
		const first = held.session.prompt("First task.");
		let settled = false;
		let gate: HeldModelCall | undefined;
		try {
			await withTimeout(held.ends[0]!.held.promise, 10_000, "The failure's end was not held");
			gate = holdNextModelCall(held.session);
			await startOtherRun(held.session, "Another request.");
			await withTimeout(gate.entered, 10_000, "The newer run did not reach its gate");
			held.ends[0]!.release.resolve();
			await held.when(
				() => held.settledEnds.some(messages => !carries(messages, "Another request.")),
				"The failure's end did not settle",
			);
			gate.open("send");
			settled = await settlesWithin(first.then(() => held.session.waitForIdle()));
		} finally {
			gate?.open("stop");
			held.releaseAll();
			await settlesWithin(first);
		}
		expect({
			settled,
			retrying: held.session.isRetrying,
			calls: held.mock.calls.length,
			retryEvents: held.retryEvents,
			last: held.session.getLastAssistantMessage()?.content,
		}).toEqual({
			settled: true,
			retrying: false,
			calls: 3,
			retryEvents: ["start 1", "end 1: success"],
			last: [{ type: "text", text: "Recovered." }],
		});
	});

	it("ends the retry once, with its continuation's local failure, when the run it claimed ends without a loop", async () => {
		const held = createEndHoldingSession([{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Not sent."] }], []);
		held.retryContinuation.hold = true;
		const first = held.session.prompt("First task.");
		let settled = false;
		try {
			await withTimeout(held.retryContinuation.held.promise, 10_000, "The failure armed no retry");
			// The history now ends in a reply: the run the continuation claims finds nothing to continue from, and ends
			// without a loop and without agent_end.
			held.session.agent.appendMessage(
				assistantMessage({ content: [{ type: "text", text: "A reply appended while the retry waited." }] }),
			);
			held.retryContinuation.release.resolve();
			settled = await settlesWithin(first.then(() => held.session.waitForIdle()));
		} finally {
			held.releaseAll();
			await settlesWithin(first);
		}
		const [start, end, ...rest] = held.retryEvents;
		expect({
			settled,
			retrying: held.session.isRetrying,
			calls: held.mock.calls.length,
			start,
			endsWithTheLocalFailure:
				end?.startsWith("end 1: ") === true && end.includes("Cannot continue from message role: assistant"),
			rest,
		}).toEqual({
			settled: true,
			retrying: false,
			calls: 1,
			start: "start 1",
			endsWithTheLocalFailure: true,
			rest: [],
		});
	});

	it("ends the retry once when its continuation's scheduled delay rejects without an abort", async () => {
		const held = createEndHoldingSession([{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Not sent."] }], []);
		// The delay the retry's continuation is scheduled with rejects, though nothing aborted: no stop, no dispose.
		held.failContinuationDelay(0, "The scheduler's timer failed");
		const first = held.session.prompt("First task.");
		const settled = await settlesWithin(first.then(() => held.session.waitForIdle()));
		held.releaseAll();
		const [start, end, ...rest] = held.retryEvents;
		expect({
			settled,
			retrying: held.session.isRetrying,
			calls: held.mock.calls.length,
			start,
			failed: end?.startsWith("end 1: ") === true && end !== "end 1: success",
			rest,
		}).toEqual({ settled: true, retrying: false, calls: 1, start: "start 1", failed: true, rest: [] });
	});

	it.each(["with an open attempt", "with a first failure"] as const)(
		"resumes a parked failure once when the run it waits on ends before the parked end finished (%s)",
		async variant => {
			const open = variant === "with an open attempt";
			const held = createEndHoldingSession(
				open
					? [{ throw: RETRIABLE_SERVER_ERROR }, { throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered."] }]
					: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered."] }],
				[open ? 1 : 0],
				{ maxRetries: 2 },
			);
			// The parked failure's end finished its routine (decided, published) but is kept unfinished.
			const parkedEndDone = held.holdEndDone(open ? 1 : 0);
			const first = held.session.prompt("First task.");
			let settled = false;
			let gate: HeldModelCall | undefined;
			let whileEndHeld: { retryEvents: string[]; calls: number } | undefined;
			try {
				await withTimeout(held.ends[0]!.held.promise, 10_000, "The failure's end was not held");
				gate = holdNextModelCall(held.session);
				await startOtherRun(held.session, "Another request.");
				await withTimeout(gate.entered, 10_000, "The newer run did not reach its gate");
				held.ends[0]!.release.resolve();
				await withTimeout(parkedEndDone.held.promise, 10_000, "The failure's end did not start");
				// The failure's routine parked and published its end as continuing (its end itself stays unfinished).
				const failureEndsContinuing = () =>
					held.settledEnds.filter(
						(messages, index) =>
							!carries(messages, "Another request.") && held.settledEndWillContinue[index] === true,
					).length;
				await held.when(
					() => failureEndsContinuing() === (open ? 2 : 1),
					"The failure's end did not publish its continuing end",
				);
				// The run the failure waits on ends without sending, before that end finished.
				gate.open("stop");
				await held.when(
					() => held.settledEnds.some(messages => carries(messages, "Another request.")),
					"The newer run's end did not settle",
				);
				// Nothing resumes while the parked end is unfinished: no new retry start, no new request.
				await drainRunnableWork();
				whileEndHeld = { retryEvents: [...held.retryEvents], calls: held.mock.calls.length };
				parkedEndDone.release.resolve();
				settled = await settlesWithin(first.then(() => held.session.waitForIdle()));
			} finally {
				gate?.open("stop");
				held.releaseAll();
				await settlesWithin(first);
			}
			// The failures' own ends: published once each, as continuing (the resumed routine publishes nothing again).
			const failureEndPublications = held.settledEnds
				.map((messages, index) => ({ messages, willContinue: held.settledEndWillContinue[index] }))
				.filter(({ messages }) => !carries(messages, "Another request."))
				.map(({ willContinue }) => willContinue === true);
			expect({
				settled,
				whileEndHeld,
				retrying: held.session.isRetrying,
				calls: held.mock.calls.length,
				retryEvents: held.retryEvents,
				failureEndPublications,
				last: held.session.getLastAssistantMessage()?.content,
			}).toEqual({
				settled: true,
				whileEndHeld: open ? { retryEvents: ["start 1"], calls: 2 } : { retryEvents: [], calls: 1 },
				retrying: false,
				calls: open ? 3 : 2,
				retryEvents: open ? ["start 1", "start 2", "end 2: success"] : ["start 1", "end 1: success"],
				failureEndPublications: open ? [true, true] : [true],
				last: [{ type: "text", text: "Recovered." }],
			});
		},
	);

	it("resumes a parked failure once when the run it waits on is retired and then ends", async () => {
		const held = createEndHoldingSession([{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered."] }], [0]);
		const first = held.session.prompt("First task.");
		let settled = false;
		let gate: HeldModelCall | undefined;
		try {
			await withTimeout(held.ends[0]!.held.promise, 10_000, "The failure's end was not held");
			gate = holdNextModelCall(held.session);
			await startOtherRun(held.session, "Another request.");
			await withTimeout(gate.entered, 10_000, "The newer run did not reach its gate");
			held.ends[0]!.release.resolve();
			await held.when(
				() => held.settledEnds.some(messages => !carries(messages, "Another request.")),
				"The failure's end did not settle",
			);
			// Two wakes for one park: the run is retired, then it ends.
			held.session.agent.reset();
			gate.open("send");
			settled = await settlesWithin(first.then(() => held.session.waitForIdle()));
		} finally {
			gate?.open("stop");
			held.releaseAll();
			await settlesWithin(first);
		}
		expect({
			settled,
			retrying: held.session.isRetrying,
			sequences: formsRetrySequences(held.retryEvents),
			starts: held.retryEvents.filter(event => event.startsWith("start")).length,
			ends: held.retryEvents.filter(event => event.startsWith("end")).length,
		}).toEqual({ settled: true, retrying: false, sequences: true, starts: 1, ends: 1 });
	});

	it("settles the retry at once when Agent.reset leaves its own run behind in its gate; that run sends nothing, and the next turn runs", async () => {
		const held = createEndHoldingSession([{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Next answer."] }], []);
		held.retryContinuation.hold = true;
		const first = held.session.prompt("First task.");
		let gate: HeldModelCall | undefined;
		let settledAtReset = false;
		let retryEventsAtReset: string[] = [];
		let firstSettled = false;
		let callsAfterTheOldRun: number | undefined;
		/** The agent's history after the left-behind run exited: the reset cleared it, and that run adds nothing to it. */
		let historyAfterTheOldRun: string[] | undefined;
		let nextTurnSettled = false;
		try {
			await withTimeout(held.retryContinuation.held.promise, 10_000, "The failure armed no retry");
			// The retry's own run claims the agent and waits in its model-call gate: no queued claim, nothing sent.
			gate = holdNextModelCall(held.session);
			held.retryContinuation.release.resolve();
			await withTimeout(gate.entered, 10_000, "The retry's run did not reach its gate");
			held.session.agent.reset();
			settledAtReset = await held
				.when(() => held.retryEvents.length >= 2, "The retry did not settle at the reset", 5_000)
				.then(
					() => true,
					() => false,
				);
			retryEventsAtReset = [...held.retryEvents];
			gate.open("send");
			firstSettled = await settlesWithin(first);
			await settlesWithin(held.session.waitForIdle());
			callsAfterTheOldRun = held.mock.calls.length;
			historyAfterTheOldRun = held.session.agent.state.messages.map(message =>
				message.role === "assistant"
					? `assistant ${message.stopReason}: ${message.errorMessage ?? ""}`
					: message.role,
			);
			nextTurnSettled = await settlesWithin(
				held.session.prompt("Next turn.").then(() => held.session.waitForIdle()),
			);
		} finally {
			gate?.open("stop");
			held.releaseAll();
			await settlesWithin(first);
		}
		const [start, end, ...rest] = retryEventsAtReset;
		expect({
			settledAtReset,
			start,
			endedWithoutRecovery: end?.startsWith("end 1: ") === true && end !== "end 1: success",
			rest,
			firstSettled,
			callsAfterTheOldRun,
			historyAfterTheOldRun,
			nextTurnSettled,
			calls: held.mock.calls.length,
			retrying: held.session.isRetrying,
			last: held.session.getLastAssistantMessage()?.content,
		}).toEqual({
			settledAtReset: true,
			start: "start 1",
			endedWithoutRecovery: true,
			rest: [],
			firstSettled: true,
			callsAfterTheOldRun: 1,
			historyAfterTheOldRun: [],
			nextTurnSettled: true,
			calls: 2,
			retrying: false,
			last: [{ type: "text", text: "Next answer." }],
		});
	});

	it("keeps the retry open through an external assistant reply with output during its backoff, and lets the retry's own outcome end it", async () => {
		const held = createEndHoldingSession([{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered."] }], []);
		held.retryContinuation.hold = true;
		const externalSeen = Promise.withResolvers<void>();
		held.session.subscribe(event => {
			if (event.type === "message_end" && carries([event.message], "An external reply.")) externalSeen.resolve();
		});
		const first = held.session.prompt("First task.");
		let settled = false;
		let atExternal: { retrying: boolean; retryEvents: string[] } | undefined;
		try {
			await withTimeout(held.retryContinuation.held.promise, 10_000, "The failure armed no retry");
			// An assistant reply from outside the agent's runs, with output, arrives while the retry waits. It settles nothing;
			// it stays in the history, and the retry's own request sends the task's input again without it.
			held.session.agent.emitExternalEvent({
				type: "message_end",
				message: assistantMessage({
					content: [{ type: "text", text: "An external reply." }],
					timestamp: Date.now(),
				}),
			});
			await withTimeout(externalSeen.promise, 10_000, "The external reply was not handled");
			atExternal = { retrying: held.session.isRetrying, retryEvents: [...held.retryEvents] };
			held.retryContinuation.release.resolve();
			settled = await settlesWithin(first.then(() => held.session.waitForIdle()));
		} finally {
			held.releaseAll();
			await settlesWithin(first);
		}
		const retryRequest = held.mock.calls[1]?.context.messages ?? [];
		expect({
			atExternal,
			settled,
			retrying: held.session.isRetrying,
			calls: held.mock.calls.length,
			retryRequestCarriesTask: carries(retryRequest, "First task."),
			retryRequestCarriesExternal: carries(retryRequest, "An external reply."),
			contextCarriesExternal: carries(held.session.agent.state.messages, "An external reply."),
			// The retry's own outcome ends it: its run answered.
			retryEvents: held.retryEvents,
			last: held.session.getLastAssistantMessage()?.content,
			kept: held.session.unresolvedRetryFailure,
		}).toEqual({
			atExternal: { retrying: true, retryEvents: ["start 1"] },
			settled: true,
			retrying: false,
			calls: 2,
			retryRequestCarriesTask: true,
			retryRequestCarriesExternal: false,
			contextCarriesExternal: true,
			retryEvents: ["start 1", "end 1: success"],
			last: [{ type: "text", text: "Recovered." }],
			kept: undefined,
		});
	});

	it("lets a continuation already running as the retry starts serve the retry when an external reply arrived during its backoff", async () => {
		const held = createEndHoldingSession(
			[{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Second answer."] }, { content: ["Recovered."] }],
			[],
		);
		held.retryContinuation.hold = true;
		const externalSeen = Promise.withResolvers<void>();
		held.session.subscribe(event => {
			if (event.type === "message_end" && carries([event.message], "An external reply.")) externalSeen.resolve();
		});
		const first = held.session.prompt("First task.");
		let settled = false;
		let second: Promise<void> | undefined;
		try {
			await withTimeout(held.retryContinuation.held.promise, 10_000, "The failure armed no retry");
			held.session.agent.emitExternalEvent({
				type: "message_end",
				message: assistantMessage({
					content: [{ type: "text", text: "An external reply." }],
					timestamp: Date.now(),
				}),
			});
			await withTimeout(externalSeen.promise, 10_000, "The external reply was not handled");
			// A continuation of the task takes a follow-up after the external reply and holds in its model call: it is
			// running when the retry's continuation starts.
			const gate = holdNextModelCall(held.session);
			second = held.continueTask("Second request.");
			await withTimeout(gate.entered, 10_000, "The follow-up's continuation did not reach its model call");
			held.retryContinuation.release.resolve();
			// The retry's continuation, past its delay, finds the running continuation before that run's request goes out.
			// A real wait: past the hold, the delay runs on the real scheduler, and the scheduler emits nothing as a
			// continuation finds another running (it joins it or waits for it) for this test to await.
			await Bun.sleep(50);
			gate.open("send");
			settled = await settlesWithin(Promise.all([first, second]).then(() => held.session.waitForIdle()));
		} finally {
			held.releaseAll();
			await settlesWithin(first);
		}
		const requests = held.mock.calls.map(call => ({
			task: carries(call.context.messages, "First task."),
			external: carries(call.context.messages, "An external reply."),
			followUp: carries(call.context.messages, "Second request."),
		}));
		expect({
			settled,
			retrying: held.session.isRetrying,
			// One run answers both: its request carries the task's input, the external reply the follow-up came after, and
			// the follow-up, as a reload's history holds them.
			requests,
			retryEvents: held.retryEvents,
			last: held.session.getLastAssistantMessage()?.content,
			kept: held.session.unresolvedRetryFailure,
		}).toEqual({
			settled: true,
			retrying: false,
			requests: [
				{ task: true, external: false, followUp: false },
				{ task: true, external: true, followUp: true },
			],
			retryEvents: ["start 1", "end 1: success"],
			last: [{ type: "text", text: "Second answer." }],
			kept: undefined,
		});
	});

	it("lets the retry's own request decide it when an external assistant reply with output arrives during its backoff and a record after it leaves a valid continuation tail", async () => {
		const held = createEndHoldingSession([{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered."] }], []);
		held.retryContinuation.hold = true;
		const recordSeen = Promise.withResolvers<void>();
		held.session.subscribe(event => {
			if (event.type === "message_end" && carries([event.message], "A record after the external reply.")) {
				recordSeen.resolve();
			}
		});
		const first = held.session.prompt("First task.");
		let settled = false;
		let atRecord: { retrying: boolean; retryEvents: string[] } | undefined;
		try {
			await withTimeout(held.retryContinuation.held.promise, 10_000, "The failure armed no retry");
			// An external assistant reply with output arrives while the retry waits, then a record from outside the runs (as
			// the session records one with no turn): the history ends in that record, a valid continuation tail.
			held.session.agent.emitExternalEvent({
				type: "message_end",
				message: assistantMessage({
					content: [{ type: "text", text: "An external reply." }],
					timestamp: Date.now(),
				}),
			});
			held.session.agent.emitExternalEvent({
				type: "message_end",
				message: {
					role: "custom",
					customType: "external-record-test",
					content: "A record after the external reply.",
					display: true,
					attribution: "agent",
					timestamp: Date.now(),
				},
			});
			await withTimeout(recordSeen.promise, 10_000, "The record after the external reply was not handled");
			atRecord = { retrying: held.session.isRetrying, retryEvents: [...held.retryEvents] };
			held.retryContinuation.release.resolve();
			settled = await settlesWithin(first.then(() => held.session.waitForIdle()));
		} finally {
			held.releaseAll();
			await settlesWithin(first);
		}
		expect({
			atRecord,
			settled,
			retrying: held.session.isRetrying,
			// The retry's continuation dispatched its own request: the external reply settled nothing.
			calls: held.mock.calls.length,
			retryEvents: held.retryEvents,
			last: held.session.getLastAssistantMessage()?.content,
		}).toEqual({
			atRecord: { retrying: true, retryEvents: ["start 1"] },
			settled: true,
			retrying: false,
			calls: 2,
			retryEvents: ["start 1", "end 1: success"],
			last: [{ type: "text", text: "Recovered." }],
		});
	});

	/** The foreign run of each sweep case: another run of the session, and where it is when the failure is decided. */
	const SWEEP_FOREIGN_RUNS = [
		"none",
		"ends before the check",
		"in its gate at the check, then stops",
		"in its gate at the check, then throws",
		"in its gate at the check, then sends and answers",
		"in its gate at the check, then sends and gets a 503",
	] as const;
	const SWEEP_CASES = (["no retry open", "the retry's own run failed"] as const).flatMap(start =>
		SWEEP_FOREIGN_RUNS.flatMap(foreign =>
			(["answers", "503"] as const).map(retryReply => ({ start, foreign, retryReply })),
		),
	);

	it.each(SWEEP_CASES)(
		"sweep: $start; foreign run $foreign; the retry's request $retryReply",
		async ({ start, foreign, retryReply }) => {
			const retryOpen = start === "the retry's own run failed";
			const maxRetries = 2;
			let foreignCall = false;
			let taskCalls = 0;
			const handler: MockHandler = () => {
				if (foreignCall) {
					foreignCall = false;
					return foreign.endsWith("503") ? { throw: RETRIABLE_SERVER_ERROR } : { content: ["Foreign answer."] };
				}
				taskCalls++;
				if (taskCalls <= (retryOpen ? 2 : 1)) return { throw: RETRIABLE_SERVER_ERROR };
				return retryReply === "answers" ? { content: ["Recovered."] } : { throw: RETRIABLE_SERVER_ERROR };
			};
			// The failure decided is the first request's (no retry open) or the retry's own run's (the second run to end).
			const held = createEndHoldingSession(
				Array.from({ length: 12 }, () => handler),
				[retryOpen ? 1 : 0],
				{ maxRetries },
			);
			const first = held.session.prompt("First task.");
			let settled = false;
			let gate: HeldModelCall | undefined;
			try {
				await withTimeout(held.ends[0]!.held.promise, 10_000, "The failure's end was not held");
				if (foreign !== "none") {
					gate = holdNextModelCall(held.session);
					await startOtherRun(held.session, "Foreign request.");
					await withTimeout(gate.entered, 10_000, "The foreign run did not reach its gate");
				}
				if (gate && foreign === "ends before the check") {
					gate.open("stop");
					await held.when(
						() => held.settledEnds.some(messages => carries(messages, "Foreign request.")),
						"The foreign run's end did not settle",
					);
				}
				held.ends[0]!.release.resolve();
				if (gate && foreign !== "ends before the check") {
					await held.when(
						() =>
							held.settledEnds.filter(messages => !carries(messages, "Foreign request.")).length >=
							(retryOpen ? 2 : 1),
						"The failure's end did not settle",
					);
					if (foreign.endsWith("stops")) gate.open("stop");
					else if (foreign.endsWith("throws")) gate.open("throw");
					else {
						foreignCall = true;
						gate.open("send");
					}
				}
				settled = await settlesWithin(
					first.then(() => held.session.waitForIdle()),
					15_000,
				);
			} finally {
				gate?.open("stop");
				held.releaseAll();
				await settlesWithin(first);
			}
			const events = [...held.retryEvents];
			const attempts = events.map(event => Number(/^(?:start|end) (\d+)/.exec(event)?.[1] ?? 0));
			const last = held.session.getLastAssistantMessage();
			const failed = last?.stopReason !== "stop";
			const keeps503 = [held.session.unresolvedRetryFailure?.error.errorMessage, last?.errorMessage].some(text =>
				text?.includes(RETRIABLE_SERVER_ERROR),
			);
			expect({
				events,
				settled,
				retrying: held.session.isRetrying,
				sequences: formsRetrySequences(events),
				attemptsWithinBudget: attempts.every(attempt => attempt <= maxRetries),
				// The task's first request, the retries its budget allows, and the foreign run's one request.
				callsWithinBound: held.mock.calls.length <= 1 + maxRetries + 1,
				failedTaskKeeps503: !failed || keeps503,
			}).toEqual({
				events: expect.any(Array),
				settled: true,
				retrying: false,
				sequences: true,
				attemptsWithinBudget: true,
				callsWithinBound: true,
				failedTaskKeeps503: true,
			});
		},
	);

	// Review of 9bf9797e (OpenAI family, P2): an older saga's close, delayed past a newer turn's input, wrote the
	// older failure after that input. The probe holds the exhausted saga's terminal write (a seam in
	// `pendingRequestCaptures`, where the write waits) until a newer core prompt has been answered.
	it("writes no older failure onto the transcript after a newer turn's input", async () => {
		const held = createEndHoldingSession(
			[{ throw: RETRIABLE_SERVER_ERROR }, { throw: RETRIABLE_SERVER_ERROR }, { content: ["Newer success."] }],
			[],
			{ maxRetries: 1 },
		);
		const oldWrite = Promise.withResolvers<void>();
		const releaseWrite = Promise.withResolvers<void>();
		let budgetFailure: AssistantMessage | undefined;
		held.session.subscribe(event => {
			if (event.type !== "message_end") return;
			const { message } = event;
			if (message.role !== "assistant" || message.stopReason !== "error" || budgetFailure) return;
			if (held.mock.calls.length < 2) return;
			budgetFailure = message;
			// The seam the terminal write waits on (`settleRequestCapture`), installed on the failure itself.
			requestCapture.pendingRequestCaptures.set(message, {
				finish: async () => {
					oldWrite.resolve();
					await releaseWrite.promise;
				},
			} as never);
		});
		const first = held.session.prompt("First task.");
		let settled = false;
		try {
			await withTimeout(oldWrite.promise, 10_000, "The exhausted saga's terminal write was not held");
			await held.session.agent.waitForIdle();
			void held.session.agent.prompt("Independent newer input").catch(() => {});
			await held.when(() => held.mock.calls.length === 3, "The newer turn did not run");
			await held.when(
				() => held.settledEnds.some(messages => carries(messages, "Independent newer input")),
				"The newer turn did not end",
			);
			releaseWrite.resolve();
			settled = await settlesWithin(first.then(() => held.session.waitForIdle()));
		} finally {
			releaseWrite.resolve();
			held.releaseAll();
			await settlesWithin(first);
			await settlesWithin(held.session.waitForIdle());
		}
		// The transcript as it was written, not as a rebuild presents it: the order is the defect.
		const written = (await Bun.file(held.sessionManager.getSessionFile()!).text())
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as { message?: { role?: string; stopReason?: string } });
		const newerInput = written.findIndex(entry => JSON.stringify(entry).includes("Independent newer input"));
		const failureAfterTheInput = written
			.slice(newerInput + 1)
			.some(entry => entry.message?.role === "assistant" && entry.message.stopReason === "error");
		expect({ settled, newerInputPresent: newerInput >= 0, failureAfterTheInput }).toEqual({
			settled: true,
			newerInputPresent: true,
			failureAfterTheInput: false,
		});
	});

	/** The session file's entries in the order they were written: the order is what a reader of the file sees. */
	async function writtenEntries(
		sessionManager: SessionManager,
	): Promise<{ message?: { content?: unknown; stopReason?: string } }[]> {
		return (await Bun.file(sessionManager.getSessionFile()!).text())
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as { message?: { content?: unknown; stopReason?: string } });
	}

	// A cancelled retry's close writes the failed attempt, then its abort record, across the attempt's waits. A newer
	// turn's input stored while the attempt's write waited gets no abort record after it: there it reads as that
	// turn's outcome. The control writes the abort record once.
	for (const newerInput of [false, true]) {
		it(`keeps a cancelled retry's abort record on its own input (newer input: ${newerInput})`, async () => {
			const held = createEndHoldingSession([{ throw: RETRIABLE_SERVER_ERROR }], []);
			const inputWritten = Promise.withResolvers<void>();
			held.session.subscribe(event => {
				if (event.type !== "auto_retry_start") return;
				held.session.abortRetry();
				queueMicrotask(() => {
					if (newerInput) {
						held.sessionManager.appendMessage({
							role: "user",
							content: "Input after cancellation",
							timestamp: Date.now(),
						});
					}
					inputWritten.resolve();
				});
			});
			await held.session.prompt("First task.");
			await withTimeout(inputWritten.promise, 5000, "The retry never started");
			await held.session.waitForIdle();
			expect(held.retryEvents).toEqual(["start 1", "end 1: Retry cancelled"]);
			const entries = await writtenEntries(held.sessionManager);
			const input = entries.findIndex(entry => entry.message?.content === "Input after cancellation");
			const aborts = entries.flatMap((entry, index) => (entry.message?.stopReason === "aborted" ? [index] : []));
			if (newerInput) {
				expect(input).toBeGreaterThan(0);
				expect(aborts.filter(index => index > input)).toEqual([]);
			} else {
				expect(aborts).toHaveLength(1);
			}
		});
	}

	// A retry policy writes the failed attempt it retries after the attempt's request capture settles. A newer turn's
	// input stored while that capture is held gets no old failure after it. The control writes the failure once.
	for (const newerInput of [false, true]) {
		it(`writes no pending retry's failure after a newer turn's input (newer input: ${newerInput})`, async () => {
			const held = createEndHoldingSession([{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered."] }], []);
			const writeHeld = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			held.session.subscribe(event => {
				if (
					event.type !== "message_end" ||
					event.message.role !== "assistant" ||
					event.message.stopReason !== "error"
				) {
					return;
				}
				requestCapture.pendingRequestCaptures.set(event.message, {
					finish: async () => {
						writeHeld.resolve();
						await release.promise;
					},
				} as never);
			});
			const prompt = held.session.prompt("First task.");
			try {
				await withTimeout(writeHeld.promise, 5000, "The retry policy did not reach its write");
				expect(held.mock.calls).toHaveLength(1);
				if (newerInput) {
					held.sessionManager.appendMessage({
						role: "user",
						content: "Input after the policy began",
						timestamp: Date.now(),
					});
				}
			} finally {
				release.resolve();
				await prompt;
				await held.session.waitForIdle();
			}
			const entries = await writtenEntries(held.sessionManager);
			const input = entries.findIndex(entry => entry.message?.content === "Input after the policy began");
			const failures = entries.flatMap((entry, index) => (entry.message?.stopReason === "error" ? [index] : []));
			if (newerInput) {
				expect(input).toBeGreaterThan(0);
				expect(failures.filter(index => index > input)).toEqual([]);
			} else {
				expect(failures).toHaveLength(1);
			}
		});
	}
});
