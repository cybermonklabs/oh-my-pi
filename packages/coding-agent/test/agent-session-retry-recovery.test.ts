import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import {
	type ApiKey,
	type AssistantRetryRecovery,
	type SimpleStreamOptions,
	streamSimple,
	unregisterCustomApis,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resolveAssistantErrorPresentation } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-render-helpers";
import { MEMORY_PUBLICATION_REFUSAL } from "@oh-my-pi/pi-coding-agent/memory-backend/publication";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SILENT_ABORT_MARKER, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { PROVIDER_REFUSAL_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMessage, type SessionOptions, sonnet, useSessionHarness } from "./helpers/agent-session-9";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { refuseFirstPreparation } from "../../agent/test/helpers/queued-message-preparation";
import { refusalRows, refusingAdmission } from "../../ai/test/helpers/refusing-admission";
import { collectRetries } from "./helpers/queued-message-fixtures";

type AutoRetryEndEvent = Extract<AgentSessionEvent, { type: "auto_retry_end" }>;

const RATE_LIMIT_ERROR =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}} retry-after-ms=11180000';
const SOCKET_CLOSE_MID_STREAM =
	"The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
const RETRIABLE_SERVER_ERROR = "503 service unavailable: overloaded_error";
const CODEX_STEER_REJECTION =
	"Codex error event: The experimental native turn lane cannot accept stateful WebSocket messages while a native turn is running. Start a new independent response.create turn instead. (code=unsupported_native_inflight_message)";
const CREDENTIAL_NOTE = "rate-limited; switched account; retried";

function resolveInitialApiKey(apiKey: ApiKey | undefined): string {
	const resolved = typeof apiKey === "function" ? apiKey({ lastChance: false, error: undefined }) : apiKey;
	const bearer =
		typeof resolved === "string" ? resolved : resolved && "apiKey" in resolved ? resolved.apiKey : undefined;
	if (typeof bearer !== "string") throw new Error("Expected API key to be resolved before streaming");
	return bearer;
}

function assistantEntries(sessionManager: SessionManager) {
	return sessionManager
		.getEntries()
		.flatMap(entry =>
			entry.type === "message" && entry.message.role === "assistant" ? [{ entry, message: entry.message }] : [],
		);
}

function errorEntries(sessionManager: SessionManager) {
	return assistantEntries(sessionManager).filter(candidate => candidate.message.stopReason === "error");
}

function expectAssistantText(sessionManager: SessionManager, text: string) {
	const found = assistantEntries(sessionManager).find(candidate =>
		candidate.message.content.some(block => block.type === "text" && block.text === text),
	);
	expect(found).toBeDefined();
	return found!;
}

function expectRecoveredExcludedFromModelContext(sessionManager: SessionManager): void {
	const { messages } = sessionManager.buildSessionContext();
	expect(messages.map(message => message.role)).toEqual(["user", "assistant"]);
	expect(messages.at(-1)).toMatchObject({
		stopReason: "stop",
		content: [{ type: "text", text: "recovered after credential switch" }],
	});
}

describe("AgentSession retry recovery", () => {
	const harness = useSessionHarness({ anthropic: "anthropic-test-key" });
	beforeEach(() => {
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * A file-backed session with fast retries, registry-resolved keys, the default role pinned
	 * to the session model, and a virtual scheduler clock; collects `auto_retry_end` events.
	 */
	function start(options: SessionOptions & { retry?: Record<string, unknown> } = {}) {
		const sessionManager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
		harness.defer(() => sessionManager.close());
		const created = harness.create({
			...options,
			sessionManager,
			defaultRole: true,
			settings: {
				"compaction.enabled": false,
				"retry.baseDelayMs": 5,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
				...options.retry,
			},
			agent: { getApiKey: model => harness.registry.resolver(model, created.agent.sessionId) },
		});
		mockSchedulerWaitWithClock();
		const retryEndEvents: AutoRetryEndEvent[] = [];
		created.session.subscribe(event => {
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});
		/** The person's prompt: outside input, which after an accepted refusal still starts a run. */
		const prompt = async (text: string) => {
			await created.session.prompt(text, { origin: "outside" });
			await created.session.waitForIdle();
			await sessionManager.flush();
		};
		return { ...created, sessionManager, retryEndEvents, prompt };
	}

	it("waitForIdle waits for retry recovery event delivery", async () => {
		const { session, sessionManager, retryEndEvents } = start({
			mock: { responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered after retry."] }] },
			retry: { "features.unexpectedStopDetection": "none" },
		});
		const recordStarted = Promise.withResolvers<void>();
		const resumeRecord = Promise.withResolvers<void>();
		const patchEntries = sessionManager.patchEntries.bind(sessionManager);
		vi.spyOn(sessionManager, "patchEntries").mockImplementation(async patches => {
			recordStarted.resolve();
			await resumeRecord.promise;
			await patchEntries(patches);
		});
		let idleResolved = false;
		const completion = (async () => {
			await session.prompt("Recover from the transient failure.");
			await session.waitForIdle();
			idleResolved = true;
		})();

		try {
			await Promise.race([recordStarted.promise, completion]);
			// Drain runnable work without releasing the recovery persistence gate.
			const nextImmediate = Promise.withResolvers<void>();
			setImmediate(nextImmediate.resolve);
			await nextImmediate.promise;
			expect(idleResolved).toBe(false);
			expect(retryEndEvents).toEqual([]);
		} finally {
			resumeRecord.resolve();
			await completion;
		}
		expect(retryEndEvents).toEqual([expect.objectContaining({ success: true, attempt: 1 })]);
	});

	it("marks a recovered credential retry, emits and persists it durably, and excludes it only from model context", async () => {
		harness.auth.keys.removeRuntime("anthropic");
		await harness.auth.credentials.set("anthropic", [
			{ type: "api_key", key: "anthropic-key-1" },
			{ type: "api_key", key: "anthropic-key-2" },
		]);
		const mock = createMockModel({
			responses: [{ throw: RATE_LIMIT_ERROR }, { content: ["recovered after credential switch"] }],
		});
		const requestedKeys: string[] = [];
		const { sessionManager, retryEndEvents, prompt } = start({
			streamFn: (model, context, options) => {
				requestedKeys.push(resolveInitialApiKey(options?.apiKey));
				return mock.stream(model, context, options);
			},
			retry: { "retry.modelFallback": true },
		});
		await prompt("Trigger account rate limit recovery");

		expect(new Set(requestedKeys)).toEqual(new Set(["anthropic-key-1", "anthropic-key-2"]));
		expect(retryEndEvents).toEqual([expect.objectContaining({ success: true, attempt: 1 })]);
		const [recoveredEntry] = errorEntries(sessionManager);
		const successful = expectAssistantText(sessionManager, "recovered after credential switch").message;
		const marker = recoveredEntry.message.retryRecovery!;
		expect(marker).toMatchObject({
			kind: "auto-retry",
			status: "recovered",
			attempt: 1,
			recovery: "credential",
			note: CREDENTIAL_NOTE,
			recoveredAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
			supersededBy: { provider: successful.provider, model: successful.model, timestamp: successful.timestamp },
		});
		expect(retryEndEvents[0].retryErrors).toEqual([
			expect.objectContaining({
				entryId: recoveredEntry.entry.id,
				persistenceKey: expect.any(String),
				note: CREDENTIAL_NOTE,
				retryRecovery: marker,
			}),
		]);
		expectRecoveredExcludedFromModelContext(sessionManager);
		const transcript = sessionManager.buildSessionContext({ transcript: true }).messages;
		expect(transcript.map(message => message.role)).toEqual(["user", "assistant", "assistant"]);

		const reloaded = await SessionManager.open(
			sessionManager.getSessionFile()!,
			harness.dir.join("sessions"),
			undefined,
			{ suppressBreadcrumb: true },
		);
		harness.defer(() => reloaded.close());
		expect(errorEntries(reloaded)[0].message.retryRecovery).toMatchObject({
			status: "recovered",
			recovery: "credential",
			note: CREDENTIAL_NOTE,
		});
		expectRecoveredExcludedFromModelContext(reloaded);
	});

	it("waits through a local busy overlap before continuing an automatic retry", async () => {
		const { agent, mock, retryEndEvents, prompt } = start({
			mock: { responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["recovered after local overlap"] }] },
		});
		const continueAgent = agent.continue.bind(agent);
		const continueSpy = vi
			.spyOn(agent, "continue")
			.mockImplementationOnce(async () => {
				throw new AgentBusyError();
			})
			.mockImplementation(continueAgent);
		await prompt("Recover after a local continuation overlap");

		expect(continueSpy).toHaveBeenCalledTimes(2);
		expect(mock.calls).toHaveLength(2);
		expect(retryEndEvents).toEqual([expect.objectContaining({ success: true, attempt: 1 })]);
		expect(agent.state.messages.at(-1)).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "recovered after local overlap" }],
		});
	});

	it("does not issue another provider request when a retry races session abort", async () => {
		const { session, agent, mock, prompt } = start({
			mock: { responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["resumed on request"] }] },
			retry: { "retry.maxRetries": 4 },
		});
		const abortCompleted = Promise.withResolvers<void>();
		const unsubscribeAbort = agent.subscribe(event => {
			if (event.type === "agent_end") void session.abort().then(abortCompleted.resolve, abortCompleted.reject);
		});

		await session.prompt("Stop after the provider failure");
		await abortCompleted.promise;
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		unsubscribeAbort();
		await prompt("Resume explicitly after abort");
		expect(mock.calls).toHaveLength(2);
		expect(agent.state.messages.at(-1)).toMatchObject({ content: [{ type: "text", text: "resumed on request" }] });
	});

	it("collapses exhausted retries into one terminal error naming the spent budget", async () => {
		const { sessionManager, mock, retryEndEvents, prompt } = start({
			mock: { responses: [{ throw: RETRIABLE_SERVER_ERROR }, { throw: RETRIABLE_SERVER_ERROR }] },
		});
		vi.spyOn(Date, "now").mockReturnValue(1_750_000_000_000);
		await prompt("Exhaust retry attempts");

		const supersededMarker = { status: "superseded", attempt: 1 };
		expect(mock.calls).toHaveLength(2);
		expect(retryEndEvents).toEqual([expect.objectContaining({ success: false, attempt: 1 })]);
		expect(retryEndEvents[0].retryErrors).toEqual([
			expect.objectContaining({ retryRecovery: expect.objectContaining(supersededMarker) }),
		]);
		const errors = errorEntries(sessionManager).map(candidate => candidate.message);
		expect(errors).toHaveLength(2);
		const [superseded, terminal] = errors;
		expect(superseded.retryRecovery).toMatchObject(supersededMarker);
		expect(resolveAssistantErrorPresentation(superseded)).toEqual({ kind: "none" });
		expect(terminal.retryRecovery).toBeUndefined();
		const text = `Retry budget exhausted after 1 retry: ${RETRIABLE_SERVER_ERROR}`;
		expect(terminal.errorMessage).toBe(text);
		expect(resolveAssistantErrorPresentation(terminal)).toEqual({ kind: "full", text, isError: true });
		expect(sessionManager.buildSessionContext().messages.map(message => message.role)).toEqual(["user"]);
	});

	const sonnetToGpt = { primary: sonnet(), fallback: getBundledModel("openai", "gpt-5.5")! };
	const codex = {
		primary: getBundledModel("openai-codex", "gpt-6-astra")!,
		fallback: getBundledModel("openai-codex", "gpt-6.1-sol")!,
	};
	const thinking: MockResponse["content"] = [{ type: "thinking", thinking: "partial plan for the edit" }];
	const drop: MockResponse = { content: thinking, stopReason: "error", errorMessage: SOCKET_CLOSE_MID_STREAM };
	const bareDrop: MockResponse = { stopReason: "error", errorMessage: SOCKET_CLOSE_MID_STREAM };
	const refusal: MockResponse = { ...drop, stopDetails: { type: "refusal" }, errorMessage: "socket is closed" };
	const steer: MockResponse = { content: thinking, stopReason: "error", errorMessage: CODEX_STEER_REJECTION };
	type Route = "primary" | "fallback";
	type RecoveryRow = [string, typeof codex, MockResponse[], number, Route[], number[]?];

	// Statusless wire cuts keep two retries on the model. Classifier refusals have their own
	// bounded same-model retries before walking the chain. Capacity, timeout and failures
	// already retried by a provider still advance the chain immediately.
	// Rest-tuple params keep fn.length 0 so Bun cannot use done for an absent expectedDelays column.
	it.each<RecoveryRow>([
		["socket drop after reasoning retries the same model", sonnetToGpt, [drop], 2, ["primary"]],
		[
			"third socket drop falls through to the chain",
			sonnetToGpt,
			[drop, drop, drop],
			2,
			["primary", "primary", "fallback"],
		],
		["socket drop with no same-model budget uses the chain", sonnetToGpt, [drop], 0, ["fallback"]],
		["socket drop with no streamed content falls back immediately", sonnetToGpt, [bareDrop], 2, ["fallback"]],
		[
			"provider connection error falls back immediately",
			sonnetToGpt,
			[{ stopReason: "error", errorMessage: "Connection error." }],
			2,
			["fallback"],
		],
		[
			"chunked cut retries the same model",
			sonnetToGpt,
			[
				{
					...drop,
					errorMessage: "TransferEncodingError: the chunked response body ended before its terminating chunk",
				},
			],
			2,
			["primary"],
		],
		[
			"wire timeout after reasoning falls back",
			sonnetToGpt,
			[
				{
					...drop,
					errorMessage:
						"upstream connect error or disconnect/reset before headers. reset reason: connection timeout",
				},
			],
			2,
			["fallback"],
		],
		["held retry uses full jitter", sonnetToGpt, [drop], 2, ["primary"], [0]],
		[
			"account-policy wire wording falls back",
			sonnetToGpt,
			[{ ...drop, errorMessage: "permission_error: socket is closed" }],
			2,
			["fallback"],
		],
		[
			"refusal wire wording retries the same model before falling back",
			sonnetToGpt,
			[refusal, refusal, refusal],
			2,
			["primary", "primary", "fallback"],
			[0, 0, 0],
		],
		[
			"unreplayed contentless cut retries",
			sonnetToGpt,
			[{ stopReason: "error", errorMessage: "premature close" }],
			2,
			["primary"],
		],
		[
			"provider failure event falls back",
			sonnetToGpt,
			[
				{
					stopReason: "error",
					errorMessage: "Codex error event: upstream closed the connection (code=model_error)",
				},
			],
			2,
			["fallback"],
		],
		...[
			"500 Internal Server Error: key lookup did not answer within 10s",
			"429 Too Many Requests: rate limit exceeded",
			"529 Overloaded",
			"TooManyRequests: upstream closed the connection",
		].map(
			errorMessage =>
				[
					`immediate fallback: ${errorMessage}`,
					sonnetToGpt,
					[{ stopReason: "error", errorMessage }],
					2,
					["fallback"],
				] satisfies [string, typeof codex, MockResponse[], number, Route[]],
		),
		["Codex steering rejection retries the same model", codex, [steer], 2, ["primary"]],
		["Codex steering rejection with no same-model budget uses the chain", codex, [steer], 0, ["fallback"]],
	])("%s", async (...[_title, models, failures, maxRetries, retryRoutes, expectedDelays]: RecoveryRow) => {
		if (expectedDelays) vi.spyOn(Math, "random").mockReturnValue(0);
		const routes: Record<Route, string> = {
			primary: `${models.primary.provider}/${models.primary.id}`,
			fallback: `${models.fallback.provider}/${models.fallback.id}`,
		};
		harness.auth.keys.setRuntime(models.primary.provider, "primary-test-key");
		harness.auth.keys.setRuntime(models.fallback.provider, "fallback-test-key");
		const script = [...failures, { content: ["recovered"] }].values();
		const mocks = {
			[routes.primary]: createMockModel({
				id: models.primary.id,
				provider: models.primary.provider,
				responses: script,
			}),
			[routes.fallback]: createMockModel({
				id: models.fallback.id,
				provider: models.fallback.provider,
				responses: script,
			}),
		};
		const requestedModels: string[] = [];
		const { session, sessionManager, prompt } = start({
			model: models.primary,
			streamFn: (model, context, options) => {
				const route = `${model.provider}/${model.id}`;
				requestedModels.push(route);
				return mocks[route].stream(model, context, options);
			},
			retry: {
				"retry.maxRetries": maxRetries,
				"retry.modelFallback": true,
				"retry.fallbackChains": { default: [routes.fallback] },
			},
		});
		const fallbackEvents: AgentSessionEvent[] = [];
		const retryStartDelaysMs: number[] = [];
		session.subscribe(event => {
			if (event.type === "retry_fallback_applied") fallbackEvents.push(event);
			if (event.type === "auto_retry_start") retryStartDelaysMs.push(event.delayMs);
		});
		await prompt("Trigger a socket drop");

		expect(requestedModels).toEqual([routes.primary, ...retryRoutes.map(route => routes[route])]);
		expect(fallbackEvents).toHaveLength(retryRoutes.includes("fallback") ? 1 : 0);
		if (expectedDelays) expect(retryStartDelaysMs).toEqual(expectedDelays);
		expectAssistantText(sessionManager, "recovered");
		// A classifier-refused turn is recorded only as a provider_refusal entry, never as an
		// error message, so it has no recovery marker or compact presentation.
		const refusalRecords = sessionManager
			.getEntries()
			.flatMap(entry =>
				entry.type === "custom" && entry.customType === PROVIDER_REFUSAL_CUSTOM_TYPE ? [entry.data] : [],
			);
		expect(refusalRecords).toEqual(
			failures
				.filter(failure => failure.stopDetails?.type === "refusal")
				.map(failure => expect.objectContaining({ stopType: "refusal", errorMessage: failure.errorMessage })),
		);
		const errors = errorEntries(sessionManager).map(candidate => candidate.message);
		const expectedRecovery = retryRoutes.flatMap((route, index) =>
			failures[index].stopDetails?.type === "refusal"
				? []
				: [route === "primary" ? ("plain" as const) : ("model" as const)],
		);
		expect(errors.map(message => message.retryRecovery?.recovery)).toEqual(expectedRecovery);
		if (expectedRecovery.length === 0) return;
		const last = errors.at(-1)!;
		const recoveredOn = new RegExp(
			`^${RegExp.escape(last.errorMessage!.slice(0, 20))}.* — recovered on ${RegExp.escape(routes.fallback)}$`,
		);
		expect(resolveAssistantErrorPresentation(last)).toMatchObject({
			kind: "compact-recovered",
			isError: false,
			...(retryRoutes.at(-1) === "fallback" && { text: expect.stringMatching(recoveredOn) }),
		});
	});

	it("ends on the retry budget when wire cuts persist past the fallback chain", async () => {
		harness.auth.keys.setRuntime(sonnetToGpt.fallback.provider, "fallback-test-key");
		const primary = `${sonnetToGpt.primary.provider}/${sonnetToGpt.primary.id}`;
		const fallback = `${sonnetToGpt.fallback.provider}/${sonnetToGpt.fallback.id}`;
		const script = Array.from({ length: 8 }, () => drop).values();
		const mocks = {
			[primary]: createMockModel({
				id: sonnetToGpt.primary.id,
				provider: sonnetToGpt.primary.provider,
				responses: script,
			}),
			[fallback]: createMockModel({
				id: sonnetToGpt.fallback.id,
				provider: sonnetToGpt.fallback.provider,
				responses: script,
			}),
		};
		const requested: string[] = [];
		const { prompt } = start({
			model: sonnetToGpt.primary,
			streamFn: (model, context, options) => {
				const route = `${model.provider}/${model.id}`;
				requested.push(route);
				return mocks[route].stream(model, context, options);
			},
			retry: {
				"retry.maxRetries": 2,
				"retry.modelFallback": true,
				"retry.fallbackChains": { default: [fallback] },
			},
		});
		await prompt("Keep failing on the wire");
		expect(requested).toEqual([primary, primary, primary, fallback, fallback]);
	});

	const recovered = (note: string, model?: string): AssistantRetryRecovery => ({
		kind: "auto-retry",
		status: "recovered",
		attempt: 1,
		recoveredAt: "2026-07-04T00:00:00.000Z",
		recovery: "model",
		note,
		supersededBy: model === undefined ? undefined : { timestamp: 2, provider: "test", model },
	});
	const modelNote = "rate-limited; switched model; retried";
	const longModel = "backup-with-a-long-model-identifier-".repeat(4);
	it.each<[string, string | undefined, AssistantRetryRecovery, Record<string, unknown>]>([
		[
			"older entry without reason or replacement keeps its note",
			undefined,
			recovered(modelNote),
			{ text: modelNote },
		],
		[
			"model recovery without error text keeps its saved reason",
			undefined,
			recovered(modelNote, "backup"),
			{ text: `${modelNote} — recovered on test/backup` },
		],
		[
			"error stays visible when the model identifier needs truncation",
			"503 upstream unavailable",
			recovered("switched model; retried", longModel),
			{
				text: expect.stringContaining("503 upstream unavailable — recovered on test/backup"),
				outcome: `recovered on test/${longModel}`,
			},
		],
	])("presentation: %s", (_title, errorMessage, retryRecovery, expected) => {
		const message = assistantMessage(sonnet(), [], { stopReason: "error", errorMessage, retryRecovery });
		expect(resolveAssistantErrorPresentation(message)).toMatchObject({
			kind: "compact-recovered",
			isError: false,
			...expected,
		});
	});

	it("presentation: maps unrecovered errors and silent aborts", () => {
		const error = assistantMessage(sonnet(), [], { stopReason: "error", errorMessage: "503 service unavailable" });
		expect(resolveAssistantErrorPresentation(error)).toEqual({
			kind: "full",
			text: "503 service unavailable",
			isError: true,
		});
		const abort = assistantMessage(sonnet(), [], { stopReason: "aborted", errorMessage: SILENT_ABORT_MARKER });
		expect(resolveAssistantErrorPresentation(abort)).toEqual({ kind: "none" });
	});

	it("retries a refusal worded as a wire failure immediately before walking the chain", async () => {
		const primary = sonnet();
		const fallback = getBundledModel("openai", "gpt-4o-mini");
		if (!fallback) throw new Error("Expected the bundled fallback model");
		harness.auth.keys.setRuntime(fallback.provider, "test-key");
		const selector = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;
		const requested: string[] = [];
		const delays: number[] = [];
		const fallbacks: string[] = [];
		const primaryMock = createMockModel({ provider: primary.provider, id: primary.id });
		const fallbackMock = createMockModel({ provider: fallback.provider, id: fallback.id });
		const refusal: MockResponse = {
			content: [{ type: "thinking", thinking: "partial plan for the edit" }],
			stopReason: "error",
			stopDetails: { type: "refusal" },
			errorMessage: "socket is closed",
		};
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		const { session, prompt } = start({
			retry: {
				"retry.modelFallback": true,
				"retry.maxRetries": 3,
				"retry.fallbackChains": { default: [selector(fallback)] },
			},
			streamFn: (model, context, options) => {
				requested.push(selector(model));
				const mock = selector(model) === selector(primary) ? primaryMock : fallbackMock;
				mock.push(selector(model) === selector(primary) ? refusal : { content: ["recovered on fallback"] });
				return mock.stream(model, context, options);
			},
		});
		session.subscribe(event => {
			if (event.type === "auto_retry_start") delays.push(event.delayMs);
			if (event.type === "retry_fallback_applied") fallbacks.push(event.to);
		});
		await prompt("Recover from a refusal worded as a wire failure");
		expect(requested).toEqual([selector(primary), selector(primary), selector(primary), selector(fallback)]);
		expect(fallbacks).toEqual([selector(fallback)]);
		expect(delays).toEqual([0, 0, 0]);
	});

	describe("a turn its own admission refused", () => {
		const HELD_SOURCE = "retry-recovery-held-turn";
		afterEach(() => {
			unregisterCustomApis(HELD_SOURCE);
		});

		/** A session whose main requests go through pi-ai's `streamSimple` to `provider`, behind `beforeDispatch`. */
		function heldSession(provider: MockModel, beforeDispatch: () => void) {
			registerMockApi(HELD_SOURCE);
			const started = start({
				retry: { "features.unexpectedStopDetection": "none" },
				streamFn: (_model, context, options) => streamSimple(provider, context, { ...options, beforeDispatch }),
			});
			return { ...started, retries: collectRetries(started.session) };
		}

		// Failure mode: a refusal of the turn's request by its own admission, worded as a transient provider failure,
		// is retried as one, and the retry sends the refused turn once the admission passes.
		it.each(
			refusalRows(Object.assign(new Error(RETRIABLE_SERVER_ERROR), { status: 503 }), [
				"a transient-looking Error",
				"a transient-looking string",
				"undefined",
			]).slice(0, 2),
		)(
			"ends a turn its admission refused with %s without retrying it, then answers the next prompt",
			async (_, refusal) => {
				const provider = createMockModel({ handler: { content: ["answered the next prompt"] } });
				const admission = refusingAdmission(refusal);
				const { session, prompt, retries } = heldSession(provider, admission.beforeDispatch);
				await prompt("Refused by its admission.");
				expect(retries).toEqual([]);
				expect(provider.calls).toHaveLength(0);
				expect(admission.calls()).toBe(1);
				expect(session.agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					errorMessage: RETRIABLE_SERVER_ERROR,
				});
				// A later explicit request is a new request.
				await prompt("Next prompt.");
				expect(provider.calls).toHaveLength(1);
				expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			},
		);

		// Failure mode: an admission that throws once the turn was cancelled is read as a refusal, or its transient
		// wording schedules a retry of the cancelled turn.
		it("ends a turn cancelled before its admission throws as cancelled, without retrying it", async () => {
			const provider = createMockModel({ handler: { content: ["answered the next prompt"] } });
			const live: { cancel?: () => void } = {};
			const { session, agent, prompt, retries } = heldSession(provider, () => {
				live.cancel?.();
				throw Object.assign(new Error(RETRIABLE_SERVER_ERROR), { status: 503 });
			});
			// The user interrupts the turn: the session's abort begins, and the request's signal aborts, before the
			// admission throws.
			live.cancel = () => {
				void session.abort({ reason: USER_INTERRUPT_LABEL });
				agent.abort();
			};
			await prompt("Cancelled at its admission.");
			expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
			expect(session.agent.state.messages.at(-1)).not.toHaveProperty("errorDispatchRefused");
			expect(retries).toEqual([]);
			expect(provider.calls).toHaveLength(0);
		});

		it("still retries a real transient provider failure of a turn its admission admitted", async () => {
			const provider = createMockModel({
				responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered after retry."] }],
			});
			let admissions = 0;
			const { session, prompt, retries } = heldSession(provider, () => {
				admissions++;
			});
			await prompt("Recover from the transient failure.");
			expect(retries).toHaveLength(1);
			expect(provider.calls).toHaveLength(2);
			expect(admissions).toBe(2);
			expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		});

		// Failure mode: a before-model-call hook refuses the call before any stream exists, and its refusal, worded as a
		// transient failure or carrying no value at all, is retried as a provider failure or ends without its terminal
		// state, so recovery reads the refusal by its text.
		it.each(
			refusalRows(Object.assign(new Error(RETRIABLE_SERVER_ERROR), { status: 503 }), [
				"a transient-looking Error",
				"a transient-looking string",
				"undefined",
			]),
		)(
			"ends a turn a before-model-call hook refused with %s before any stream, without retrying it",
			async (_, refusal, errorMessage) => {
				const { session, agent, mock, prompt } = start({
					retry: { "features.unexpectedStopDetection": "none" },
					mock: { handler: { content: ["answered the next prompt"] } },
				});
				const retries = collectRetries(session);
				let asked = 0;
				agent.addBeforeModelCallHook((_signal, _context, onRefusal) => {
					if (++asked > 1) return;
					onRefusal?.(refusal);
					throw refusal;
				});
				await prompt("Refused before any stream.");
				expect(retries).toEqual([]);
				expect(mock.calls).toHaveLength(0);
				expect(asked).toBe(1);
				expect(agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					errorDispatchRefused: true,
					errorMessage,
				});
				// A later explicit request is a new request.
				await prompt("Next prompt.");
				expect(mock.calls).toHaveLength(1);
				expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			},
		);

		// Failure mode: a hook that reports a refusal once the turn was cancelled makes the cancelled turn read as
		// refused, or its transient wording schedules a retry of it.
		it("ends a turn cancelled before its before-model-call hook refuses as cancelled, without retrying it", async () => {
			const { session, agent, mock, prompt } = start({ mock: { handler: { content: ["must not be requested"] } } });
			const retries = collectRetries(session);
			agent.addBeforeModelCallHook((_signal, _context, onRefusal) => {
				void session.abort({ reason: USER_INTERRUPT_LABEL });
				agent.abort();
				const refusal = Object.assign(new Error(RETRIABLE_SERVER_ERROR), { status: 503 });
				onRefusal?.(refusal);
				throw refusal;
			});
			await prompt("Cancelled at its hook.");
			expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
			expect(agent.state.messages.at(-1)).not.toHaveProperty("errorDispatchRefused");
			expect(retries).toEqual([]);
			expect(mock.calls).toHaveLength(0);
		});

		// Failure mode: a provider failure worded as a memory refusal or a usage preflight denial is read as that
		// refusal although nothing recorded one, so an overloaded provider's retryable failure is never retried.
		it.each([
			["the memory refusal's text", MEMORY_PUBLICATION_REFUSAL],
			[
				"a usage preflight denial's wording",
				"Usage preflight blocked: reserve reached; reserve policy is fail-closed.",
			],
		])("retries an overloaded provider failure carrying %s that no admission recorded", async (_, failure) => {
			let calls = 0;
			const provider = createMockModel({ handler: { content: ["Recovered after retry."] } });
			const { session, prompt } = start({
				retry: { "features.unexpectedStopDetection": "none" },
				streamFn: (model, context, options) => {
					if (++calls === 1) throw new AIError.ProviderHttpError(failure, 529, { code: "overloaded_error" });
					return provider.stream(model, context, options);
				},
			});
			const retries = collectRetries(session);
			await prompt("Recover from the provider failure.");
			expect(retries).toEqual([failure]);
			expect(calls).toBe(2);
			expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		});

		// Failure mode: a provider error worded as the memory refusal is read as one, so a session_stop hook's
		// continuation of an ordinary failed turn is dropped.
		it("lets a session_stop hook continue a provider error carrying the memory refusal's text", async () => {
			const sessionManager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
			const continuation = "STOP-HOOK-CONTINUATION";
			const stops: unknown[] = [];
			const extensionRunner = await harness.extensions(pi => {
				pi.on("session_stop", event => {
					stops.push(event.last_assistant_message);
					return stops.length > 1 ? undefined : { continue: true, additionalContext: continuation };
				});
			}, sessionManager);
			const { mock, prompt } = start({
				sessionManager,
				extensionRunner,
				retry: { "retry.enabled": false },
				mock: {
					responses: [
						{ stopReason: "error", errorMessage: MEMORY_PUBLICATION_REFUSAL },
						{ content: ["Continued after the stop hook."] },
					],
				},
			});
			await prompt("Fail with the provider error.");
			expect(stops).toHaveLength(2);
			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1].context.messages)).toContain(continuation);
		});

		/**
		 * A first response that claims the steer queued while it streams; the steer's preparation refuses, so the claim
		 * comes back empty, and the response then ends with `answer`. `opened` resolves once the response runs.
		 */
		function claimThenAnswer(answer: MockResponse) {
			const opened = Promise.withResolvers<void>();
			const respond = async (_context: unknown, options?: SimpleStreamOptions): Promise<MockResponse> => {
				const { liveSteering: live, signal } = options ?? {};
				if (!live || !signal) throw new Error("live steering was not offered");
				opened.resolve();
				await live.wait(signal);
				if (await live.claim(signal)) throw new Error("a refused preparation was claimed");
				return answer;
			};
			return { opened: opened.promise, respond };
		}

		// Failure mode: a steer's live preparation records the run's refusal, the provider then reports a transient error
		// event, and recovery retries the refused request as a provider failure.
		it.each(refusalRows())(
			"ends a turn whose live steer preparation refused with %s on that refusal, not the provider's later error",
			async (_, refusal, errorMessage) => {
				const first = claimThenAnswer({ stopReason: "error", errorMessage: RETRIABLE_SERVER_ERROR });
				const { session, agent, mock } = start({
					retry: { "features.unexpectedStopDetection": "none" },
					mock: { responses: [first.respond], handler: { content: ["answered"] } },
				});
				const retries = collectRetries(session);
				refuseFirstPreparation(agent, refusal);
				const prompting = session.prompt("Start.");
				await first.opened;
				await session.steer("use tabs");
				await prompting;
				await session.waitForIdle();

				expect(retries).toEqual([]);
				expect(mock.calls).toHaveLength(1);
				expect(agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					errorDispatchRefused: true,
					errorMessage,
				});
			},
		);

		// Failure mode: the provider's error event after the live preparation's refusal ends the turn as an ordinary
		// failure, so a session_stop hook's continuation sends a hidden turn of the refused request.
		it("keeps a session_stop hook from continuing a turn a live steer preparation refused", async () => {
			const sessionManager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
			const continuation = "STOP-HOOK-CONTINUATION";
			const stops: unknown[] = [];
			const extensionRunner = await harness.extensions(pi => {
				pi.on("session_stop", event => {
					stops.push(event.last_assistant_message);
					return stops.length > 1 ? undefined : { continue: true, additionalContext: continuation };
				});
			}, sessionManager);
			const first = claimThenAnswer({ stopReason: "error", errorMessage: "provider failure" });
			const { session, agent, mock } = start({
				sessionManager,
				extensionRunner,
				retry: { "retry.enabled": false },
				mock: { responses: [first.respond], handler: { content: ["Continued after the stop hook."] } },
			});
			refuseFirstPreparation(agent, new RangeError("publication withdrawn"));
			const prompting = session.prompt("Start.");
			await first.opened;
			await session.steer("use tabs");
			await prompting;
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(1);
			expect(agent.state.messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "error",
				errorDispatchRefused: true,
				errorMessage: "publication withdrawn",
			});
		});
	});
});
