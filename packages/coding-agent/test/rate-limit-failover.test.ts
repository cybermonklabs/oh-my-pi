/**
 * Contract: a session that holds a fallback route for its model does not let
 * the provider resend a request that model's rate limit refused. The refusal
 * reaches turn recovery after one request, which walks the chain at once, so a
 * refusing primary costs one request each time the session chooses it, and a
 * return to it at a later prompt costs one request whether it is still refusing
 * or serving again. A session that cannot go elsewhere keeps the provider's
 * retries, so a short per-minute cap still clears inside the turn.
 *
 * The provider is the real Anthropic Messages provider behind the SDK's own
 * stream wrapper, talking HTTP to a local server; the provider's and turn
 * recovery's waits advance a fake clock instead of sleeping.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { invalidateCommandConfig } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";

const PROVIDER = "ratelimit-fixture";
const KEYLESS_PROVIDER = "ratelimit-keyless";
/** A keyed Anthropic Messages provider serving the same fallback models. */
const ANTHROPIC_PROVIDER = "ratelimit-anthropic";
/** An Anthropic Messages provider whose key comes from {@link FixtureOptions.keyCommand}. */
const KEY_COMMAND_PROVIDER = "ratelimit-key-command";
const A = "model-a";
const B = "model-b";
const C = "model-c";

/**
 * The least time the provider's own retries of one refused request can take:
 * ten resends of a `retry-after: 2` refusal, each wait the larger of the hint
 * and the 0.5 s·2ⁿ backoff (capped at 8 s) at its most jitter (75%):
 * 3 × 2 s + 3 s + 6 × 6 s.
 */
const ONE_BACKOFF_LADDER_MS = 45_000;

const RATE_LIMIT_BODY = JSON.stringify({
	type: "error",
	error: {
		type: "rate_limit_error",
		message:
			"This request would exceed your organization's rate limit of 10,000,000 input tokens per minute (org: fixture-org, model: model-a). Reduce the prompt length or the maximum tokens requested, or try again later.",
	},
});

function servedReply(model: string): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: `msg_${model}`,
				usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `served by ${model}` } },
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
		},
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream", "request-id": `req_${model}` },
	});
}

/**
 * The fallbacks B and C: `usable` serve; `small-window` cannot hold the
 * conversation; `keyless` resolve no key (their provider's key command fails).
 */
type Fallbacks = "usable" | "small-window" | "keyless";

interface FixtureOptions {
	settings: Record<string, unknown>;
	fallbacks?: Fallbacks;
	/** A refuses for this long after its first request, then serves; unset: A refuses until told. */
	refuseAForMs?: number;
	/** The API of the fixture's own provider (A, and B and C unless keyless). */
	primaryApi?: "anthropic-messages" | "openai-responses";
	/** Answers A's `n`th request instead of the refusal, when it returns a response. */
	replyToA?: (request: number) => Response | undefined;
	/** The `!command` key of {@link KEY_COMMAND_PROVIDER}; unset: that provider is not registered. */
	keyCommand?: string;
}

interface Fixture {
	session: AgentSession;
	/** HTTP requests the server received, per model id. */
	requests: Record<string, number>;
	/** Model ids the server answers with a 429; the rest serve. */
	refusing: Set<string>;
	/** Requests the session sent per model id (each one a choice of that model). */
	chosen: Record<string, number>;
	/** Fake-clock ms spent in requests to each model id, from send to settle. */
	spentMs: Record<string, number>;
	/** Replies served, per model id. */
	served: Record<string, number>;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	try {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	} finally {
		vi.restoreAllMocks();
	}
});

async function createFixture({
	settings,
	fallbacks = "usable",
	refuseAForMs,
	primaryApi = "anthropic-messages",
	replyToA,
	keyCommand,
}: FixtureOptions): Promise<Fixture> {
	const requests: Record<string, number> = {};
	const refusing = new Set([A, B]);
	let refuseAUntil: number | undefined;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as { model: string };
			requests[body.model] = (requests[body.model] ?? 0) + 1;
			if (body.model === A) {
				const reply = replyToA?.(requests[A]);
				if (reply) return reply;
			}
			if (body.model === A && refuseAForMs !== undefined) {
				refuseAUntil ??= Date.now() + refuseAForMs;
				if (Date.now() >= refuseAUntil) refusing.delete(A);
			}
			if (refusing.has(body.model)) {
				return new Response(RATE_LIMIT_BODY, {
					status: 429,
					headers: { "content-type": "application/json", "retry-after": "2" },
				});
			}
			return servedReply(body.model);
		},
	});
	cleanups.push(() => server.stop(true));

	const root = TempDir.createSync("@pi-rate-limit-failover-");
	cleanups.push(() => root.removeSync());
	const authStorage = createInMemoryAuthStorage();
	cleanups.push(() => authStorage.close());
	authStorage.keys.setRuntime(PROVIDER, "fixture-key");
	authStorage.keys.setRuntime(ANTHROPIC_PROVIDER, "fixture-key");
	const modelRegistry = new ModelRegistry(authStorage, root.join("models.yml"), {
		cacheDbPath: root.join("models.db"),
	});
	const modelSpec = (id: string, contextWindow = 200_000) => ({
		id,
		name: id,
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: Math.min(4_096, contextWindow),
	});
	const fallbackWindow = fallbacks === "small-window" ? 16 : 200_000;
	const fallbackModels = [modelSpec(B, fallbackWindow), modelSpec(C, fallbackWindow)];
	modelRegistry.registerProvider(PROVIDER, {
		api: primaryApi,
		apiKey: "fixture-key",
		baseUrl: server.url.origin,
		models: fallbacks === "keyless" ? [modelSpec(A)] : [modelSpec(A), ...fallbackModels],
	});
	modelRegistry.registerProvider(ANTHROPIC_PROVIDER, {
		api: "anthropic-messages",
		apiKey: "fixture-key",
		baseUrl: server.url.origin,
		models: fallbackModels,
	});
	if (fallbacks === "keyless") {
		// A configured key whose command fails: the provider has auth configured but no key to send.
		modelRegistry.registerProvider(KEYLESS_PROVIDER, {
			api: "anthropic-messages",
			apiKey: "!false",
			baseUrl: server.url.origin,
			models: fallbackModels,
		});
	}
	if (keyCommand) {
		modelRegistry.registerProvider(KEY_COMMAND_PROVIDER, {
			api: "anthropic-messages",
			apiKey: keyCommand,
			baseUrl: server.url.origin,
			models: fallbackModels,
		});
	}
	const primary = modelRegistry.find(PROVIDER, A) as Model | undefined;
	if (!primary) throw new Error("Expected the fixture's primary model");

	const { session } = await createAgentSession({
		cwd: root.path(),
		agentDir: root.path(),
		modelRegistry,
		model: primary,
		sessionManager: SessionManager.inMemory(root.path()),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"retry.maxRetries": 3,
			"retry.maxDelayMs": 310_000,
			...settings,
		}),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		toolNames: [],
		cacheWarming: false,
	});
	cleanups.push(() => session.dispose());

	const chosen: Record<string, number> = {};
	const spentMs: Record<string, number> = {};
	const served: Record<string, number> = {};
	// Observe each request the session sends through its own stream function.
	const send = session.agent.streamFn;
	session.agent.streamFn = (model, context, options) => {
		chosen[model.id] = (chosen[model.id] ?? 0) + 1;
		const startedAt = Date.now();
		const stream = send(model, context, options);
		void Promise.resolve(stream)
			.then(events => events.result())
			.then(
				message => {
					spentMs[model.id] = (spentMs[model.id] ?? 0) + (Date.now() - startedAt);
					if (message.stopReason !== "error") served[model.id] = (served[model.id] ?? 0) + 1;
				},
				() => {
					spentMs[model.id] = (spentMs[model.id] ?? 0) + (Date.now() - startedAt);
				},
			);
		return stream;
	};
	return { session, requests, refusing, chosen, spentMs, served };
}

/** One prompt, then 3 s of fake time: longer than the 2 s cooldown a refusal sets. */
async function promptThenIdle(session: AgentSession, text: string): Promise<void> {
	await session.prompt(text);
	await session.waitForIdle();
	await scheduler.wait(3_000);
}

function chainTo(provider: string): Record<string, string[]> {
	return { [`${PROVIDER}/${A}`]: [`${provider}/${B}`, `${provider}/${C}`] };
}

describe("a rate limit under a session that holds a fallback", () => {
	it("costs one request each time the session chooses a refusing model, and no backoff ladder", async () => {
		mockSchedulerWaitWithClock();
		const fixture = await createFixture({
			settings: { "retry.rateLimitWalksChain": true, "retry.fallbackChains": chainTo(PROVIDER) },
		});

		// Each prompt returns to A once its cooldown is over; A and B refuse, C serves.
		for (const text of ["first task", "second task", "third task"]) {
			await promptThenIdle(fixture.session, text);
		}

		const servedReplies = Object.values(fixture.served).reduce((sum, count) => sum + count, 0);
		expect(fixture.served[C]).toBe(3);
		expect(fixture.chosen[A]).toBe(3);
		expect(fixture.chosen[B]).toBe(3);
		expect(fixture.requests[A]).toBe(fixture.chosen[A]);
		expect(fixture.requests[B]).toBe(fixture.chosen[B]);
		const refusedMs = (fixture.spentMs[A] ?? 0) + (fixture.spentMs[B] ?? 0);
		expect(refusedMs / servedReplies).toBeLessThan(ONE_BACKOFF_LADDER_MS);

		// Control: once A serves again, the next prompt's return to it is one request.
		fixture.refusing.delete(A);
		const before = fixture.requests[A] ?? 0;
		await promptThenIdle(fixture.session, "fourth task");
		expect((fixture.requests[A] ?? 0) - before).toBe(1);
		expect(fixture.served[A]).toBe(1);
	});

	// One chain candidate has no key and the other is cooling while A's request is
	// in flight: by A's next request the cooled one serves, and the keyless one must
	// not keep the provider's retries on for it.
	it("checks a cooled candidate again when another resolved no key", async () => {
		mockSchedulerWaitWithClock();
		const cooled = `${ANTHROPIC_PROVIDER}/${C}`;
		const fixture: Fixture = await createFixture({
			settings: {
				"retry.rateLimitWalksChain": true,
				"retry.fallbackChains": { [`${PROVIDER}/${A}`]: [`${KEYLESS_PROVIDER}/${B}`, cooled] },
			},
			fallbacks: "keyless",
			replyToA: request => {
				if (request === 1) fixture.session.modelRegistry.suppressSelector(cooled, Date.now() + 1_500);
				return undefined;
			},
		});

		await promptThenIdle(fixture.session, "only task");

		// The release's router waits for the cooling C rather than resending A.
		expect(fixture.requests[A]).toBe(1);
		expect(fixture.served[C]).toBe(1);
	});

	// A saga's walk finds that C's key resolves to nothing, so C keeps the provider's
	// retries on for that saga. Once C has a key, a later saga must try it, whether
	// its first failure is the rate limit itself or a stale Responses replay that
	// never reaches the walk.
	it.each([
		{ name: "a rate limit", staleFirst: false, laterRequestsToA: 1 },
		{ name: "a stale replay", staleFirst: true, laterRequestsToA: 2 },
	])(
		"checks a candidate's key again in a later saga that starts with $name",
		async ({ staleFirst, laterRequestsToA }) => {
			mockSchedulerWaitWithClock();
			const keyDir = TempDir.createSync("@pi-rate-limit-key-");
			cleanups.push(() => keyDir.removeSync());
			const keyFile = keyDir.join("key");
			const keyCommand = `!cat ${keyFile}`;
			let laterSaga = false;
			let laterRequests = 0;
			const fixture = await createFixture({
				settings: {
					"retry.rateLimitWalksChain": true,
					"retry.fallbackChains": { [`${PROVIDER}/${A}`]: [`${KEY_COMMAND_PROVIDER}/${C}`] },
				},
				fallbacks: "keyless",
				primaryApi: "openai-responses",
				keyCommand,
				replyToA: () => {
					if (!laterSaga) return undefined;
					laterRequests += 1;
					return staleFirst && laterRequests === 1
						? Response.json(
								{ error: { code: "previous_response_not_found", message: "Previous response not found" } },
								{ status: 400 },
							)
						: undefined;
				},
			});
			await promptThenIdle(fixture.session, "first saga, C has no key");
			expect(fixture.session.retryAttempt).toBe(0);
			expect(fixture.requests[C] ?? 0).toBe(0);

			await Bun.write(keyFile, "fixture-key");
			invalidateCommandConfig(keyCommand);
			laterSaga = true;
			await promptThenIdle(fixture.session, "later saga");

			// One refused request (after the stale 400, when there is one), then C.
			expect(laterRequests).toBe(laterRequestsToA);
			expect(fixture.served[C]).toBe(1);
		},
	);
});

describe("a rate limit under a session that cannot go elsewhere", () => {
	// A refuses for 20 s of fake time, a per-minute cap that clears: the provider's
	// retries outlast it, and three single-request retries of turn recovery would not.
	it.each<{ name: string; settings: Record<string, unknown>; fallbacks?: Fallbacks }>([
		{ name: "no fallback chain", settings: {} },
		{
			name: "a chain whose models cannot hold the conversation",
			settings: { "retry.rateLimitWalksChain": true, "retry.fallbackChains": chainTo(PROVIDER) },
			fallbacks: "small-window",
		},
		{
			name: "a chain whose models resolve no key",
			settings: { "retry.rateLimitWalksChain": true, "retry.fallbackChains": chainTo(KEYLESS_PROVIDER) },
			fallbacks: "keyless",
		},
		{
			name: "a chain whose models resolve no key, walked without retry.rateLimitWalksChain",
			settings: { "retry.fallbackChains": chainTo(KEYLESS_PROVIDER) },
			fallbacks: "keyless",
		},
	])("keeps the provider's retries with $name", async ({ settings, fallbacks }) => {
		mockSchedulerWaitWithClock();
		const fixture = await createFixture({ settings, fallbacks, refuseAForMs: 20_000 });

		await promptThenIdle(fixture.session, "only task");

		const last = fixture.session.agent.state.messages.findLast(
			(message): message is AssistantMessage => message.role === "assistant",
		);
		expect(last?.stopReason).toBe("stop");
		expect(last?.model).toBe(A);
		expect(fixture.served[A]).toBe(1);
		expect(fixture.requests[B] ?? 0).toBe(0);
		expect(fixture.requests[C] ?? 0).toBe(0);
	});
});

// The session's stream gives the provider a check, not an answer: the provider runs it when a 429 arrives, so a
// request that gets none makes no route walk (`AgentSession.hasRateLimitFallback`).
describe("the session's route check for a rate limit", () => {
	/** Counts the session's route checks: each entry is the requests A had received when one ran. */
	function recordRouteChecks(fixture: Fixture): number[] {
		const at: number[] = [];
		const check = fixture.session.hasRateLimitFallback.bind(fixture.session);
		vi.spyOn(fixture.session, "hasRateLimitFallback").mockImplementation(model => {
			at.push(fixture.requests[A] ?? 0);
			return check(model);
		});
		return at;
	}

	it("makes no check for a request that gets no 429", async () => {
		mockSchedulerWaitWithClock();
		const fixture = await createFixture({
			settings: { "retry.rateLimitWalksChain": true, "retry.fallbackChains": chainTo(PROVIDER) },
		});
		fixture.refusing.delete(A);
		const at = recordRouteChecks(fixture);

		await promptThenIdle(fixture.session, "only task");

		expect(fixture.served[A]).toBe(1);
		expect(at).toEqual([]);
	});

	it("checks at the 429, which returns after one request when another route serves", async () => {
		mockSchedulerWaitWithClock();
		const fixture = await createFixture({
			settings: { "retry.rateLimitWalksChain": true, "retry.fallbackChains": chainTo(PROVIDER) },
		});
		fixture.refusing.delete(B);
		const at = recordRouteChecks(fixture);

		await promptThenIdle(fixture.session, "only task");

		expect(fixture.requests[A]).toBe(1);
		expect(fixture.served[B]).toBe(1);
		// One check, after A's refusal arrived; B's served request made none.
		expect(at).toEqual([1]);
	});

	it("checks at each 429 and leaves the resends to the provider when no other route serves", async () => {
		mockSchedulerWaitWithClock();
		const fixture = await createFixture({ settings: {}, refuseAForMs: 20_000 });
		const at = recordRouteChecks(fixture);

		await promptThenIdle(fixture.session, "only task");

		const requests = fixture.requests[A] ?? 0;
		expect(fixture.served[A]).toBe(1);
		expect(requests).toBeGreaterThan(1);
		// One check after each refused request; the served one made none.
		expect(at).toEqual(Array.from({ length: requests - 1 }, (_, index) => index + 1));
	});

	it("keeps a caller's explicit false, with no check", async () => {
		mockSchedulerWaitWithClock();
		// No other route: a check would answer "resend", so a single request shows the false was kept.
		const fixture = await createFixture({ settings: {} });
		const at = recordRouteChecks(fixture);
		const model = fixture.session.modelRegistry.find(PROVIDER, A) as Model;

		const stream = await fixture.session.agent.streamFn(
			model,
			{ messages: [{ role: "user", content: "only task", timestamp: Date.now() }] },
			{ apiKey: "fixture-key", retryRateLimits: false },
		);
		const result = await stream.result();

		expect(result.errorStatus).toBe(429);
		expect(fixture.requests[A]).toBe(1);
		expect(at).toEqual([]);
	});
});
