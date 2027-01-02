/**
 * An Esc (`abortRetry`) that lands after an automatic retry's backoff ended, while its continuation still prepares
 * (the usage-aware check, the route choice) and before the continuation claims the agent, stops the retry: no retry
 * request goes out and the retry ends as cancelled. A message that a person queued in the same window still goes out.
 */
import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import type { Context } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const SOURCE = "automatic-retry-cancel-before-continue-test";
const TIMEOUT = 20_000;
const QUEUED = "A message queued while the retry prepared";

const OVERLOADED: MockResponse = { stopReason: "error", errorMessage: "503 service unavailable: overloaded" };
const DONE: MockResponse = { content: ["Done."] };

interface Setup {
	session: AgentSession;
	/** The serialized context of each request the model got. */
	requests: string[];
	ends: { success: boolean; finalError?: string }[];
}

describe("a retry cancelled while its continuation prepares", () => {
	let kit: LeanSessionKit | undefined;
	afterEach(async () => {
		mock.restore();
		unregisterCustomApis(SOURCE);
		await kit?.[Symbol.asyncDispose]();
		kit = undefined;
	});

	/**
	 * A session whose first request fails and every later one is answered. `inWindow` runs once, in the first usage
	 * check after the retry began: the backoff has ended and the continuation has passed its scheduling check.
	 */
	async function start(inWindow: (session: AgentSession) => void): Promise<Setup> {
		registerMockApi(SOURCE);
		const requests: string[] = [];
		const model = createMockModel({
			provider: "anthropic",
			id: "claude-cancelled-retry",
			handler: (context: Context) => {
				requests.push(JSON.stringify(context.messages));
				return requests.length === 1 ? OVERLOADED : DONE;
			},
		});
		const settings = Settings.isolated({
			"retry.enabled": true,
			"retry.maxRetries": 3,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 10,
			"retry.modelFallback": false,
			"retry.usageAwareFallback": true,
			"compaction.enabled": false,
			"todo.enabled": false,
		});
		kit = new LeanSessionKit("pi-cancelled-retry-", {
			keys: ["anthropic"],
			registry: (authStorage, modelsPath) => new ModelRegistry(authStorage, modelsPath, { settings }),
		});
		const session = await kit.start({ model, getApiKey: async () => "test-key", settings, cacheWarming: "off" });
		const ends: Setup["ends"] = [];
		let armed = false;
		session.subscribe(event => {
			if (event.type === "auto_retry_start") armed = true;
			if (event.type === "auto_retry_end") ends.push({ success: event.success, finalError: event.finalError });
		});
		const check = TurnRecovery.prototype.maybeApplyUsageAwareFallback;
		spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["maybeApplyUsageAwareFallback"]>
		) {
			if (armed) {
				armed = false;
				inWindow(session);
			}
			return check.apply(this, args);
		});
		return { session, requests, ends };
	}

	async function settle(session: AgentSession, prompt: Promise<unknown>): Promise<void> {
		await withTimeout(prompt, 5_000, "prompt() did not return");
		await withTimeout(session.waitForIdle(), 5_000, "waitForIdle() did not return");
	}

	it(
		"sends no retry request and ends the retry as cancelled",
		async () => {
			const { session, requests, ends } = await start(session => session.abortRetry());
			await settle(session, session.prompt("Prompt whose reply fails"));
			expect(requests).toHaveLength(1);
			expect(ends).toEqual([{ success: false, finalError: "Retry cancelled" }]);
			expect(session.isRetrying).toBe(false);
			expect(session.isStreaming).toBe(false);
		},
		TIMEOUT,
	);

	it(
		"still sends a message a person queued in the same window",
		async () => {
			const { session, requests } = await start(session => {
				session.abortRetry();
				void session.followUp(QUEUED);
			});
			await settle(session, session.prompt("Prompt whose reply fails"));
			await withTimeout(
				(async () => {
					while (!requests.some(request => request.includes(QUEUED))) await Bun.sleep(10);
				})(),
				5_000,
				"the queued message never reached a request",
			);
			await settle(session, Promise.resolve());
			expect(requests.filter(request => request.includes(QUEUED))).toHaveLength(1);
			expect(session.getLastAssistantMessage()).toMatchObject({ content: [{ type: "text", text: "Done." }] });
		},
		TIMEOUT,
	);
});
