/**
 * What a subagent task reports when its retry could not recover (retry-ownership plan v5.3, §3a evidence, §5 row 8, T5).
 *
 * A task's request gets a provider 429 and its retry does not answer. The task's result keeps that 429, with why its
 * retry could not run, against two replies that are not the task's outcome: the reply the retry's own run ends with
 * when its setup fails after its request was numbered but before anything was sent, and an external assistant reply
 * that arrives after the retry ended. The tests drive `runSubprocess` and read its result and the session's
 * `unresolvedRetryFailure`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, type MockHandler, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { retryOwnershipChecks } from "@oh-my-pi/pi-coding-agent/session/retry-ownership";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { localSession } from "./helpers/local-session";

type AutoRetryEndEvent = Extract<AgentSessionEvent, { type: "auto_retry_end" }>;

const MODEL_ID = "openai/retry-after-tool";
const RATE_LIMIT_429 = "429 Too Many Requests: rate limit exceeded";
/** The error the retry's model-call gate throws, before the loop numbers the request. */
const RETRY_SETUP_FAILED = "Request setup failed before send";
/** The error the retry's credential lookup throws, after the loop numbered the request and before anything is sent. */
const RETRY_NUMBERED_SETUP_FAILED = "Request setup failed after its request number was taken";
const EXTERNAL_REPLY = "An external reply that no request of this task produced.";

type RetryRun = {
	/**
	 * How the retry the 429 armed ends without an answer. `setup throws before its request`: its run's model-call gate
	 * throws, before the loop numbers a request. `setup throws after its request number`: its run's credential lookup
	 * throws after the loop numbered the request (`beginModelRequest`), before any dispatch. `fails too`: its request
	 * gets a second 429, past the budget. `no route`: the only route cools past the wait bound before its run chooses.
	 */
	retry: "setup throws before its request" | "setup throws after its request number" | "fails too" | "no route";
	structured?: boolean;
	/** Runs in the executor's wait for the session once the retry ended, before the result is read. */
	beforeResultRead?: (session: AgentSession) => Promise<void>;
};

describe("AgentSession retry task result", () => {
	let tempDir: TempDir;
	let fixtureDir: TempDir;
	let authStorage: AuthStorage;

	beforeAll(async () => {
		fixtureDir = TempDir.createSync("@pi-retry-task-result-fixture-");
		authStorage = await AuthStorage.create(path.join(fixtureDir.path(), "testauth.db"));
	});

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-retry-task-result-");
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
	});

	afterEach(() => {
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
		fixtureDir.removeSync();
	});

	const violations: string[] = [];
	beforeEach(() => {
		violations.length = 0;
		retryOwnershipChecks.onViolation = violation => violations.push(violation);
	});
	afterEach(() => {
		retryOwnershipChecks.onViolation = undefined;
		expect(violations).toEqual([]);
	});

	/** Numbers each run's subagent id: a run that leaves its id registered refuses no later run. */
	let runs = 0;

	/**
	 * A subagent's task reads a file, and its next request gets a 429 whose retry is armed; the retry's continuation is
	 * held at its 1 ms delay while the test sets up how the retry ends, then released. Returns the task's result and the
	 * session's kept failure.
	 */
	async function runRetryAfterTool(run: RetryRun) {
		const id = `RetryTaskResult${++runs}`;
		const mockApiSource = "test/retry-task-result";
		const toolBookkeepingDone = Promise.withResolvers<void>();
		const inputFile = path.join(tempDir.path(), "input.txt");
		await Bun.write(inputFile, "tool input");
		const responses: MockHandler[] = [
			{ content: [{ type: "toolCall", name: "read", arguments: { path: inputFile } }], usage: { input: 11 } },
			async () => {
				await toolBookkeepingDone.promise;
				return { throw: RATE_LIMIT_429 };
			},
			run.retry === "fails too" ? { throw: RATE_LIMIT_429 } : { content: ["Not the task's answer."] },
		];
		const mock = createMockModel({ id: "retry-after-tool", provider: "openai", responses });
		authStorage.keys.setRuntime("openai", "test-key");
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		vi.spyOn(registry, "getAvailable").mockReturnValue([mock]);

		let session: AgentSession | undefined;
		let retryArmed = false;
		const retryEnds: AutoRetryEndEvent[] = [];
		const retryScheduled = Promise.withResolvers<void>();
		const releaseRetry = Promise.withResolvers<void>();
		/** For `setup throws after its request number`: whether the loop had numbered the request when its setup threw. */
		let numberedAtSetupFailure: boolean | undefined;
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
				const live = localSession(handle);
				session = live;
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
					if (event.type === "auto_retry_end") retryEnds.push(event);
				});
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
			modelOverride: MODEL_ID,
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
				"retry.usageAwareFallback": false,
				"retry.baseDelayMs": 25,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": 1,
				"todo.enabled": false,
				"advisor.enabled": false,
				modelRoles: { default: MODEL_ID },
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
			if (!session) throw new Error("Expected the live subagent session");
			const live = session;
			if (run.retry === "setup throws before its request") {
				live.agent.addBeforeModelCall(() => {
					throw new Error(RETRY_SETUP_FAILED);
				});
			}
			if (run.retry === "setup throws after its request number") {
				// The retry's run is the next to look up a credential: the loop numbers its request first
				// (`beginModelRequest`), then the lookup throws, and the stream function is never called.
				const getApiKey = live.agent.getApiKey;
				const requestsBefore = live.agent.modelRequests;
				let thrown = false;
				live.agent.getApiKey = model => {
					if (thrown) return getApiKey?.(model);
					thrown = true;
					numberedAtSetupFailure = live.agent.modelRequests > requestsBefore;
					throw new Error(RETRY_NUMBERED_SETUP_FAILED);
				};
			}
			if (run.retry === "no route") {
				registry.suppressSelector(MODEL_ID, Date.now() + 60 * 60_000, "usage: the test's hour");
			}
			releaseRetry.resolve();
			const result = await withTimeout(running, 30_000, "The subagent did not finish");
			return {
				result,
				calls: mock.calls.length,
				retryEnds: retryEnds.map(({ success, attempt }) => ({ success, attempt })),
				routeStop: live.lastRouteStop,
				failure: live.unresolvedRetryFailure,
				numberedAtSetupFailure,
			};
		} finally {
			releaseRetry.resolve();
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

	describe("a retry whose own run fails in its setup before it sent anything", () => {
		it.each([false, true])(
			"control: keeps the 429 and the setup reason when the run's model-call gate throws before its request is numbered (structured: %p)",
			async structured => {
				const { result, calls, retryEnds, failure } = await runRetryAfterTool({
					retry: "setup throws before its request",
					structured,
				});
				expect({
					calls,
					exitCode: result.exitCode,
					retryEnds,
					kept: failure?.error.errorMessage,
					reason: failure?.reason,
					stderr: result.stderr,
				}).toEqual({
					calls: 2,
					exitCode: 1,
					retryEnds: [{ success: false, attempt: 1 }],
					kept: RATE_LIMIT_429,
					reason: RETRY_SETUP_FAILED,
					stderr: `[openai/retry-after-tool] ${RATE_LIMIT_429}\n${RETRY_SETUP_FAILED}`,
				});
			},
		);

		// Plan §3a "not evidence: a request number; numbered errors or aborts with no raw output (model-call guard,
		// payload-hook throw, adapter pre-send error)"; §7 R2 "own setup error after 429" (G8 no pre-send reason). The
		// retry's run fails in its credential setup after its request was numbered: nothing went out, so its reply is
		// why the retry could not run, not a newer provider outcome. 0e85a605: the reply carries a request number, so
		// `#isRetryRun` (TR:1254-1262, `order.request === undefined`) refuses it: no reason is kept, and the numbered
		// reply outranks the 429 as the task's outcome.
		it.each([false, true])(
			"keeps the 429 and the setup reason when the run's credential setup throws after its request was numbered, before any dispatch (structured: %p)",
			async structured => {
				const { result, calls, retryEnds, failure, numberedAtSetupFailure } = await runRetryAfterTool({
					retry: "setup throws after its request number",
					structured,
				});
				expect({
					numberedAtSetupFailure,
					calls,
					exitCode: result.exitCode,
					retryEnds,
					kept: failure?.error.errorMessage,
					reason: failure?.reason,
					stderr: result.stderr,
				}).toEqual({
					numberedAtSetupFailure: true,
					calls: 2,
					exitCode: 1,
					retryEnds: [{ success: false, attempt: 1 }],
					kept: RATE_LIMIT_429,
					reason: RETRY_NUMBERED_SETUP_FAILED,
					stderr: `[openai/retry-after-tool] ${RATE_LIMIT_429}\n${RETRY_NUMBERED_SETUP_FAILED}`,
				});
			},
		);
	});

	describe("an external assistant reply after the retry ended", () => {
		/** An assistant reply from outside the agent's runs, with text, as `Agent.emitExternalEvent` takes it. */
		async function emitExternalReply(session: AgentSession): Promise<void> {
			const reply: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: EXTERNAL_REPLY }],
				api: "openai-responses",
				provider: "openai",
				model: "retry-after-tool",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			};
			session.agent.emitExternalEvent({ type: "message_end", message: reply });
		}

		const RETRY_ENDS = ["no route", "fails too"] as const;

		it.each([...RETRY_ENDS])(
			"control: reports the kept 429 when no reply arrives after the retry ended (retry: %s)",
			async retry => {
				const { result, retryEnds, routeStop, failure } = await runRetryAfterTool({ retry });
				const [providerLine, ...rest] = result.stderr.split("\n");
				expect({
					exitCode: result.exitCode,
					retryEnds,
					providerLine,
					rest,
					keptCarries429: failure?.error.errorMessage?.includes(RATE_LIMIT_429),
				}).toEqual({
					exitCode: 1,
					retryEnds: [{ success: false, attempt: 1 }],
					providerLine: expect.stringMatching(
						/^\[openai\/retry-after-tool\] .*429 Too Many Requests: rate limit exceeded$/,
					),
					rest: retry === "no route" ? [routeStop?.reason ?? "(no route stop recorded)"] : [],
					keptCarries429: true,
				});
			},
		);

		// Plan §3a "external event: never evidence", §5 row 8 "external assistant reply: never settles, never evidence;
		// origin forced external", T5 (outcome selection). A reply from outside the task's runs is not the task's
		// outcome: the kept 429 stays the result. 0e85a605: the external reply is the session's newest reply
		// (`retryFailureOutranks` compares the kept failure with it, AS:5530-5533) and the transcript's last, so the
		// executor takes it as the task's answer (EX:2941-2972).
		it.each([...RETRY_ENDS])(
			"reports the kept 429, not an external reply that arrived after the retry ended (retry: %s)",
			async retry => {
				const { result, retryEnds, routeStop, failure } = await runRetryAfterTool({
					retry,
					beforeResultRead: emitExternalReply,
				});
				const [providerLine, ...rest] = result.stderr.split("\n");
				expect({
					exitCode: result.exitCode,
					retryEnds,
					providerLine,
					rest,
					keptCarries429: failure?.error.errorMessage?.includes(RATE_LIMIT_429),
					outputIsExternalReply: String(result.output).includes(EXTERNAL_REPLY),
				}).toEqual({
					exitCode: 1,
					retryEnds: [{ success: false, attempt: 1 }],
					providerLine: expect.stringMatching(
						/^\[openai\/retry-after-tool\] .*429 Too Many Requests: rate limit exceeded$/,
					),
					rest: retry === "no route" ? [routeStop?.reason ?? "(no route stop recorded)"] : [],
					keptCarries429: true,
					outputIsExternalReply: false,
				});
			},
		);
	});
});
