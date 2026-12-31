/**
 * An automatic retry whose request never goes out: a gate (the cost cap, or any other) stops the scheduled continuation
 * before it asks the model, or the run's deadline passed during the backoff, so no reply ends the retry saga. The
 * prompt still returns, the saga ends once as failed, and the session takes the next prompt.
 *
 * The control holds the retry's own answer in a slow `message_end` handler until the continuation is long over. The
 * saga then belongs to that answer: it must not end as failed because the continuation ended first.
 */
import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgSessionMaxCost } from "@oh-my-pi/pi-coding-agent/session/settings";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const SOURCE = "automatic-retry-without-reply-test";
const TIMEOUT = 20_000;

const OVERLOADED: MockResponse = { stopReason: "error", errorMessage: "503 service unavailable: overloaded" };
const DONE: MockResponse = { content: ["Done."] };

interface Setup {
	session: AgentSession;
	settings: Settings;
	/** The requests the model got so far. */
	requests: () => number;
	/** What each `auto_retry_end` said. */
	ends: { success: boolean; attempt: number; finalError?: string }[];
}

describe("an automatic retry that ends without a request", () => {
	let kit: LeanSessionKit | undefined;
	afterEach(async () => {
		setSystemTime();
		unregisterCustomApis(SOURCE);
		await kit?.[Symbol.asyncDispose]();
		kit = undefined;
	});

	/** A session whose first request fails and every later one is answered. */
	async function start(
		options: { maxCost?: number; deadline?: number; extensions?: ExtensionFactory[] } = {},
	): Promise<Setup> {
		registerMockApi(SOURCE);
		let requests = 0;
		const model = createMockModel({
			provider: "anthropic",
			id: "claude-stopped-retry",
			handler: () => (++requests === 1 ? OVERLOADED : DONE),
		});
		const settings = Settings.isolated({
			"retry.enabled": true,
			"retry.maxRetries": 3,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 10,
			"retry.modelFallback": false,
			"compaction.enabled": false,
			"todo.enabled": false,
			...(options.maxCost === undefined ? {} : { "session.maxCost": options.maxCost }),
		});
		kit = new LeanSessionKit("pi-stopped-retry-", {
			keys: ["anthropic"],
			registry: (authStorage, modelsPath) => new ModelRegistry(authStorage, modelsPath, { settings }),
		});
		const session = await kit.start({
			model,
			getApiKey: async () => "test-key",
			settings,
			cacheWarming: "off",
			deadline: options.deadline,
			extensions: options.extensions ?? [],
		});
		const ends: Setup["ends"] = [];
		session.subscribe(event => {
			if (event.type !== "auto_retry_end") return;
			ends.push({ success: event.success, attempt: event.attempt, finalError: event.finalError });
		});
		return { session, settings, requests: () => requests, ends };
	}

	async function promptReturns(session: AgentSession, text: string): Promise<void> {
		await withTimeout(session.prompt(text), 5_000, "prompt() still waits for a retry that never comes");
		await withTimeout(session.waitForIdle(), 5_000, "waitForIdle() still waits for a retry that never comes");
	}

	async function expectFailedOnceThenNextPrompt(
		{ session, requests, ends }: Setup,
		reopen: () => void,
		finalError = expect.stringContaining(OVERLOADED.errorMessage!),
	): Promise<void> {
		expect(requests()).toBe(1);
		expect(ends).toEqual([{ success: false, attempt: 1, finalError }]);
		expect(session.getLastAssistantMessage()).toEqual(
			finalError === "Retry cancelled" ? undefined : expect.objectContaining({ stopReason: "error" }),
		);
		expect(session.isRetrying).toBe(false);
		expect(session.isStreaming).toBe(false);

		reopen();
		await promptReturns(session, "Next prompt");
		expect(requests()).toBe(2);
		expect(session.getLastAssistantMessage()).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "Done." }],
		});
		expect(ends).toHaveLength(1);
	}

	it(
		"returns the prompt and ends the saga as failed when a gate stops the retry",
		async () => {
			const setup = await start();
			let calls = 0;
			setup.session.agent.addBeforeModelCall(() =>
				++calls === 2 ? { stop: true, reason: "stopped before its request" } : undefined,
			);
			await promptReturns(setup.session, "Prompt whose reply fails");
			await expectFailedOnceThenNextPrompt(setup, () => {});
		},
		TIMEOUT,
	);

	it(
		"returns the prompt and ends the saga as failed when the cost cap refuses the retry",
		async () => {
			const setup = await start({ maxCost: 1 });
			const { session, settings } = setup;
			// A subagent on the same gate reaches the cap while the retry waits.
			session.subscribe(event => {
				if (event.type === "auto_retry_start") session.costGate.record(2);
			});
			await promptReturns(session, "Prompt whose reply fails");
			expect(session.costCapRefusal).toBeDefined();
			await expectFailedOnceThenNextPrompt(setup, () => cfgSessionMaxCost.override(settings, 10));
		},
		TIMEOUT,
	);

	it(
		"returns the prompt and ends the saga as failed when the run's deadline passes during the backoff",
		async () => {
			const deadline = Date.now() + 600_000;
			const setup = await start({ deadline });
			setup.session.subscribe(event => {
				if (event.type === "auto_retry_start") setSystemTime(deadline + 1);
			});
			await promptReturns(setup.session, "Prompt whose reply fails");
			await expectFailedOnceThenNextPrompt(setup, () => setSystemTime());
		},
		TIMEOUT,
	);

	it(
		"ends the saga as cancelled when the retry was cancelled just before its run and a gate stops that run",
		async () => {
			const setup = await start();
			const { session } = setup;
			// The continuation is on its way but its run has not begun, so the cancel has no running turn to stop.
			const continueRun = session.agent.continue.bind(session.agent);
			spyOn(session.agent, "continue").mockImplementationOnce((...args) => {
				session.abortRetry();
				return continueRun(...args);
			});
			let calls = 0;
			session.agent.addBeforeModelCall(() => (++calls === 2 ? { stop: true } : undefined));
			await promptReturns(session, "Prompt whose reply fails");
			await expectFailedOnceThenNextPrompt(setup, () => {}, "Retry cancelled");
		},
		TIMEOUT,
	);

	it(
		"control: leaves the saga to the retry's own answer when that settles after the continuation ended",
		async () => {
			let heldPastContinuation = false;
			const live: { session?: AgentSession } = {};
			const holdsAnswer: ExtensionFactory = pi => {
				pi.on("message_end", async event => {
					if (event.message.role !== "assistant" || event.message.stopReason !== "stop") return;
					while (live.session?.agent.state.isStreaming) await Bun.sleep(1);
					// The continuation's own bookkeeping runs in the turns of the event loop after its run.
					await Bun.sleep(50);
					heldPastContinuation = true;
				});
			};
			const setup = await start({ extensions: [holdsAnswer] });
			const { session } = setup;
			live.session = session;
			const heldAtEnd: boolean[] = [];
			session.subscribe(event => {
				if (event.type === "auto_retry_end") heldAtEnd.push(heldPastContinuation);
			});
			await promptReturns(session, "Prompt whose reply fails once");
			expect(setup.requests()).toBe(2);
			expect(setup.ends).toEqual([{ success: true, attempt: 1, finalError: undefined }]);
			expect(heldAtEnd).toEqual([true]);
		},
		TIMEOUT,
	);
});
