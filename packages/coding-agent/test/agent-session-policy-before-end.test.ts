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

	async function createSession(responses: MockHandler[], beforeSession: (agent: Agent) => void) {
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
		beforeSession(agent);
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
		});
		sessionToDispose = session;
		return { session, agent, mock };
	}

	async function stopJustBeforeEndRegistration(stop: boolean) {
		const sawFailureEnd = Promise.withResolvers<void>();
		// The subscriber installed below closes over this before `createSession` returns the session
		// it is assigned, so there is nothing to initialise it with at its declaration.
		// oxlint-disable-next-line prefer-const
		let sessionForStop: AgentSession | undefined;
		let stopped: Promise<void> | undefined;
		const retryEvents: string[] = [];
		const { session, agent, mock } = await createSession(
			[{ throw: RETRIABLE_SERVER_ERROR }, { content: [FRESH_ANSWER] }],
			core => {
				core.subscribe(event => {
					if (
						event.type !== "agent_end" ||
						!event.messages.some(
							message =>
								message.role === "assistant" &&
								message.stopReason === "error" &&
								message.errorMessage?.includes("503"),
						)
					)
						return;
					if (stop && !stopped) {
						stopped = sessionForStop?.abort();
						void stopped?.catch(noop);
					}
					sawFailureEnd.resolve();
				});
			},
		);
		sessionForStop = session;
		session.subscribe(event => {
			if (event.type === "auto_retry_start" || event.type === "auto_retry_end") retryEvents.push(event.type);
		});
		await withTimeout(sdkPrompt(agent, FRESH_PROMPT), BOUND_MS, "Core failure did not settle");
		await withTimeout(sawFailureEnd.promise, BOUND_MS, "Actual 503 did not reach agent_end");
		if (stop && !stopped) throw new Error("Stop did not start");
		await withTimeout(stopped ?? Promise.resolve(), BOUND_MS, "Stop did not finish");
		await withTimeout(session.waitForIdle(), BOUND_MS, "Session did not settle");
		return { requests: requestedPrompts(mock), retryEvents };
	}

	it("Policy control: the 503 reaches agent_end and the session retries it without Stop", async () => {
		expect(await stopJustBeforeEndRegistration(false)).toEqual({
			requests: [FRESH_PROMPT, FRESH_PROMPT],
			retryEvents: ["auto_retry_start", "auto_retry_end"],
		});
	});

	it("Policy entry: a stop before the session registers that real 503 end forbids a retry", async () => {
		expect(await stopJustBeforeEndRegistration(true)).toEqual({ requests: [FRESH_PROMPT], retryEvents: [] });
	});
});
