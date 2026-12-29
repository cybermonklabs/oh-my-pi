/**
 * A classifier refusal's same-model retries count right when the close of an earlier retry is slow: the close
 * writes the retry's outcome (an `entry_patch` that sets `retryRecovery` on the refused attempt's entry), and the
 * test holds that write open while the run goes on. The reply after the tool is refused again, so a second retry
 * saga starts while the first one's close still waits on its write.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { DispatchHold, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { retryOwnershipChecks } from "@oh-my-pi/pi-coding-agent/session/retry-ownership";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const violations: string[] = [];
beforeEach(() => {
	violations.length = 0;
	retryOwnershipChecks.onViolation = violation => violations.push(violation);
});
afterEach(() => {
	retryOwnershipChecks.onViolation = undefined;
	expect(violations).toEqual([]);
});

const REFUSAL: MockResponse = {
	content: [],
	stopReason: "error",
	stopDetails: { type: "refusal", category: "cyber", explanation: "Classifier declined the request." },
	errorMessage: "Refusal (cyber): Classifier declined.",
};

/** A retryable provider failure. */
const RETRIABLE_SERVER_ERROR = "503 service unavailable: overloaded_error";

/** An upper bound that turns a hang into a failure; nothing waits for it to pass. */
const BOUND_MS = 10_000;
/** The event-loop turns a check gives `waitForIdle()` or a stop: a bound in turns of the loop, not in time. */
const IDLE_CHECK_TURNS = 200;

/** Whether `work` settles within {@link IDLE_CHECK_TURNS} event-loop turns: `"settled"`, else `"pending"`. */
function settlesWithinTurns(work: Promise<unknown>): Promise<"settled" | "pending"> {
	const turns = (async () => {
		for (let turn = 0; turn < IDLE_CHECK_TURNS; turn++) await nextTurn();
		return "pending" as const;
	})();
	return Promise.race([work.then(() => "settled" as const), turns]);
}

function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected bundled model ${provider}/${id}`);
	return model;
}

function selector(model: Model): string {
	return `${model.provider}/${model.id}`;
}

describe("a classifier refusal's same-model retries while an earlier retry's close writes its outcome", () => {
	const primary = bundled("anthropic", "claude-sonnet-4-5");
	const fallback = bundled("openai", "gpt-4o-mini");
	let session: AgentSession | undefined;

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		vi.restoreAllMocks();
	});

	it("gives the second saga's refused model its own two retries, then walks the chain", async () => {
		const requested: string[] = [];
		// Saga 1: the first request is refused and its retry is served with a tool call; the close of saga 1 then
		// writes its outcome, held open. Saga 2: every later request to the primary is refused; the fallback answers.
		const respond = (model: Model): MockResponse => {
			const key = selector(model);
			const prior = requested.filter(entry => entry === key).length;
			requested.push(key);
			if (key === selector(fallback)) return { content: ["fallback answered"] };
			if (prior === 1) return { content: [{ type: "toolCall", name: "read", arguments: { path: "notes.txt" } }] };
			return REFUSAL;
		};
		const mock = createMockModel();
		const readTool: AgentTool = {
			name: "read",
			label: "Read",
			description: "Reads a file",
			parameters: type({ "path?": "string" }),
			execute: async () => ({ content: [{ type: "text" as const, text: "notes" }], details: {} }),
		};
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		authStorage.keys.setRuntime("openai", "openai-test-key");
		const manager = SessionManager.inMemory();

		// Hold the first write of a retry's outcome until the second saga has announced its first retry.
		let outcomeWrites = 0;
		const outcomeHeld = Promise.withResolvers<void>();
		const releaseOutcome = Promise.withResolvers<void>();
		const patchEntries = manager.patchEntries.bind(manager);
		manager.patchEntries = (async (patches: Parameters<SessionManager["patchEntries"]>[0]) => {
			const outcome = patches.some(patch => patch.message?.retryRecovery !== undefined);
			if (outcome && outcomeWrites++ === 0) {
				outcomeHeld.resolve();
				await releaseOutcome.promise;
			}
			await patchEntries(patches);
		}) as SessionManager["patchEntries"];

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 1,
			"retry.fallbackChains": { default: [selector(fallback)] },
			"features.unexpectedStopDetection": "none",
			"todo.enabled": false,
		});
		settings.setModelRole("default", selector(primary));
		session = new AgentSession({
			agent: new Agent({
				getApiKey: model => `${model.provider}-test-key`,
				initialState: { model: primary, systemPrompt: ["Test"], tools: [readTool], messages: [] },
				streamFn: (model, context, options) => {
					mock.push(respond(model));
					return mock.stream(model, context, options);
				},
				convertToLlm,
			}),
			sessionManager: manager,
			settings,
			modelRegistry: new ModelRegistry(authStorage),
		});
		const starts: number[] = [];
		const ends: Array<{ success: boolean; attempt: number }> = [];
		let heldWhenSecondSagaStarted = false;
		session.subscribe((event: AgentSessionEvent) => {
			if (event.type === "auto_retry_start") {
				starts.push(event.attempt);
				// The second saga's first retry: let the first saga's close finish now.
				if (starts.length === 2) {
					heldWhenSecondSagaStarted = outcomeWrites === 1;
					releaseOutcome.resolve();
				}
			}
			if (event.type === "auto_retry_end") ends.push({ success: event.success, attempt: event.attempt });
		});

		await session.prompt("Read notes.txt, then answer.");
		await session.waitForIdle();
		releaseOutcome.resolve();

		const p = selector(primary);
		expect({ heldWhenSecondSagaStarted, requested }).toEqual({
			heldWhenSecondSagaStarted: true,
			// Saga 1: refused, served (the tool call). Saga 2: refused, two same-model retries refused, then the walk.
			requested: [p, p, p, p, p, selector(fallback)],
		});
		expect(ends.map(end => end.success)).toEqual([true, true]);
	});

	it.each(["after the second saga ended and the test checked idle", "as soon as it is held (control)"] as const)(
		"reports idle only once the first saga's held outcome write ends, released %s",
		async releaseAt => {
			const requested: string[] = [];
			// The same run as above: saga 1 is refused once and served with a tool call, and its close writes its outcome,
			// held open. Saga 2: every later request to the primary is refused; the fallback answers.
			const respond = (model: Model): MockResponse => {
				const key = selector(model);
				const prior = requested.filter(entry => entry === key).length;
				requested.push(key);
				if (key === selector(fallback)) return { content: ["fallback answered"] };
				if (prior === 1) return { content: [{ type: "toolCall", name: "read", arguments: { path: "notes.txt" } }] };
				return REFUSAL;
			};
			const mock = createMockModel();
			const readTool: AgentTool = {
				name: "read",
				label: "Read",
				description: "Reads a file",
				parameters: type({ "path?": "string" }),
				execute: async () => ({ content: [{ type: "text" as const, text: "notes" }], details: {} }),
			};
			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
			authStorage.keys.setRuntime("openai", "openai-test-key");
			const manager = SessionManager.inMemory();

			// Hold the first write of a retry's outcome past the second saga's end and an idle check; the control lets it
			// go on at once, so the same check finds nothing left to wait for.
			let outcomeWrites = 0;
			let outcomeReleased = false;
			const releaseOutcome = Promise.withResolvers<void>();
			const release = () => {
				outcomeReleased = true;
				releaseOutcome.resolve();
			};
			const patchEntries = manager.patchEntries.bind(manager);
			manager.patchEntries = (async (patches: Parameters<SessionManager["patchEntries"]>[0]) => {
				const outcome = patches.some(patch => patch.message?.retryRecovery !== undefined);
				if (outcome && outcomeWrites++ === 0) {
					if (releaseAt === "as soon as it is held (control)") release();
					await releaseOutcome.promise;
				}
				await patchEntries(patches);
			}) as SessionManager["patchEntries"];

			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.baseDelayMs": 1,
				"retry.fallbackChains": { default: [selector(fallback)] },
				"features.unexpectedStopDetection": "none",
				"todo.enabled": false,
			});
			settings.setModelRole("default", selector(primary));
			session = new AgentSession({
				agent: new Agent({
					getApiKey: model => `${model.provider}-test-key`,
					initialState: { model: primary, systemPrompt: ["Test"], tools: [readTool], messages: [] },
					// As a transport does: the request goes out past the loop's hold, which hears of it, before the model answers.
					streamFn: (model, context, options) => {
						(options?.beforeDispatch as DispatchHold | undefined)?.onDispatch?.();
						mock.push(respond(model));
						return mock.stream(model, context, options);
					},
					convertToLlm,
				}),
				sessionManager: manager,
				settings,
				modelRegistry: new ModelRegistry(authStorage),
			});
			const starts: number[] = [];
			const ends: boolean[] = [];
			let heldWhenSecondSagaStarted = false;
			// The second saga has ended: an end that comes after the fallback's request. The control shows the idle check
			// from this point sees the session idle when no write is held.
			const secondSagaEnded = Promise.withResolvers<void>();
			session.subscribe((event: AgentSessionEvent) => {
				if (event.type === "auto_retry_start") {
					starts.push(event.attempt);
					if (starts.length === 2) heldWhenSecondSagaStarted = outcomeWrites === 1 && !outcomeReleased;
				}
				if (event.type === "auto_retry_end") {
					ends.push(event.success);
					if (requested.includes(selector(fallback))) secondSagaEnded.resolve();
				}
			});

			const prompted = session.prompt("Read notes.txt, then answer.");
			let secondSagaEndedBeforeRelease = false;
			let atCheck: "settled" | "pending" | undefined;
			let afterRelease: "idle" | undefined;
			try {
				// On a tree where the second saga waits on the first saga's write, this bound passes: that is the failure.
				secondSagaEndedBeforeRelease = await withTimeout(
					secondSagaEnded.promise,
					BOUND_MS,
					"The second saga's run did not end before the release",
				).then(
					() => true,
					() => false,
				);
				if (secondSagaEndedBeforeRelease) atCheck = await settlesWithinTurns(session.waitForIdle());
				release();
				await withTimeout(secondSagaEnded.promise, BOUND_MS, "The second saga's run did not end");
				await withTimeout(session.waitForIdle(), BOUND_MS, "The session did not go idle after the release");
				afterRelease = "idle";
			} finally {
				release();
				await prompted.catch(() => {});
			}

			const p = selector(primary);
			const held = releaseAt === "after the second saga ended and the test checked idle";
			expect({
				heldWhenSecondSagaStarted,
				secondSagaEndedBeforeRelease,
				atCheck,
				afterRelease,
				ends,
				requested,
			}).toEqual({
				// The second saga announces its first retry while the first saga's write is still held.
				heldWhenSecondSagaStarted: held,
				secondSagaEndedBeforeRelease: true,
				// Held: the first saga's close is still writing its outcome, so the session is not idle until it ends.
				// The control: nothing is left, and the same check sees the session idle.
				atCheck: held ? "pending" : "settled",
				afterRelease: "idle",
				ends: [true, true],
				// Saga 1: refused, served (the tool call). Saga 2: refused, two same-model retries refused, then the walk.
				requested: [p, p, p, p, p, selector(fallback)],
			});
		},
	);

	it.each(["after the newer saga ended, an idle check and a stop", "as soon as it is held (control)"] as const)(
		"reports idle only once an unanswered saga's held end write ends, and stops without waiting for it, released %s",
		async releaseAt => {
			const held = releaseAt !== "as soon as it is held (control)";
			const mock = createMockModel({
				responses: [
					// Saga A: the request fails and its only retry fails too: its budget is spent and it ends unanswered.
					{ throw: RETRIABLE_SERVER_ERROR },
					{ throw: RETRIABLE_SERVER_ERROR },
					// Saga B: the newer request fails and its retry answers.
					{ throw: RETRIABLE_SERVER_ERROR },
					{ content: ["Recovered."] },
				],
			});
			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
			const manager = SessionManager.inMemory();

			// Hold the first write of a retry's outcome: saga A's end stamps its failed turn superseded. The control
			// lets it go on at once, so the same checks find nothing left to wait for.
			let outcomeWrites = 0;
			let outcomeReleased = false;
			const outcomeHeld = Promise.withResolvers<void>();
			const releaseOutcome = Promise.withResolvers<void>();
			const release = () => {
				outcomeReleased = true;
				releaseOutcome.resolve();
			};
			const patchEntries = manager.patchEntries.bind(manager);
			manager.patchEntries = (async (patches: Parameters<SessionManager["patchEntries"]>[0]) => {
				const outcome = patches.some(patch => patch.message?.retryRecovery !== undefined);
				if (outcome && outcomeWrites++ === 0) {
					outcomeHeld.resolve();
					if (!held) release();
					await releaseOutcome.promise;
				}
				await patchEntries(patches);
			}) as SessionManager["patchEntries"];

			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": true,
				"retry.baseDelayMs": 1,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
				"features.unexpectedStopDetection": "none",
				"todo.enabled": false,
			});
			settings.setModelRole("default", selector(primary));
			session = new AgentSession({
				agent: new Agent({
					getApiKey: model => `${model.provider}-test-key`,
					initialState: { model: primary, systemPrompt: ["Test"], tools: [], messages: [] },
					// As a transport does: the request goes out past the loop's hold, which hears of it, before the model answers.
					streamFn: (model, context, options) => {
						(options?.beforeDispatch as DispatchHold | undefined)?.onDispatch?.();
						return mock.stream(model, context, options);
					},
					convertToLlm,
				}),
				sessionManager: manager,
				settings,
				modelRegistry: new ModelRegistry(authStorage),
			});
			const live = session;
			const ends: boolean[] = [];
			// Saga A ends unanswered; only saga B ends with a success.
			const newerSagaEnded = Promise.withResolvers<void>();
			live.subscribe((event: AgentSessionEvent) => {
				if (event.type !== "auto_retry_end") return;
				ends.push(event.success);
				if (event.success) newerSagaEnded.resolve();
			});

			const prompted = live.prompt("First task.");
			let newerSagaEndedBeforeRelease = false;
			let idleAtCheck: "settled" | "pending" | undefined;
			let stopAtCheck: "settled" | "pending" | undefined;
			let writeHeldAtStop: boolean | undefined;
			let afterRelease: "idle" | undefined;
			let stopping: Promise<unknown> | undefined;
			try {
				await withTimeout(outcomeHeld.promise, BOUND_MS, "Saga A's end write was not reached");
				// Saga B: a second request of the same task, made while saga A's end still writes.
				await live.agent.waitForIdle();
				await live.followUp("Second request.", undefined, { synthetic: true });
				live.resumeAfterAskReanswer();
				// On a tree where the newer saga waits on saga A's write, this bound passes: that is the failure.
				newerSagaEndedBeforeRelease = await withTimeout(
					newerSagaEnded.promise,
					BOUND_MS,
					"The newer saga did not end before the release",
				).then(
					() => true,
					() => false,
				);
				if (newerSagaEndedBeforeRelease) {
					idleAtCheck = await settlesWithinTurns(live.waitForIdle());
					stopping = live.abort();
					stopAtCheck = await settlesWithinTurns(stopping);
					writeHeldAtStop = !outcomeReleased;
				}
				release();
				await withTimeout(newerSagaEnded.promise, BOUND_MS, "The newer saga did not end");
				if (stopping) await withTimeout(stopping, BOUND_MS, "The stop did not return after the release");
				await withTimeout(live.waitForIdle(), BOUND_MS, "The session did not go idle after the release");
				afterRelease = "idle";
			} finally {
				release();
				await prompted.catch(() => {});
			}

			expect({
				newerSagaEndedBeforeRelease,
				idleAtCheck,
				stopAtCheck,
				writeHeldAtStop,
				afterRelease,
				ends,
				calls: mock.calls.length,
			}).toEqual({
				newerSagaEndedBeforeRelease: true,
				// Held: saga A's end is still writing, so the session is not idle until that write ends. The control: the
				// same check sees the session idle.
				idleAtCheck: held ? "pending" : "settled",
				// The stop returns at once: it does not wait for saga A's held write.
				stopAtCheck: "settled",
				writeHeldAtStop: held,
				afterRelease: "idle",
				// A saga close publishes its end first and writes its stamps after: saga A's unanswered end goes out before
				// saga B's success, held write or not.
				ends: [false, true],
				calls: 4,
			});
		},
	);
});
