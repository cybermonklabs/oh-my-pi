import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { agentPauseGate, type StreamFn } from "@oh-my-pi/pi-agent-core";
import { type FetchImpl, type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { CompactionMethod } from "@oh-my-pi/pi-coding-agent/session/compaction/types";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { assistantMessage, sonnet, useSessionHarness } from "./helpers/agent-session-8";
import { withOfficialAnthropicEndpoint } from "./helpers/anthropic-endpoint";
import {
	headersOnly,
	refused,
	silent,
	slowReply,
	timeOnFakeClock,
	useFakeOutageClock,
	withPlainRequestBodies,
} from "./helpers/provider-outage";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
/** The silence one request is allowed, and a minute for the next model. */
const LIMIT = 6 * MINUTE;
/** What the steps of {@link endTurn}'s clock, which a pause can start inside of, add up to. */
const CLOCK_SLACK = 20 * SECOND;
/** Where a test stops waiting for a turn that does not end. */
const GIVE_UP = 90 * MINUTE;

function haiku(): Model {
	const model = getBundledModel("anthropic", "claude-haiku-4-5");
	if (!model) throw new Error("Expected bundled anthropic/claude-haiku-4-5");
	return model;
}

describe("automatic compaction while no provider answers", () => {
	withOfficialAnthropicEndpoint();
	withPlainRequestBodies();
	const harness = useSessionHarness();

	// The provider's modules load on the first request, and the fake clock would run on while they do.
	beforeAll(async () => {
		const context = { messages: [{ role: "user" as const, content: "warm up", timestamp: 1 }] };
		await streamSimple(sonnet(), context, { apiKey: "test-key", fetch: refused, maxHttpAttempts: 1 }).result();
	});

	afterEach(() => {
		// The gate belongs to the process: a later test must not find it engaged.
		agentPauseGate.resume();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	/** Runs one turn that ends over the compaction trigger, with `fetch` under each request compaction makes. */
	async function endTurn(
		fetch: (input: Parameters<FetchImpl>[0], init: RequestInit | undefined, model: string) => Promise<Response>,
		{
			methodOrder = ["handoff", "shake", "soft"],
			models = [sonnet()],
			settings = {},
			atMinute = {},
			earlierTurnTokens,
		}: {
			methodOrder?: CompactionMethod[];
			models?: Model[];
			settings?: Record<string, unknown>;
			/** What happens once the clock reaches a minute of the turn. */
			atMinute?: Record<number, () => void>;
			/** Runs a turn of this size first, such as one that starts a compaction in the background. */
			earlierTurnTokens?: number;
		} = {},
	) {
		useFakeOutageClock();
		vi.spyOn(harness.modelRegistry, "getAvailable").mockReturnValue(models);

		const sessionManager = SessionManager.inMemory(harness.cwd);
		for (let i = 0; i < 3; i++) {
			sessionManager.appendMessage({
				role: "user",
				content: `request ${i} ${"detail ".repeat(2_000)}`,
				timestamp: 1,
			});
			sessionManager.appendMessage(assistantMessage(`answer ${i} ${"finding ".repeat(2_000)}`, { timestamp: 1 }));
		}
		const requests: string[] = [];
		const { session, settings: sessionSettings } = harness.create({
			mock: {
				responses: [earlierTurnTokens, 150_000].flatMap(input =>
					input === undefined ? [] : [{ content: ["done"], usage: { input } }],
				),
			},
			model: models[0],
			sessionManager,
			agent: {
				convertToLlm,
				initialState: {
					model: models[0],
					systemPrompt: ["Test"],
					tools: [],
					messages: sessionManager.buildSessionContext().messages,
				},
			},
			config: { sideStreamFn: (model, context, options) => sideStream(model, context, options) },
			settings: {
				"compaction.enabled": true,
				"compaction.methodOrder": methodOrder,
				"compaction.thresholdTokens": 100_000,
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"retry.enabled": true,
				...settings,
			},
		});
		const sideStream: StreamFn = createSettingsAwareStreamFn(sessionSettings, (model, context, options) =>
			streamSimple(model, context, {
				...options,
				fetch: (input, init) => {
					requests.push(model.id);
					return fetch(input, init, model.id);
				},
			}),
		);
		const methods: string[] = [];
		const errors: string[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_start") methods.push(event.action);
			else if (event.type === "auto_compaction_end" && event.errorMessage) errors.push(event.errorMessage);
		});

		if (earlierTurnTokens !== undefined) await timeOnFakeClock(() => session.prompt("start"), GIVE_UP);
		const requestsBefore = requests.length;
		const endedAfterMs = await timeOnFakeClock(() => session.prompt("go on"), GIVE_UP, atMinute);
		return {
			endedAfterMs: endedAfterMs ?? Number.POSITIVE_INFINITY,
			requests,
			requestsBefore,
			methods,
			errors,
			summary: sessionManager.getLatestCompaction()?.summary,
		};
	}

	it("ends the turn when each connection is refused, without repeating the provider's repeats", async () => {
		const { endedAfterMs, requests, errors, summary } = await endTurn(refused);
		expect(summary).toBeUndefined();
		expect(errors.at(-1)).toContain("connection refused");
		// One round of retries for the handoff and one for each half of the summary, where each used to hold a
		// second round for every retry.
		expect(requests.length).toBeLessThanOrEqual(3 * 11);
		expect(endedAfterMs).toBeLessThan(LIMIT);
	});

	it("ends the turn when no request gets an answer, and asks the silent model once", async () => {
		const { endedAfterMs, requests, errors, summary } = await endTurn(silent);
		expect(summary).toBeUndefined();
		expect(errors.at(-1)).toContain("timed out while waiting for the first event");
		expect(requests).toHaveLength(1);
		expect(endedAfterMs).toBeLessThanOrEqual(LIMIT);
	});

	it("ends the turn when one model after another keeps silent", async () => {
		const { endedAfterMs, errors, summary } = await endTurn(silent, {
			methodOrder: ["soft"],
			models: [sonnet(), haiku()],
		});
		expect(summary).toBeUndefined();
		expect(errors.at(-1)).toBe("Auto-compaction failed: No model provider answered for 6m");
		expect(endedAfterMs).toBeLessThanOrEqual(LIMIT + CLOCK_SLACK);
	});

	it("ends the turn when a provider sends headers and then nothing", async () => {
		const { endedAfterMs, summary } = await endTurn(headersOnly);
		expect(summary).toBeUndefined();
		expect(endedAfterMs).toBeLessThanOrEqual(LIMIT);
	});

	it("waits for a provider that answers slowly, however long its answer takes", async () => {
		const { endedAfterMs, errors, summary } = await endTurn(() => slowReply(4 * MINUTE, 2 * MINUTE, 10), {
			methodOrder: ["soft"],
		});
		expect(errors).toEqual([]);
		expect(summary).toContain("word9");
		expect(endedAfterMs).toBeGreaterThan(20 * MINUTE);
	});

	it("keeps the first-event timeout a user set for a slow model", async () => {
		const { errors, summary } = await endTurn(() => slowReply(20 * MINUTE, SECOND, 3), {
			methodOrder: ["soft"],
			settings: { "providers.streamFirstEventTimeoutSeconds": 1_800 },
		});
		expect(errors).toEqual([]);
		expect(summary).toContain("word2");
	});

	it("waits as often and as long as the provider asks", async () => {
		const busy = new Map<string, number>();
		const { endedAfterMs, errors, summary } = await endTurn(
			async (_input, init) => {
				const body = String(init?.body);
				const refusals = busy.get(body) ?? 0;
				busy.set(body, refusals + 1);
				if (refusals === 3) return slowReply(SECOND, SECOND, 1);
				return Response.json(
					{ type: "error", error: { type: "rate_limit_error", message: "busy" } },
					{ status: 429, headers: { "retry-after": "180" } },
				);
			},
			{ methodOrder: ["soft"] },
		);
		expect(errors).toEqual([]);
		expect(summary).toContain("word0");
		expect(endedAfterMs).toBeGreaterThan(9 * MINUTE);
	});

	it("gives the next model its turn after one that kept silent", async () => {
		const { errors, summary } = await endTurn(
			(input, init, model) => (model === haiku().id ? slowReply(30 * SECOND, SECOND, 2) : silent(input, init)),
			{ models: [sonnet(), haiku()] },
		);
		expect(errors.at(-1)).not.toContain("compaction failed");
		expect(summary).toContain("word1");
	});

	it("still runs a method that needs no provider, and no other, once the limit passed", async () => {
		const { endedAfterMs, methods } = await endTurn(silent, {
			methodOrder: ["soft", "shake", "handoff"],
			models: [sonnet(), haiku()],
		});
		expect(methods).toEqual(["context-full", "shake"]);
		expect(endedAfterMs).toBeLessThanOrEqual(LIMIT + CLOCK_SLACK);
	});

	it("does not count a process pause that holds back the provider's next attempt", async () => {
		let resumed = false;
		const { errors, summary } = await endTurn(
			(input, init) => (resumed ? slowReply(SECOND, SECOND, 2) : refused(input, init)),
			{
				methodOrder: ["handoff"],
				atMinute: {
					0.25: () => agentPauseGate.pause(),
					19: () => {
						resumed = true;
						agentPauseGate.resume();
					},
				},
			},
		);
		expect(errors).toEqual([]);
		expect(summary).toContain("word1");
	});

	it("goes on with the limit of the background run it waits for", async () => {
		const { endedAfterMs, requests, requestsBefore, methods, summary } = await endTurn(silent, {
			methodOrder: ["soft"],
			settings: { "compaction.asyncEnabled": true },
			earlierTurnTokens: 95_000,
		});
		expect(summary).toBeUndefined();
		expect(methods).toEqual(["context-full"]);
		// The background run asks for the two halves of the summary at once; the pass waits for them and asks no more.
		expect(requestsBefore).toBeGreaterThan(0);
		expect(requests).toHaveLength(2);
		expect(endedAfterMs).toBeLessThanOrEqual(LIMIT);
	});
});
