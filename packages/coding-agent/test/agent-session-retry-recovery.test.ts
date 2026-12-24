import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent, AgentBusyError, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ApiKey, AssistantMessage, AssistantRetryRecovery, Model, Usage } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockHandler, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { resolveAssistantErrorPresentation } from "@oh-my-pi/pi-tui/chat/transcript-render-helpers";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BashRunner } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import { SILENT_ABORT_MARKER } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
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
			expect(idleResolved).toBe(false);
			expect(retryEndEvents).toEqual([]);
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

	type RetryAfterToolMode =
		| "in-order"
		| "delayed"
		| "delayed, retry fails too"
		| "delayed, retry cannot start"
		| "delayed, no route for the retry";

	/**
	 * The incident: a subagent's reply that called a tool settles late (an extension's message_end handler holds it),
	 * after the next request failed with a 429 and its retry was armed.
	 */
	async function runRetryAfterTool(mode: RetryAfterToolMode, options: { structured?: boolean } = {}) {
		const id = "RetryAfterTool";
		const modelId = "openai/retry-after-tool";
		const mockApiSource = "test/retry-after-tool";
		const answer = "Recovered after the tool.";
		const toolBookkeepingDone = Promise.withResolvers<void>();
		const inputFile = path.join(tempDir.path(), "input.txt");
		await Bun.write(inputFile, "tool input");
		const mock = createMockModel({
			id: "retry-after-tool",
			provider: "openai",
			responses: [
				{
					content: [{ type: "toolCall", name: "read", arguments: { path: inputFile } }],
					usage: { input: 11 },
				},
				async () => {
					if (mode === "in-order") await toolBookkeepingDone.promise;
					return { throw: RATE_LIMIT_429 };
				},
				mode === "delayed, retry fails too" ? { throw: RATE_LIMIT_429 } : { content: [answer] },
			],
		});
		authStorage.keys.setRuntime("openai", "test-key");
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		vi.spyOn(registry, "getAvailable").mockReturnValue([mock]);

		let session: AgentSession | undefined;
		let finalMessage: AssistantMessage | undefined;
		let toolRuns = 0;
		let retryArmed = false;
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
		const extension: ExtensionFactory = pi => {
			pi.on("session_start", () => {
				const handle = AgentRegistry.global().get(id)?.session;
				if (!handle) throw new Error("Subagent was not registered during startup");
				session = localSession(handle);
				session.subscribe(event => {
					if (event.type === "auto_retry_start") retryArmed = true;
					if (event.type === "auto_retry_end") retryEnds.push(event);
					if (
						event.type === "message_end" &&
						event.message.role === "assistant" &&
						event.message.stopReason === "stop"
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
				if (mode !== "in-order" && message.role === "assistant" && message.stopReason === "toolUse") {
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
			structured: options.structured === true,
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
			expect(mock.calls).toHaveLength(2);
			expect(toolRuns).toBe(1);
			if (!session) throw new Error("Expected the live subagent session");
			if (mode === "delayed, retry cannot start") {
				// The only retry cannot start a provider request: a local failure, not a second provider error.
				vi.spyOn(session.agent, "continue").mockRejectedValueOnce(new Error("Unable to start a retry locally"));
			}
			if (mode === "delayed, no route for the retry") {
				// The only route cools past the wait bound before the retry's run chooses its route.
				registry.suppressSelector(modelId, Date.now() + 60 * 60_000, "usage: the test's hour");
			}
			releaseToolMessage.resolve();
			await toolBookkeepingDone.promise;
			releaseRetry.resolve();
			const result = await running;
			return {
				result,
				calls: mock.calls,
				retryEnds,
				toolRuns,
				finalMessage,
				answer,
				routeStop: session.lastRouteStop,
			};
		} finally {
			releaseToolMessage.resolve();
			releaseRetry.resolve();
			try {
				await running;
			} finally {
				unregisterCustomApis(mockApiSource);
				authStorage.keys.removeRuntime("openai");
			}
		}
	}

	it.each(["in-order", "delayed"] as const)("recovers after a tool and one 429 (%s bookkeeping)", async mode => {
		const { result, calls, retryEnds, toolRuns, finalMessage, answer } = await runRetryAfterTool(mode);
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
		const { result, calls, toolRuns } = await runRetryAfterTool("delayed, retry fails too");
		expect({ calls: calls.length, toolRuns, exitCode: result.exitCode }).toEqual({
			calls: 3,
			toolRuns: 1,
			exitCode: 1,
		});
		expect(result.stderr).toStartWith("[openai/retry-after-tool] ");
		expect(result.stderr).toContain(RATE_LIMIT_429);
		expect(result.error).toBe(result.stderr);
	});

	it.each([false, true])(
		"reports the attributed 429 when the retry after delayed tool bookkeeping cannot start (structured: %p)",
		async structured => {
			const { result, calls, toolRuns } = await runRetryAfterTool("delayed, retry cannot start", { structured });
			expect({ calls: calls.length, toolRuns, exitCode: result.exitCode, stderr: result.stderr }).toEqual({
				calls: 2,
				toolRuns: 1,
				exitCode: 1,
				stderr: `[openai/retry-after-tool] ${RATE_LIMIT_429}`,
			});
			expect(result.error).toBe(result.stderr);
		},
	);

	it("reports the attributed 429 and why no route could take its retry", async () => {
		const { result, calls, toolRuns, retryEnds, routeStop } = await runRetryAfterTool(
			"delayed, no route for the retry",
		);
		expect({ calls: calls.length, toolRuns, exitCode: result.exitCode }).toEqual({
			calls: 2,
			toolRuns: 1,
			exitCode: 1,
		});
		expect(retryEnds).toMatchObject([{ success: false, attempt: 1 }]);
		expect(routeStop).toMatchObject({ code: "model_cooldown", route: "openai/retry-after-tool" });
		expect(result.stderr).toBe(`[openai/retry-after-tool] ${RATE_LIMIT_429}\n${routeStop?.reason}`);
		expect(result.error).toBe(result.stderr);
	});

	it.each(["finds no route", "answers"] as const)(
		"keeps the parent's answer when an unrelated idle delivery after it %s",
		async deliveryOutcome => {
			const id = "AnswerThenBlockedDelivery";
			const modelId = "openai/answer-then-blocked";
			const mockApiSource = "test/answer-then-blocked";
			const answer = "The answer to the parent.";
			const mock = createMockModel({
				id: "answer-then-blocked",
				provider: "openai",
				responses: [{ content: [answer] }, { content: ["Unrelated answer."] }],
			});
			authStorage.keys.setRuntime("openai", "test-key");
			const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
			vi.spyOn(registry, "getAvailable").mockReturnValue([mock]);
			let answered = false;
			let delivery: { routeStop?: string; tail: Outcome } | undefined;
			const extension: ExtensionFactory = pi => {
				pi.on("session_start", () => {
					const handle = AgentRegistry.global().get(id)?.session;
					if (!handle) throw new Error("Subagent was not registered during startup");
					const session = localSession(handle);
					// A background result unrelated to the parent's request, which the yield queue delivers as a turn of its own.
					session.yieldQueue.register<string>("test-background", {
						build: entries => ({
							role: "custom",
							customType: "test-background",
							content: entries.join("\n"),
							display: true,
							attribution: "agent",
							timestamp: Date.now(),
						}),
					});
					session.subscribe(event => {
						if (event.type === "message_end" && event.message.role === "assistant") answered = true;
					});
					// Once the subagent answered and the executor waits for it to settle, the delivery comes in: with the only
					// route cooling past the wait bound its run ends before any request, on a route stop; otherwise it answers.
					const waitForIdle = session.waitForIdle.bind(session);
					vi.spyOn(session, "waitForIdle").mockImplementation(async () => {
						await waitForIdle();
						if (!answered || delivery) return;
						const deliveryEnded = Promise.withResolvers<void>();
						const unsubscribe = session.subscribe(event => {
							if (event.type === "agent_end") deliveryEnded.resolve();
						});
						if (deliveryOutcome === "finds no route") {
							registry.suppressSelector(modelId, Date.now() + 60 * 60_000, "usage: the test's hour");
						}
						void session.yieldQueue.enqueueWithReceipt("test-background", "Unrelated result.").catch(() => {});
						try {
							await withTimeout(deliveryEnded.promise, 10_000, "The unrelated delivery's run did not end");
						} finally {
							unsubscribe();
						}
						await waitForIdle();
						const tail = session.getLastAssistantMessage();
						delivery = {
							...(deliveryOutcome === "finds no route" ? { routeStop: session.lastRouteStop?.code } : {}),
							tail: tail && {
								stopReason: tail.stopReason,
								errorMessage: tail.errorMessage,
								content: tail.content,
							},
						};
					});
				});
			};
			registerMockApi(mockApiSource);
			try {
				const result = await runSubprocess({
					cwd: tempDir.path(),
					artifactsDir: tempDir.path(),
					agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
					task: "Report back.",
					index: 0,
					id,
					modelOverride: modelId,
					// The plain answer is the result: no yield reminders follow it.
					structured: false,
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
						"todo.enabled": false,
						"advisor.enabled": false,
						modelRoles: { default: modelId },
					}),
					enableLsp: false,
					enableMCP: false,
					enableIrc: false,
				});
				expect({
					calls: mock.calls.length,
					// The delivery is a task of its own: the session's latest task is it, with no reply or with its own answer.
					delivery,
					exitCode: result.exitCode,
					output: result.output,
					stderr: result.stderr,
				}).toEqual({
					calls: deliveryOutcome === "answers" ? 2 : 1,
					delivery:
						deliveryOutcome === "answers"
							? { tail: { stopReason: "stop", content: [{ type: "text", text: "Unrelated answer." }] } }
							: { routeStop: "model_cooldown", tail: undefined },
					exitCode: 0,
					output: answer,
					stderr: "",
				});
			} finally {
				unregisterCustomApis(mockApiSource);
				authStorage.keys.removeRuntime("openai");
			}
		},
	);

	it.each(["finds no route", "answers"] as const)(
		"reports the parent's own provider error when an unrelated idle delivery after it %s",
		async deliveryOutcome => {
			const id = "ErrorThenDelivery";
			const modelId = "openai/error-then-delivery";
			const mockApiSource = "test/error-then-delivery";
			const mock = createMockModel({
				id: "error-then-delivery",
				provider: "openai",
				responses: [{ throw: RATE_LIMIT_429 }, { content: ["Unrelated answer."] }],
			});
			authStorage.keys.setRuntime("openai", "test-key");
			const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
			vi.spyOn(registry, "getAvailable").mockReturnValue([mock]);
			let failed = false;
			let delivered = false;
			const extension: ExtensionFactory = pi => {
				pi.on("session_start", () => {
					const handle = AgentRegistry.global().get(id)?.session;
					if (!handle) throw new Error("Subagent was not registered during startup");
					const session = localSession(handle);
					session.yieldQueue.register<string>("test-background", {
						build: entries => ({
							role: "custom",
							customType: "test-background",
							content: entries.join("\n"),
							display: true,
							attribution: "agent",
							timestamp: Date.now(),
						}),
					});
					session.subscribe(event => {
						if (event.type === "message_end" && event.message.role === "assistant") failed = true;
					});
					// Once the parent's request failed and the executor waits for it to settle, an unrelated delivery
					// runs: blocked by the only route cooling, or answered.
					const waitForIdle = session.waitForIdle.bind(session);
					vi.spyOn(session, "waitForIdle").mockImplementation(async () => {
						await waitForIdle();
						if (!failed || delivered) return;
						delivered = true;
						const deliveryEnded = Promise.withResolvers<void>();
						const unsubscribe = session.subscribe(event => {
							if (event.type === "agent_end") deliveryEnded.resolve();
						});
						if (deliveryOutcome === "finds no route") {
							registry.suppressSelector(modelId, Date.now() + 60 * 60_000, "usage: the test's hour");
						}
						void session.yieldQueue.enqueueWithReceipt("test-background", "Unrelated result.").catch(() => {});
						try {
							await withTimeout(deliveryEnded.promise, 10_000, "The unrelated delivery's run did not end");
						} finally {
							unsubscribe();
						}
						await waitForIdle();
					});
				});
			};
			registerMockApi(mockApiSource);
			try {
				const result = await runSubprocess({
					cwd: tempDir.path(),
					artifactsDir: tempDir.path(),
					agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
					task: "Report back.",
					index: 0,
					id,
					modelOverride: modelId,
					structured: false,
					keepAlive: false,
					authStorage,
					modelRegistry: registry,
					preloadedPreparedExtensions: [
						{ path: "<inline-0>", scope: "inline", resolvedPath: "<inline-0>", factory: extension, error: null },
					],
					settings: Settings.isolated({
						"async.enabled": false,
						"compaction.enabled": false,
						"retry.enabled": false,
						"todo.enabled": false,
						"advisor.enabled": false,
						modelRoles: { default: modelId },
					}),
					enableLsp: false,
					enableMCP: false,
					enableIrc: false,
				});
				expect({ delivered, exitCode: result.exitCode, stderr: result.stderr }).toEqual({
					delivered: true,
					exitCode: 1,
					stderr: `[openai/error-then-delivery] ${RATE_LIMIT_429}`,
				});
			} finally {
				unregisterCustomApis(mockApiSource);
				authStorage.keys.removeRuntime("openai");
			}
		},
	);

	type HookEvent = { type: string; message?: AgentMessage; finalError?: string };
	/** What a test reads of a task's outcome. */
	type Outcome = Pick<AssistantMessage, "stopReason" | "errorMessage" | "content"> | undefined;

	/**
	 * A session on the bundled Claude Sonnet 4.5 whose extension runner calls `onEvent` for the hooked event types,
	 * and holds the message_end of the reply "First answer." (the retry's reply in these tests) until
	 * `releaseReply`, so that reply is still settling when the test stops its task.
	 */
	function createHookedSession(options: {
		responses: MockHandler[];
		maxRetries?: number;
		hooks?: string[];
		onEvent?: (event: HookEvent) => Promise<void> | void;
		beforeAgentStart?: (prompt: string, reason: string) => Promise<void> | void;
		messages?: AgentMessage[];
		sessionManager?: SessionManager;
		settings?: Parameters<typeof Settings.isolated>[0];
	}) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const mock = createMockModel({ responses: options.responses });
		const agent = new Agent({
			getApiKey: requestedModel => modelRegistry.resolver(requestedModel, agent.sessionId),
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: options.messages ?? [] },
			streamFn: mock.stream,
		});
		const replyHeld = Promise.withResolvers<void>();
		const releaseReply = Promise.withResolvers<void>();
		const hooked = new Set(["message_end", ...(options.hooks ?? [])]);
		const extensionRunner = {
			hasHandlers: (type: string) => hooked.has(type),
			emit: async (event: HookEvent) => {
				const message = event.message;
				if (
					event.type === "message_end" &&
					message?.role === "assistant" &&
					message.content.some(block => block.type === "text" && block.text === "First answer.")
				) {
					replyHeld.resolve();
					await releaseReply.promise;
				}
				await options.onEvent?.(event);
				return undefined;
			},
			emitBeforeAgentStart: async (prompt: string, _images: unknown, _base: unknown, reason: string) => {
				await options.beforeAgentStart?.(prompt, reason);
				return undefined;
			},
		};
		const session = new AgentSession({
			agent,
			sessionManager: options.sessionManager ?? SessionManager.inMemory(),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": true,
				"retry.baseDelayMs": 5,
				"retry.maxRetries": options.maxRetries ?? 1,
				"retry.modelFallback": false,
				...options.settings,
			}),
			modelRegistry,
			extensionRunner: extensionRunner as never,
		});
		sessions.push(session);
		// A background result the yield queue's idle flush delivers as a turn of its own.
		session.yieldQueue.register<string>("test-background", {
			build: entries => ({
				role: "custom",
				customType: "test-background",
				content: entries.join("\n"),
				display: true,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
		const retryEvents: string[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryEvents.push(`start ${event.attempt}`);
			if (event.type === "auto_retry_end") {
				retryEvents.push(`end ${event.attempt}: ${event.success ? "success" : event.finalError}`);
			}
		});
		const lastOutcome = (): Outcome => {
			const last = session.getLastAssistantMessage();
			return last && { stopReason: last.stopReason, errorMessage: last.errorMessage, content: last.content };
		};
		return {
			session,
			mock,
			retryEvents,
			replyHeld: replyHeld.promise,
			releaseReply: () => releaseReply.resolve(),
			lastOutcome,
		};
	}

	/** Starts a task of the kind `entry` on an idle session. */
	async function startTask(
		session: AgentSession,
		entry:
			| "prompt"
			| "wake"
			| "resume"
			| "agent-initiated message"
			| "idle delivery"
			| "steer sent while idle"
			| "follow-up sent while idle",
		text: string,
	): Promise<void> {
		if (entry === "prompt") {
			await session.prompt(text);
		} else if (entry === "wake") {
			const delivery = await session.deliverIrcMessage({
				id: text,
				from: "peer",
				to: "me",
				body: text,
				ts: Date.now(),
			});
			expect(delivery).toBe("woken");
		} else if (entry === "resume") {
			// A prompt the model still owes a reply, which a manual continue resumes.
			session.agent.appendMessage({ role: "user", content: text, timestamp: Date.now() });
			await session.resume();
		} else if (entry === "agent-initiated message") {
			await session.sendCustomMessage(
				{ customType: "test.task", content: text, display: true, attribution: "agent" },
				{ deliverAs: "nextTurn", triggerTurn: true },
			);
		} else if (entry === "idle delivery") {
			await session.yieldQueue.enqueueWithReceipt("test-background", text);
		} else if (entry === "steer sent while idle") {
			await session.steer(text);
		} else {
			await session.followUp(text);
		}
	}

	it.each([
		{ hold: "until the stop", maxRetries: 1, next: "prompt" },
		{ hold: "until the stop", maxRetries: 3, next: "prompt" },
		{ hold: "past the next task", maxRetries: 1, next: "prompt" },
		{ hold: "past the next task", maxRetries: 3, next: "prompt" },
		{ hold: "past the next task", maxRetries: 1, next: "wake" },
		{ hold: "past the next task", maxRetries: 1, next: "resume" },
		{ hold: "past the next task", maxRetries: 1, next: "agent-initiated message" },
		{ hold: "past the next task", maxRetries: 1, next: "idle delivery" },
		{ hold: "past the next task", maxRetries: 1, next: "steer sent while idle" },
		{ hold: "past the next task", maxRetries: 1, next: "follow-up sent while idle" },
	] as const)(
		"a stop ends a retry whose reply is still settling, once, and the next task ($next) retries from its first attempt (reply held $hold, retry.maxRetries=$maxRetries)",
		async ({ hold, maxRetries, next }) => {
			const { session, mock, retryEvents, replyHeld, releaseReply, lastOutcome } = createHookedSession({
				maxRetries,
				responses: [
					{ throw: RETRIABLE_SERVER_ERROR },
					{ content: ["First answer."] },
					{ throw: RETRIABLE_SERVER_ERROR },
					{ content: ["Second answer."] },
				],
			});
			const first = session.prompt("First task.");
			let afterStop: { retryAttempt: number; retryEvents: string[] };
			try {
				await replyHeld;
				const stopping = session.abort();
				if (hold === "until the stop") releaseReply();
				await stopping;
				await first;
				afterStop = { retryAttempt: session.retryAttempt, retryEvents: [...retryEvents] };
				await startTask(session, next, "Second task.");
				await withTimeout(
					(async () => {
						while (retryEvents.length < 4) await Bun.sleep(1);
					})(),
					10_000,
					"The next task's retry did not end",
				);
			} finally {
				releaseReply();
				await first;
			}
			await session.waitForIdle();
			expect({ afterStop, retryEvents, calls: mock.calls.length, last: lastOutcome() }).toMatchObject({
				afterStop: { retryAttempt: 0, retryEvents: ["start 1", "end 1: Retry cancelled"] },
				// The held reply settling late closes nothing more.
				retryEvents: ["start 1", "end 1: Retry cancelled", "start 1", "end 1: success"],
				calls: 4,
				last: { stopReason: "stop", content: [{ type: "text", text: "Second answer." }] },
			});
		},
	);

	it("lets a steer queued during the stopped run continue its task: its answer closes the retry", async () => {
		const { session, mock, retryEvents, replyHeld, releaseReply, lastOutcome } = createHookedSession({
			responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["First answer."] }, { content: ["Steer answer."] }],
		});
		const first = session.prompt("First task.");
		try {
			await replyHeld;
			// The run is still in flight: its loop would have taken this steer.
			await session.steer("Queued in the run.");
			await session.abort();
			await first;
			await withTimeout(
				(async () => {
					while (mock.calls.length < 3 || session.isStreaming) await Bun.sleep(1);
				})(),
				10_000,
				"The queued steer was not answered",
			);
		} finally {
			releaseReply();
			await first;
		}
		await session.waitForIdle();
		expect({
			calls: mock.calls.length,
			retryEvents,
			retryAttempt: session.retryAttempt,
			last: lastOutcome()?.content,
		}).toEqual({
			calls: 3,
			retryEvents: ["start 1", "end 1: success"],
			retryAttempt: 0,
			last: [{ type: "text", text: "Steer answer." }],
		});
	});

	it("decides a drain by the batch it takes: a follow-up queued after the stop does not end the steer's task", async () => {
		const drainPrepared = Promise.withResolvers<void>();
		const releaseDrain = Promise.withResolvers<void>();
		let holdDrain = false;
		const { session, mock, retryEvents, replyHeld, releaseReply, lastOutcome } = createHookedSession({
			responses: [
				{ throw: RETRIABLE_SERVER_ERROR },
				{ content: ["First answer."] },
				{ content: ["Steer answer."] },
				{ content: ["Follow-up answer."] },
			],
			beforeAgentStart: async prompt => {
				// The drain after the stop has taken the steer: the follow-up is queued before its batch is accepted.
				if (holdDrain && prompt === "Queued in the run.") {
					holdDrain = false;
					drainPrepared.resolve();
					await releaseDrain.promise;
				}
			},
		});
		const first = session.prompt("First task.");
		try {
			await replyHeld;
			await session.steer("Queued in the run.");
			holdDrain = true;
			await session.abort();
			await first;
			await withTimeout(drainPrepared.promise, 10_000, "The drain did not take the steer");
			await session.followUp("Queued after the stop.");
			releaseDrain.resolve();
			await withTimeout(
				(async () => {
					while (mock.calls.length < 4 || session.isStreaming) await Bun.sleep(1);
				})(),
				10_000,
				"The queued input was not answered",
			);
		} finally {
			releaseDrain.resolve();
			releaseReply();
			await first;
		}
		await session.waitForIdle();
		const carries = (index: number, text: string) =>
			JSON.stringify(mock.calls[index]?.context.messages).includes(text);
		expect({
			calls: mock.calls.length,
			steerRequest: { steer: carries(2, "Queued in the run."), followUp: carries(2, "Queued after the stop.") },
			followUpRequest: carries(3, "Queued after the stop."),
			retryEvents,
			last: lastOutcome()?.content,
		}).toEqual({
			calls: 4,
			steerRequest: { steer: true, followUp: false },
			followUpRequest: true,
			retryEvents: ["start 1", "end 1: success"],
			last: [{ type: "text", text: "Follow-up answer." }],
		});
	});

	it("does not let an older failure that settles late advance the retry a newer run of its task armed", async () => {
		const retryArmed = Promise.withResolvers<void>();
		const releaseRetry = Promise.withResolvers<void>();
		const { session, mock, retryEvents, lastOutcome } = createHookedSession({
			responses: [{ throw: RETRIABLE_SERVER_ERROR }, { throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered."] }],
			hooks: ["auto_retry_start"],
			// The newer run's retry waits at its announcement until the older failure has been handled.
			onEvent: async event => {
				if (event.type === "auto_retry_start") {
					retryArmed.resolve();
					await releaseRetry.promise;
				}
			},
		});
		// The first run's failure is held in its settle, after it arrived and before the retry policy sees it.
		const firstFailureHeld = Promise.withResolvers<AssistantMessage>();
		const releaseFirstFailure = Promise.withResolvers<void>();
		const recordUsageLimitOutcome = TurnRecovery.prototype.recordUsageLimitOutcome;
		vi.spyOn(TurnRecovery.prototype, "recordUsageLimitOutcome").mockImplementation(
			async function (this: TurnRecovery, message) {
				if (message.stopReason === "error" && mock.calls.length === 1) {
					firstFailureHeld.resolve(message);
					await releaseFirstFailure.promise;
				}
				return recordUsageLimitOutcome.call(this, message);
			},
		);
		const staleHandled = Promise.withResolvers<void>();
		const onErrorSettledWithoutRetry = TurnRecovery.prototype.onErrorSettledWithoutRetry;
		vi.spyOn(TurnRecovery.prototype, "onErrorSettledWithoutRetry").mockImplementation(
			async function (this: TurnRecovery, message, compaction) {
				try {
					return await onErrorSettledWithoutRetry.call(this, message, compaction);
				} finally {
					if (message === (await firstFailureHeld.promise)) staleHandled.resolve();
				}
			},
		);
		const first = session.prompt("First task.").catch(() => undefined);
		try {
			await withTimeout(firstFailureHeld.promise, 10_000, "The first failure was not held");
			// A second run of the same task, started on the agent directly, fails and arms the task's retry.
			await session.agent.prompt("Second run.");
			await withTimeout(retryArmed.promise, 10_000, "The second run's retry did not start");
			releaseFirstFailure.resolve();
			await withTimeout(staleHandled.promise, 10_000, "The older failure was not handled");
			releaseRetry.resolve();
			await withTimeout(
				(async () => {
					while (retryEvents.length < 2) await Bun.sleep(1);
				})(),
				10_000,
				"The retry did not end",
			);
		} finally {
			releaseFirstFailure.resolve();
			releaseRetry.resolve();
			await first;
		}
		await session.waitForIdle();
		expect({ calls: mock.calls.length, retryEvents, last: lastOutcome()?.content }).toEqual({
			calls: 3,
			retryEvents: ["start 1", "end 1: success"],
			last: [{ type: "text", text: "Recovered." }],
		});
	});

	it("retries nothing for the one drain a stop grants: its failure ends the stopped task", async () => {
		const { session, mock, retryEvents, replyHeld, releaseReply, lastOutcome } = createHookedSession({
			responses: [{ content: ["First answer."] }, { throw: RETRIABLE_SERVER_ERROR }, { content: ["Not sent."] }],
		});
		const first = session.prompt("First task.");
		try {
			await replyHeld;
			// The run is still in flight: its loop would have taken this steer.
			await session.steer("Queued in the run.");
			await session.abort();
			await first;
			await withTimeout(
				(async () => {
					while (mock.calls.length < 2 || session.isStreaming) await Bun.sleep(1);
				})(),
				10_000,
				"The granted drain did not run",
			);
		} finally {
			releaseReply();
			await first;
		}
		await session.waitForIdle();
		expect({ calls: mock.calls.length, retryEvents, last: lastOutcome()?.errorMessage }).toEqual({
			calls: 2,
			retryEvents: [],
			last: RETRIABLE_SERVER_ERROR,
		});
	});

	it("starts a new task for a run started on the agent directly while a stopped task waits for its drain", async () => {
		const { session, mock, retryEvents, replyHeld, releaseReply, lastOutcome } = createHookedSession({
			responses: [{ content: ["First answer."] }, { throw: RETRIABLE_SERVER_ERROR }, { content: ["Recovered."] }],
		});
		const drainHeld = Promise.withResolvers<void>();
		const releaseDrain = Promise.withResolvers<void>();
		const first = session.prompt("First task.");
		try {
			await replyHeld;
			await session.steer("Queued in the run.");
			// The stop keeps the stopped task open for one drain of that steer; the drain's run is held back, so the steer
			// waits while another caller starts a run on the agent directly.
			// The drain is held in its preparation, before it claims the agent.
			let holdDrain = false;
			const applyPendingPrompt = session.applyPendingPrompt.bind(session);
			vi.spyOn(session, "applyPendingPrompt").mockImplementation(async reason => {
				if (holdDrain && reason === "stored prompt first request") {
					holdDrain = false;
					drainHeld.resolve();
					await releaseDrain.promise;
				}
				return applyPendingPrompt(reason);
			});
			const stopping = session.abort();
			holdDrain = true;
			await stopping;
			await first;
			await withTimeout(drainHeld.promise, 10_000, "The granted drain was not scheduled");
			expect(session.agent.hasQueuedMessages()).toBe(true);
			await session.agent.prompt("Independent input.");
			await withTimeout(
				(async () => {
					while (retryEvents.length < 1) await Bun.sleep(1);
				})(),
				10_000,
				"The independent run's failure was not retried",
			);
			// The held drain goes first, then the retry.
			releaseDrain.resolve();
			await withTimeout(
				(async () => {
					while (retryEvents.length < 2) await Bun.sleep(1);
				})(),
				10_000,
				"The independent run's retry did not end",
			);
		} finally {
			releaseDrain.resolve();
			releaseReply();
			await first;
		}
		await session.waitForIdle();
		expect({ calls: mock.calls.length, retryEvents, last: lastOutcome()?.content }).toEqual({
			calls: 3,
			retryEvents: ["start 1", "end 1: success"],
			last: [{ type: "text", text: "Recovered." }],
		});
	});

	it("keeps a prompt's claim when the run it waited out ends: the prompt's first run replaces the older task", async () => {
		const promptHeld = Promise.withResolvers<void>();
		const releasePrompt = Promise.withResolvers<void>();
		const retryRunStarted = Promise.withResolvers<void>();
		const releaseRetryRun = Promise.withResolvers<void>();
		const { session, mock, retryEvents, lastOutcome } = createHookedSession({
			responses: [
				{ throw: RETRIABLE_SERVER_ERROR },
				async () => {
					retryRunStarted.resolve();
					await releaseRetryRun.promise;
					return { throw: RETRIABLE_SERVER_ERROR };
				},
				{ content: ["P answer."] },
			],
			maxRetries: 3,
			beforeAgentStart: async prompt => {
				if (prompt === "P task.") {
					promptHeld.resolve();
					await releasePrompt.promise;
				}
			},
		});
		const follower = session.followCallerTasks();
		let p: Promise<unknown> | undefined;
		try {
			// An idle steer runs as a drain task Q; its 503 arms Q's retry.
			const retryArmed = new Promise<void>(resolve => {
				const off = session.subscribe(event => {
					if (event.type === "auto_retry_start") {
						off();
						resolve();
					}
				});
			});
			await session.steer("Q task.");
			await withTimeout(retryArmed, 10_000, "Q's retry did not start");
			// A typed prompt P, held in its setup while Q's retry run starts.
			p = session.prompt("P task.");
			await withTimeout(promptHeld.promise, 10_000, "P did not reach its setup");
			await withTimeout(retryRunStarted.promise, 10_000, "Q's retry run did not start");
			// P waits out the busy agent; Q's retry run then fails, and P claims the agent as it goes idle.
			releasePrompt.resolve();
			releaseRetryRun.resolve();
			await withTimeout(p, 10_000, "P did not end");
		} finally {
			releasePrompt.resolve();
			releaseRetryRun.resolve();
			await p?.catch(() => undefined);
			follower.stop();
		}
		await session.waitForIdle();
		expect({
			calls: mock.calls.length,
			starts: retryEvents.filter(event => event.startsWith("start")),
			ends: retryEvents.filter(event => event.startsWith("end")).length,
			promptOutcome: follower.result?.outcome?.content,
			last: lastOutcome()?.content,
		}).toEqual({
			calls: 3,
			starts: ["start 1"],
			ends: 1,
			promptOutcome: [{ type: "text", text: "P answer." }],
			last: [{ type: "text", text: "P answer." }],
		});
	});

	it("ends an older task's retry when a newer prompt's first run starts, without waiting out its backoff", async () => {
		const { session, mock, retryEvents, lastOutcome } = createHookedSession({
			responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["B answer."] }],
			settings: { "retry.baseDelayMs": 60_000, "retry.maxDelayMs": 120_000 },
		});
		const retryArmed = new Promise<void>(resolve => {
			const off = session.subscribe(event => {
				if (event.type === "auto_retry_start") {
					off();
					resolve();
				}
			});
		});
		// An idle steer runs as a drain task A; its 503 arms A's retry, with a long backoff.
		await session.steer("A task.");
		await withTimeout(retryArmed, 10_000, "A's retry did not start");
		// B's first run supersedes A: A's retry ends at once, and its wait holds nothing of B.
		await withTimeout(session.prompt("B task."), 5_000, "The newer prompt waited on the closed task's backoff");
		await withTimeout(session.waitForIdle(), 5_000, "The session waited on the closed task's backoff");
		expect({ calls: mock.calls.length, retryEvents, last: lastOutcome()?.content }).toEqual({
			calls: 2,
			retryEvents: ["start 1", "end 1: Retry cancelled"],
			last: [{ type: "text", text: "B answer." }],
		});
	});

	it("observes an idle drain's own task: the observer reads the drain's answer, not the previous task's", async () => {
		const { session } = createHookedSession({
			responses: [{ content: ["T answer."] }, { content: ["Drain answer."] }],
		});
		await session.prompt("T task.");
		await session.waitForIdle();
		const observed = Promise.withResolvers<unknown>();
		session.setIrcWakeTurnObserver(() => (_error, task) => {
			observed.resolve(task?.result.outcome?.content);
		});
		await session.steer("Drain task.");
		expect(await withTimeout(observed.promise, 10_000, "The drain's turn was not observed")).toEqual([
			{ type: "text", text: "Drain answer." },
		]);
		session.setIrcWakeTurnObserver(undefined);
		await session.waitForIdle();
	});

	it("hands the session back to the previous task when a prompt ends in its setup without a run", async () => {
		let holdSetup = false;
		const setupHeld = Promise.withResolvers<void>();
		const releaseSetup = Promise.withResolvers<void>();
		const { session, mock, lastOutcome } = createHookedSession({
			responses: [{ content: ["A answer."] }, { content: ["Not sent."] }],
			beforeAgentStart: async prompt => {
				if (holdSetup && prompt === "B task.") {
					setupHeld.resolve();
					await releaseSetup.promise;
				}
			},
		});
		await session.prompt("A task.");
		await session.waitForIdle();
		holdSetup = true;
		const b = session.prompt("B task.").then(
			() => "returned",
			(error: unknown) => (error instanceof Error ? error.name : String(error)),
		);
		try {
			await withTimeout(setupHeld.promise, 10_000, "B did not reach its setup");
			await session.abort();
		} finally {
			releaseSetup.resolve();
		}
		await b;
		await session.waitForIdle();
		expect({ calls: mock.calls.length, last: lastOutcome()?.content }).toEqual({
			calls: 1,
			last: [{ type: "text", text: "A answer." }],
		});
	});

	it("leaves a run's pending claim to it when a prompt probes the busy agent before that run starts", async () => {
		const announced = Promise.withResolvers<void>();
		const releaseAnnouncement = Promise.withResolvers<void>();
		const promptHeld = Promise.withResolvers<void>();
		const releasePrompt = Promise.withResolvers<void>();
		const { session, mock, retryEvents, lastOutcome } = createHookedSession({
			responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Retry answer."] }, { content: ["P answer."] }],
			hooks: ["auto_retry_start"],
			onEvent: async event => {
				if (event.type === "auto_retry_start") {
					announced.resolve();
					await releaseAnnouncement.promise;
				}
			},
			beforeAgentStart: async prompt => {
				if (prompt === "P task.") {
					promptHeld.resolve();
					await releasePrompt.promise;
				}
			},
		});
		const windowOpen = Promise.withResolvers<void>();
		const closeWindow = Promise.withResolvers<void>();
		let p: Promise<unknown> | undefined;
		try {
			// An idle steer runs as a drain task Q; its 503 arms Q's retry, whose announcement is held.
			await session.steer("Q task.");
			await withTimeout(announced.promise, 10_000, "Q's retry was not announced");
			// Q's retry run takes the agent but its agent_start is not handled yet: the window in which its claim is
			// pending while the agent is busy (agent.ts marks the run busy before the session sees agent_start).
			const agentContinue = session.agent.continue.bind(session.agent);
			vi.spyOn(session.agent, "continue").mockImplementationOnce(async (...args) => {
				session.agent.state.isStreaming = true;
				windowOpen.resolve();
				await closeWindow.promise;
				session.agent.state.isStreaming = false;
				return agentContinue(...args);
			});
			p = session.prompt("P task.");
			await withTimeout(promptHeld.promise, 10_000, "P did not reach its setup");
			releaseAnnouncement.resolve();
			await withTimeout(windowOpen.promise, 10_000, "Q's retry run did not take the agent");
			// P probes the busy agent inside that window: its claim attempt must leave Q's pending claim alone.
			const probed = Promise.withResolvers<void>();
			const agentPrompt = session.agent.prompt.bind(session.agent) as (...args: unknown[]) => Promise<void>;
			vi.spyOn(session.agent, "prompt").mockImplementation(((...args: unknown[]) => {
				const run = agentPrompt(...args);
				probed.resolve();
				return run;
			}) as typeof session.agent.prompt);
			releasePrompt.resolve();
			await withTimeout(probed.promise, 10_000, "P did not reach the busy agent");
			closeWindow.resolve();
			await withTimeout(p, 10_000, "P did not end");
		} finally {
			releaseAnnouncement.resolve();
			releasePrompt.resolve();
			closeWindow.resolve();
			await p?.catch(() => undefined);
		}
		await session.waitForIdle();
		// Q's retry run is Q's: its answer ends Q's retry; P runs after it.
		expect({ calls: mock.calls.length, retryEvents, last: lastOutcome()?.content }).toEqual({
			calls: 3,
			retryEvents: ["start 1", "end 1: success"],
			last: [{ type: "text", text: "P answer." }],
		});
	});

	it("does not join a hook that awaits a stop: a stop in the retry-end hook of a stop completes (reply settling)", async () => {
		let hookResult: Promise<string> | undefined;
		const fixture = createHookedSession({
			hooks: ["auto_retry_end"],
			responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["First answer."] }],
			onEvent: event => {
				if (event.type === "auto_retry_end" && event.finalError === "Retry cancelled" && !hookResult) {
					hookResult = Promise.race([
						fixture.session.abort().then(() => "stopped"),
						Bun.sleep(2_000).then(() => "still waiting"),
					]);
					return hookResult.then(() => undefined);
				}
			},
		});
		const first = fixture.session.prompt("First task.");
		let outer: string;
		try {
			await fixture.replyHeld;
			outer = await Promise.race([
				fixture.session.abort().then(() => "stopped"),
				Bun.sleep(2_000).then(() => "still waiting"),
			]);
			await first;
		} finally {
			fixture.releaseReply();
			await first;
		}
		await fixture.session.waitForIdle();
		expect({ outer, inner: await hookResult, retryEvents: fixture.retryEvents }).toEqual({
			outer: "stopped",
			inner: "stopped",
			retryEvents: ["start 1", "end 1: Retry cancelled"],
		});
	});

	it("does not join a hook that awaits a stop: a stop in the retry-end hook of a stop during the retry's wait completes", async () => {
		let hookResult: Promise<string> | undefined;
		const retryWaiting = Promise.withResolvers<void>();
		const fixture = createHookedSession({
			// The retry waits long enough for the stop to land during its wait.
			settings: { "retry.baseDelayMs": 60_000, "retry.maxDelayMs": 120_000 },
			hooks: ["auto_retry_start", "auto_retry_end"],
			responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Not sent."] }],
			onEvent: event => {
				if (event.type === "auto_retry_start") retryWaiting.resolve();
				if (event.type === "auto_retry_end" && event.finalError === "Retry cancelled" && !hookResult) {
					hookResult = Promise.race([
						fixture.session.abort().then(() => "stopped"),
						Bun.sleep(2_000).then(() => "still waiting"),
					]);
					return hookResult.then(() => undefined);
				}
			},
		});
		const first = fixture.session.prompt("First task.");
		await withTimeout(retryWaiting.promise, 10_000, "The retry did not start");
		const outer = await Promise.race([
			fixture.session.abort().then(() => "stopped"),
			Bun.sleep(2_000).then(() => "still waiting"),
		]);
		await first;
		await fixture.session.waitForIdle();
		expect({
			outer,
			inner: await hookResult,
			retryEvents: fixture.retryEvents,
			calls: fixture.mock.calls.length,
		}).toEqual({
			outer: "stopped",
			inner: "stopped",
			retryEvents: ["start 1", "end 1: Retry cancelled"],
			calls: 1,
		});
	});

	it.each([
		"typed prompt",
		"steer sent while idle",
		"idle delivery",
		"agent-initiated message",
		"prompt refused before its request",
	] as const)(
		"reports no earlier task's error as the outcome of a fresh task that sends no request (%s)",
		async entry => {
			const { session, mock, lastOutcome } = createHookedSession({
				responses: [{ throw: RETRIABLE_SERVER_ERROR }],
				messages: [
					{ role: "user", content: "Old task.", timestamp: Date.now() },
					assistantMessage({ content: [{ type: "text", text: "Old answer." }] }),
				],
			});
			// The retry cannot start, so the first task ends on its 503, which the retry took out of the live context.
			vi.spyOn(session.agent, "continue").mockRejectedValueOnce(new Error("Unable to start a retry locally"));
			await session.prompt("First task.");
			await session.waitForIdle();
			const firstOutcome = lastOutcome();
			const routeStopBefore = session.lastRouteStop;

			let refusal: string | undefined;
			if (entry === "prompt refused before its request") {
				vi.spyOn(modelRegistry, "getApiKey").mockRejectedValueOnce(new Error("Credential store offline"));
				refusal = await session.prompt("Second task.").then(
					() => undefined,
					(error: unknown) => (error instanceof Error ? error.message : String(error)),
				);
			} else {
				// The only route cools past the wait bound: the fresh task's run ends before any request.
				modelRegistry.suppressSelector(
					"anthropic/claude-sonnet-4-5",
					Date.now() + 60 * 60_000,
					"usage: the test's hour",
				);
				try {
					if (entry === "typed prompt") {
						await session.prompt("Second task.").catch(() => undefined);
					} else if (entry === "steer sent while idle") {
						await session.steer("Second task.");
					} else if (entry === "idle delivery") {
						await session.yieldQueue.enqueueWithReceipt("test-background", "Second task.").catch(() => undefined);
					} else {
						await session
							.sendCustomMessage(
								{ customType: "test.task", content: "Second task.", display: true, attribution: "agent" },
								{ deliverAs: "nextTurn", triggerTurn: true },
							)
							.catch(() => undefined);
					}
					await withTimeout(
						(async () => {
							while (session.lastRouteStop === routeStopBefore || session.isStreaming) await Bun.sleep(1);
						})(),
						10_000,
						"The fresh task's run did not end on its route stop",
					);
				} finally {
					modelRegistry.clearSuppressedSelectors();
				}
			}
			await session.waitForIdle();
			expect({
				firstOutcome: { stopReason: firstOutcome?.stopReason, errorMessage: firstOutcome?.errorMessage },
				calls: mock.calls.length,
				refusal,
				routeStop: entry === "prompt refused before its request" ? undefined : session.lastRouteStop?.code,
				secondOutcome: lastOutcome(),
			}).toEqual({
				firstOutcome: { stopReason: "error", errorMessage: RETRIABLE_SERVER_ERROR },
				calls: 1,
				refusal: entry === "prompt refused before its request" ? "Credential store offline" : undefined,
				routeStop: entry === "prompt refused before its request" ? undefined : "model_cooldown",
				secondOutcome: undefined,
			});
		},
	);

	it("does not prompt a wake into a new session that replaced the one it was delivered to", async () => {
		let switching: Promise<boolean> | undefined;
		const { session, mock } = createHookedSession({
			responses: [{ content: ["Answer to the wake."] }],
			beforeAgentStart: async (_prompt, reason) => {
				// The wake's preparation: a new session replaces the transcript before the wake dispatches.
				if (reason === "wake" && !switching) {
					switching = session.newSession();
					expect(await switching).toBe(true);
				}
			},
		});
		expect(
			await session.deliverIrcMessage({ id: "wake", from: "peer", to: "me", body: "Wake task.", ts: Date.now() }),
		).toBe("woken");
		await switching;
		await session.waitForIdle();
		expect({
			calls: mock.calls.length,
			wakeInNewSession: JSON.stringify(session.agent.state.messages).includes("Wake task."),
		}).toEqual({ calls: 0, wakeInNewSession: false });
	});

	/** A session that owes the user's "Second task." a reply, with its history load held until released. */
	function createResumableSession(options: { responses?: MockResponse[]; sessionManager?: SessionManager } = {}) {
		const sessionManager = options.sessionManager ?? SessionManager.inMemory();
		const fixture = createHookedSession({
			responses: options.responses ?? [{ content: ["Answer to the manual continue."] }],
			sessionManager,
			messages: [
				{ role: "user", content: "Old task.", timestamp: Date.now() },
				assistantMessage({ content: [{ type: "text", text: "Old answer." }] }),
				{ role: "user", content: "Second task.", timestamp: Date.now() },
			],
		});
		const historyLoading = Promise.withResolvers<void>();
		const releaseHistory = Promise.withResolvers<void>();
		vi.spyOn(sessionManager, "isHistoryLoaded").mockReturnValueOnce(false);
		vi.spyOn(sessionManager, "loadHistory").mockImplementationOnce(async () => {
			historyLoading.resolve();
			await releaseHistory.promise;
		});
		return {
			...fixture,
			sessionManager,
			historyLoading: historyLoading.promise,
			releaseHistory: () => releaseHistory.resolve(),
		};
	}

	it("sends nothing for a manual continue that a stop supersedes while it loads history", async () => {
		const { session, mock, historyLoading, releaseHistory } = createResumableSession();
		const resuming = session.resume();
		try {
			await withTimeout(historyLoading, 10_000, "The manual continue did not load history");
			await session.abort();
		} finally {
			releaseHistory();
		}
		await resuming;
		await session.waitForIdle();
		expect(mock.calls.length).toBe(0);
	});

	it("sends nothing for a manual continue whose session a new session replaced while it loaded history", async () => {
		const { session, mock, historyLoading, releaseHistory } = createResumableSession();
		const resuming = session.resume().then(
			() => "returned",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		try {
			await withTimeout(historyLoading, 10_000, "The manual continue did not load history");
			expect(await session.newSession()).toBe(true);
			// The new session owes a reply of its own: the old manual continue must not send it.
			session.agent.appendMessage({ role: "user", content: "Input of the new session.", timestamp: Date.now() });
		} finally {
			releaseHistory();
		}
		await resuming;
		await session.waitForIdle();
		expect(mock.calls.length).toBe(0);
	});

	it.each([
		{ stop: true, calls: 0 },
		{ stop: false, calls: 1 },
	] as const)(
		"decides a manual continue after a session switch it waited on rolls back (stop during the switch: $stop)",
		async ({ stop, calls }) => {
			const sessionManager = SessionManager.inMemory();
			const { session, mock } = createHookedSession({
				responses: [{ content: ["Answer to the old task."] }],
				sessionManager,
				messages: [
					{ role: "user", content: "Old task.", timestamp: Date.now() },
					assistantMessage({ content: [{ type: "text", text: "Old answer." }] }),
					{ role: "user", content: "Second task.", timestamp: Date.now() },
				],
			});
			const switchStopped = Promise.withResolvers<void>();
			const resumeSwitch = Promise.withResolvers<void>();
			const targetLoading = Promise.withResolvers<void>();
			const failTargetLoad = Promise.withResolvers<void>();
			let pauseNextAbort = true;
			// The switch pauses right after its own stop, before it bumps the session generation.
			const abort = session.abort.bind(session);
			vi.spyOn(session, "abort").mockImplementation(async options => {
				await abort(options);
				if (!pauseNextAbort) return;
				pauseNextAbort = false;
				switchStopped.resolve();
				await resumeSwitch.promise;
			});
			// Loading the target fails once released, after the switch bumped the session generation: it rolls back.
			vi.spyOn(sessionManager, "setSessionFile").mockImplementation(async () => {
				targetLoading.resolve();
				await failTargetLoad.promise;
				throw new Error("The target session could not be loaded");
			});
			const switching = session.switchSession(path.join(tempDir.path(), "target.jsonl")).then(
				() => undefined,
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			let resuming: Promise<unknown> | undefined;
			try {
				await withTimeout(switchStopped.promise, 10_000, "The switch did not stop the old run");
				// A manual continue admitted during the switch, before it commits.
				resuming = session.resume().catch(() => undefined);
				resumeSwitch.resolve();
				await withTimeout(targetLoading.promise, 10_000, "The switch did not load its target");
				if (stop) await session.abort();
				failTargetLoad.resolve();
				expect(await switching).toBe("The target session could not be loaded");
				await resuming;
			} finally {
				resumeSwitch.resolve();
				failTargetLoad.resolve();
				await switching;
				await resuming;
			}
			await session.waitForIdle();
			expect(mock.calls.length).toBe(calls);
		},
	);

	it.each([
		{ successor: "prompt", stop: true },
		{ successor: "prompt", stop: false },
		{ successor: "wake", stop: true },
		{ successor: "wake", stop: false },
		{ successor: "resume", stop: true },
	] as const)(
		"leaves the retry of a task that starts while an older manual continue loads history (successor: $successor, stop before it: $stop)",
		async ({ successor: successorKind, stop }) => {
			const retryStarted = Promise.withResolvers<void>();
			const releaseRetry = Promise.withResolvers<void>();
			const sessionManager = SessionManager.inMemory();
			const { session, mock, retryEvents, lastOutcome } = createHookedSession({
				responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Successor answer."] }],
				sessionManager,
				hooks: ["auto_retry_start"],
				// The successor's retry waits at its announcement until the old manual continue has loaded history.
				onEvent: async event => {
					if (event.type === "auto_retry_start") {
						retryStarted.resolve();
						await releaseRetry.promise;
					}
				},
				messages: [
					{ role: "user", content: "Old task.", timestamp: Date.now() },
					assistantMessage({ content: [{ type: "text", text: "Old answer." }] }),
				],
			});
			const historyLoading = Promise.withResolvers<void>();
			const releaseHistory = Promise.withResolvers<void>();
			vi.spyOn(sessionManager, "isHistoryLoaded").mockReturnValueOnce(false);
			vi.spyOn(sessionManager, "loadHistory").mockImplementationOnce(async () => {
				historyLoading.resolve();
				await releaseHistory.promise;
			});

			const staleOutcome = session.resume().then(
				() => "returned",
				(error: unknown) => (error instanceof Error ? error.name : String(error)),
			);
			let successor: Promise<unknown> | undefined;
			try {
				await withTimeout(historyLoading.promise, 10_000, "The manual continue did not load history");
				if (stop) await session.abort();
				if (successorKind === "resume") {
					// A prompt the model still owes a reply, which a bare manual continue resumes.
					session.agent.appendMessage({ role: "user", content: "Successor task.", timestamp: Date.now() });
					successor = session.resume();
				} else if (successorKind === "prompt") {
					successor = session.prompt("Successor task.");
				} else {
					await startTask(session, "wake", "Successor task.");
				}
				await withTimeout(retryStarted.promise, 10_000, "The successor's retry did not start");
				releaseHistory.resolve();
				// The old manual continue finishes before the successor's retry goes on.
				await withTimeout(staleOutcome, 10_000, "The old manual continue did not finish");
				releaseRetry.resolve();
				await withTimeout(
					(async () => {
						while (retryEvents.length < 2) await Bun.sleep(1);
					})(),
					10_000,
					"The successor's retry did not end",
				);
			} finally {
				releaseHistory.resolve();
				releaseRetry.resolve();
				await successor;
			}
			await session.waitForIdle();
			expect({
				staleResume: await staleOutcome,
				retryEvents,
				calls: mock.calls.length,
				last: lastOutcome(),
			}).toMatchObject({
				staleResume: "returned",
				retryEvents: ["start 1", "end 1: success"],
				calls: 2,
				last: { stopReason: "stop", content: [{ type: "text", text: "Successor answer." }] },
			});
		},
	);

	it("leaves the retry and outcome of an IRC wake that starts while a stopped prompt flushes bash results", async () => {
		const retryStarted = Promise.withResolvers<void>();
		const releaseRetry = Promise.withResolvers<void>();
		const { session, mock, retryEvents, lastOutcome } = createHookedSession({
			responses: [{ throw: RETRIABLE_SERVER_ERROR }, { content: ["Wake answer."] }],
			hooks: ["auto_retry_start"],
			// The wake's retry waits at its announcement until the stopped prompt has gone on past its flush.
			onEvent: async event => {
				if (event.type === "auto_retry_start") {
					retryStarted.resolve();
					await releaseRetry.promise;
				}
			},
			messages: [
				{ role: "user", content: "Old task.", timestamp: Date.now() },
				assistantMessage({ content: [{ type: "text", text: "Old answer." }] }),
			],
		});
		// The typed prompt's flush of bash results is held.
		const flushing = Promise.withResolvers<void>();
		const releaseFlush = Promise.withResolvers<void>();
		const flushPending = BashRunner.prototype.flushPending;
		vi.spyOn(BashRunner.prototype, "flushPending").mockImplementationOnce(async function (this: BashRunner) {
			flushing.resolve();
			await releaseFlush.promise;
			return flushPending.call(this);
		});

		const stopped = session.prompt("Stopped task.").then(
			() => "returned",
			(error: unknown) => (error instanceof Error ? error.name : String(error)),
		);
		let outcomeAfterFlush: Outcome;
		try {
			await withTimeout(flushing.promise, 10_000, "The typed prompt did not flush bash results");
			await session.abort();
			await startTask(session, "wake", "Wake task.");
			await withTimeout(retryStarted.promise, 10_000, "The wake's retry did not start");
			releaseFlush.resolve();
			await withTimeout(stopped, 10_000, "The stopped prompt did not finish");
			// The wake's 503 is still its outcome while its retry waits.
			outcomeAfterFlush = lastOutcome();
			releaseRetry.resolve();
			await withTimeout(
				(async () => {
					while (retryEvents.length < 2) await Bun.sleep(1);
				})(),
				10_000,
				"The wake's retry did not end",
			);
		} finally {
			releaseFlush.resolve();
			releaseRetry.resolve();
			await stopped;
		}
		await session.waitForIdle();
		expect({
			outcomeAfterFlush: {
				stopReason: outcomeAfterFlush?.stopReason,
				errorMessage: outcomeAfterFlush?.errorMessage,
			},
			retryEvents,
			calls: mock.calls.length,
			last: lastOutcome(),
		}).toMatchObject({
			outcomeAfterFlush: { stopReason: "error", errorMessage: RETRIABLE_SERVER_ERROR },
			retryEvents: ["start 1", "end 1: success"],
			calls: 2,
			last: { stopReason: "stop", content: [{ type: "text", text: "Wake answer." }] },
		});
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
});
