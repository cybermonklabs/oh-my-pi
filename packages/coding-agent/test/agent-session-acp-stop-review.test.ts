import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { dispatchWhenOpen, reportDispatch } from "@oh-my-pi/pi-ai/utils/dispatch-hold";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const BOUND_MS = 10_000;
const OLDER_PROMPT = "Older task.";
const WAITING_PROMPT = "Prompt waiting for the core.";
const FRESH_PROMPT = "Fresh SDK task.";
const FRESH_ANSWER = "The fresh task answered.";
const RETRIABLE_SERVER_ERROR = "503 service unavailable: overloaded_error";
const noop = (): void => {};

function requestedPrompts(mock: MockModel, from = 0): (string | undefined)[] {
	return mock.calls.slice(from).map(call => {
		const user = call.context.messages.findLast(message => message.role === "user");
		return typeof user?.content === "string"
			? user.content
			: user?.content.find(block => block.type === "text")?.text;
	});
}

function sdkPrompt(agent: Agent, text: string): Promise<void> {
	return agent.prompt([{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }]);
}

function holdOlderResponse() {
	const requested = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const releaseResponse = (): void => release.resolve();
	const respond: MockHandler = async (_context, options) => {
		const signal = options?.signal;
		if (signal?.aborted) releaseResponse();
		else signal?.addEventListener("abort", releaseResponse, { once: true });
		requested.resolve();
		try {
			await withTimeout(release.promise, BOUND_MS, "Older mock response was not released");
			return signal?.aborted
				? { stopReason: "aborted", errorMessage: "Older request stopped." }
				: { content: ["The older task answered."] };
		} finally {
			signal?.removeEventListener("abort", releaseResponse);
		}
	};
	return { requested: requested.promise, release: releaseResponse, respond };
}

describe("AgentSession Stop scope", () => {
	let tempDir: TempDir | undefined;
	let authStorage: AuthStorage | undefined;
	let sessionToDispose: AgentSession | undefined;

	afterEach(async () => {
		try {
			if (sessionToDispose) {
				await withTimeout(sessionToDispose.dispose(), BOUND_MS, "Session disposal did not finish");
			}
		} finally {
			sessionToDispose = undefined;
			vi.restoreAllMocks();
			authStorage?.close();
			authStorage = undefined;
			tempDir?.removeSync();
			tempDir = undefined;
		}
	});

	async function createSession(responses: MockHandler[], beforeAgentStart?: (prompt: string) => Promise<void>) {
		tempDir = TempDir.createSync("@pi-retry-stop-scope-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const mock = createMockModel({ responses, handler: { content: ["Unscripted request."] } });
		const agent = new Agent({
			getApiKey: requestModel => modelRegistry.resolver(requestModel, agent.sessionId),
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: (requestModel, context, options) =>
				dispatchWhenOpen(options?.beforeDispatch, options?.signal, () => {
					reportDispatch(options?.beforeDispatch);
					return mock.stream(requestModel, context, options);
				}),
		});
		const extensionRunner = beforeAgentStart
			? { hasHandlers: () => false, emitBeforeAgentStart: beforeAgentStart }
			: undefined;
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions")),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": true,
				"retry.baseDelayMs": 25,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": 2,
				"retry.modelFallback": false,
				"features.unexpectedStopDetection": "none",
			}),
			modelRegistry,
			extensionRunner: extensionRunner as never,
		});
		sessionToDispose = session;
		return { session, agent, mock };
	}

	async function steerWithOlderStop(phase: "finished-before-prompt" | "unwinding-in-setup" | "finishes-while-live") {
		const older = holdOlderResponse();
		const newer = holdOlderResponse();
		const stopAtCleanup = Promise.withResolvers<void>();
		const releaseStop = Promise.withResolvers<void>();
		const inSetup = Promise.withResolvers<void>();
		const releaseSetup = Promise.withResolvers<void>();
		const { session, agent, mock } = await createSession([older.respond, newer.respond], async text => {
			if (text !== FRESH_PROMPT) return;
			inSetup.resolve();
			await withTimeout(releaseSetup.promise, BOUND_MS, "Fresh setup stayed held");
		});
		const original = GoalRuntime.prototype.onTaskAborted;
		vi.spyOn(GoalRuntime.prototype, "onTaskAborted").mockImplementation(async function (this: GoalRuntime, ...args) {
			stopAtCleanup.resolve();
			await withTimeout(releaseStop.promise, BOUND_MS, "Older stop stayed held");
			return original.apply(this, args);
		});
		const old = sdkPrompt(agent, OLDER_PROMPT);
		void old.catch(noop);
		let stop: Promise<unknown> | undefined;
		let fresh: Promise<boolean> | undefined;
		let steer: Promise<boolean> | undefined;
		try {
			await withTimeout(older.requested, BOUND_MS, "Older request did not go out");
			stop = session.abort();
			void stop.catch(noop);
			await withTimeout(stopAtCleanup.promise, BOUND_MS, "Older stop did not reach final cleanup");
			if (phase === "finished-before-prompt") {
				releaseStop.resolve();
				await withTimeout(stop, BOUND_MS, "Older stop did not finish before new prompt");
			}
			fresh = session.prompt(FRESH_PROMPT, { origin: "outside" });
			void fresh.catch(noop);
			await withTimeout(inSetup.promise, BOUND_MS, "Fresh client prompt did not reach setup");
			expect(agent.state.isStreaming).toBe(false);
			if (phase === "finishes-while-live") {
				releaseSetup.resolve();
				await withTimeout(newer.requested, BOUND_MS, "Fresh client prompt did not send");
				releaseStop.resolve();
				await withTimeout(stop, BOUND_MS, "Older stop did not finish while fresh run was live");
				expect(agent.state.isStreaming).toBe(true);
			}
			steer = session.joinActiveTurn("Steer to the new request.", undefined, { queue: "followUp" });
			void steer.catch(noop);
			releaseSetup.resolve();
			await withTimeout(newer.requested, BOUND_MS, "The fresh request never went out");
			const admitted = await withTimeout(steer, BOUND_MS, "ACP steer never resolved");
			expect(requestedPrompts(mock)).toEqual([OLDER_PROMPT, FRESH_PROMPT]);
			newer.release();
			await withTimeout(fresh, BOUND_MS, "Fresh turn did not settle");
			return { admitted, delivered: requestedPrompts(mock).includes("Steer to the new request.") };
		} finally {
			releaseStop.resolve();
			releaseSetup.resolve();
			older.release();
			newer.release();
			await withTimeout(Promise.allSettled([old, stop, fresh, steer]), BOUND_MS, "ACP test cleanup did not finish");
		}
	}

	it("ACP control: admits and delivers a steer arriving in client setup after the older stop finishes", async () => {
		expect(await steerWithOlderStop("finished-before-prompt")).toEqual({ admitted: true, delivered: true });
	});

	it("ACP: admits and delivers a steer arriving in fresh client setup while the older stop unwinds", async () => {
		expect(await steerWithOlderStop("unwinding-in-setup")).toEqual({ admitted: true, delivered: true });
	});

	it("ACP: keeps the new live client turn steerable when the older stop finishes", async () => {
		expect(await steerWithOlderStop("finishes-while-live")).toEqual({ admitted: true, delivered: true });
	});

});
