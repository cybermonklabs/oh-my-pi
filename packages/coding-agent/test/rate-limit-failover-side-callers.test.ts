/**
 * Contract: a caller that walks its own model list on failure does not let the
 * provider resend a request a rate limit refused while the next model in that
 * list is usable now. The refusal reaches the caller after one request and the
 * caller moves on, so a refusing model costs one request instead of the
 * provider's backoff ladder (up to 11 requests on Anthropic Messages). With no
 * usable next model the provider keeps its retries, so a short per-minute cap
 * still clears inside the call.
 *
 * Callers: auto-compaction's candidate walk, the advisor's fallback chain, the
 * title generator's model list and `omp auth-gateway stdio`'s selector
 * candidates. Each talks HTTP to a local server through the real Anthropic
 * Messages provider; the provider's and the callers' waits advance a fake clock
 * instead of sleeping.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import type { Model } from "@oh-my-pi/pi-ai";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { createSelectorRouter } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-stdio";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { generateSessionTitle } from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const PROVIDER = "ratelimit-fixture";
/** An Anthropic Messages provider whose key command fails: auth configured, no key to send. */
const KEYLESS_PROVIDER = "ratelimit-keyless";
const MAIN = "model-main";
const A = "model-a";
const B = "model-b";
const C = "model-c";

/** The key the fixture providers are configured with: a stand-in for a real one, which the upstream never reads. */
const FIXTURE_PLACEHOLDER = "fixture-key";

/** A refuses this long after its first request, then serves: inside one provider backoff ladder (~45 s). */
const SHORT_CAP_MS = 20_000;

const RATE_LIMIT_BODY = JSON.stringify({
	type: "error",
	error: {
		type: "rate_limit_error",
		message:
			"This request would exceed your organization's rate limit of 10,000,000 input tokens per minute (org: fixture-org, model: model-a). Reduce the prompt length or the maximum tokens requested, or try again later.",
	},
});

/**
 * `words` distinct words. The session's loop guard stops a reply that repeats
 * itself, so filler cannot be one word over and over.
 */
function filler(request: number, words: number): string {
	let text = "";
	for (let index = 0; index < words; index++) text += ` w${request}x${index}`;
	return text;
}

/**
 * A served reply: the model's name in a `<title>` marker (what the title
 * generator reads), the request's own number (so no two replies are alike),
 * then `padWords` filler words.
 */
function servedReply(model: string, request: number, padWords: number): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: `msg_${model}_${request}`,
				usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{
			type: "content_block_delta",
			index: 0,
			delta: {
				type: "text_delta",
				text: `<title>served by ${model}</title> request ${request}.${filler(request, padWords)}`,
			},
		},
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
		headers: { "content-type": "text/event-stream", "request-id": `req_${model}_${request}` },
	});
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	try {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	} finally {
		vi.restoreAllMocks();
	}
});

interface Upstream {
	origin: string;
	/** HTTP requests received, per model id. */
	requests: Record<string, number>;
	/** Replies served, per model id. */
	servedReplies: Record<string, number>;
	/** Refuse `model` with a 429; optionally limit its duration and change the retry hint. */
	refuse(model: string, forMs?: number, retryAfterSeconds?: number): void;
	/** Answer `model` with the given HTTP error; optionally only for `forMs` after its first denied request. */
	deny(model: string, status?: number, message?: string, retryAfterSeconds?: number, forMs?: number): void;
	/** Settles once `model` has served a reply. */
	servedBy(model: string): Promise<void>;
	/** Filler words after each later served reply's title marker. */
	pad(words: number): void;
}

function startUpstream(): Upstream {
	let padWords = 0;
	const requests: Record<string, number> = {};
	const servedReplies: Record<string, number> = {};
	const refusals = new Map<string, { forMs?: number; until?: number; retryAfterSeconds?: number }>();
	const denied = new Map<
		string,
		{ status: number; message?: string; retryAfterSeconds?: number; forMs?: number; until?: number }
	>();
	const served = new Map<string, PromiseWithResolvers<void>>();
	const servedSignal = (model: string) => {
		let signal = served.get(model);
		if (!signal) {
			signal = Promise.withResolvers<void>();
			served.set(model, signal);
		}
		return signal;
	};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as { model: string };
			requests[body.model] = (requests[body.model] ?? 0) + 1;
			const refusal = refusals.get(body.model);
			if (refusal?.forMs !== undefined) {
				refusal.until ??= Date.now() + refusal.forMs;
				if (Date.now() >= refusal.until) refusals.delete(body.model);
			}
			const denial = denied.get(body.model);
			if (denial?.forMs !== undefined) {
				denial.until ??= Date.now() + denial.forMs;
				if (Date.now() >= denial.until) denied.delete(body.model);
			}
			if (denial !== undefined && denied.has(body.model)) {
				return Response.json(
					{
						type: "error",
						error: {
							type: denial.status === 403 ? "permission_error" : "invalid_request_error",
							message: denial.message ?? `No access to ${body.model}`,
						},
					},
					{
						status: denial.status,
						headers:
							denial.retryAfterSeconds === undefined
								? undefined
								: { "retry-after": String(denial.retryAfterSeconds) },
					},
				);
			}
			if (refusals.has(body.model)) {
				return new Response(RATE_LIMIT_BODY, {
					status: 429,
					headers: { "content-type": "application/json", "retry-after": String(refusal?.retryAfterSeconds ?? 2) },
				});
			}
			servedReplies[body.model] = (servedReplies[body.model] ?? 0) + 1;
			servedSignal(body.model).resolve();
			return servedReply(body.model, requests[body.model], padWords);
		},
	});
	cleanups.push(() => server.stop(true));
	return {
		origin: server.url.origin,
		requests,
		servedReplies,
		refuse: (model, forMs, retryAfterSeconds) => refusals.set(model, { forMs, retryAfterSeconds }),
		deny: (model, status = 403, message, retryAfterSeconds, forMs) =>
			denied.set(model, { status, message, retryAfterSeconds, forMs }),
		servedBy: model => servedSignal(model).promise,
		pad: words => {
			padWords = words;
		},
	};
}

interface Registry {
	modelRegistry: ModelRegistry;
	authStorage: AuthStorage;
	root: TempDir;
}

/**
 * `keyed` models serve under {@link PROVIDER}; `keyless` ones exist under
 * {@link KEYLESS_PROVIDER}, whose key is `keylessKey` (a command printing
 * nothing by default).
 */
function createRegistry(upstream: Upstream, keyed: string[], keyless: string[] = [], keylessKey = "!false"): Registry {
	const root = TempDir.createSync("@pi-rate-limit-side-");
	cleanups.push(() => root.removeSync());
	const authStorage = createInMemoryAuthStorage();
	cleanups.push(() => authStorage.close());
	authStorage.keys.setRuntime(PROVIDER, "fixture-key");
	const modelRegistry = new ModelRegistry(authStorage, root.join("models.yml"), {
		cacheDbPath: root.join("models.db"),
	});
	const modelSpec = (id: string) => ({
		id,
		name: id,
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 4_096,
	});
	modelRegistry.registerProvider(PROVIDER, {
		api: "anthropic-messages",
		apiKey: FIXTURE_PLACEHOLDER,
		baseUrl: upstream.origin,
		models: keyed.map(modelSpec),
	});
	if (keyless.length > 0) {
		modelRegistry.registerProvider(KEYLESS_PROVIDER, {
			api: "anthropic-messages",
			apiKey: keylessKey,
			baseUrl: upstream.origin,
			models: keyless.map(modelSpec),
		});
	}
	return { modelRegistry, authStorage, root };
}

async function createSession(registry: Registry, modelId: string, settings: Settings): Promise<AgentSession> {
	const model = registry.modelRegistry.find(PROVIDER, modelId) as Model | undefined;
	if (!model) throw new Error(`Expected the fixture model ${modelId}`);
	const { session } = await createAgentSession({
		cwd: registry.root.path(),
		agentDir: registry.root.path(),
		modelRegistry: registry.modelRegistry,
		model,
		sessionManager: SessionManager.inMemory(registry.root.path()),
		settings,
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		toolNames: [],
		cacheWarming: "off",
	});
	cleanups.push(() => session.dispose());
	return session;
}

/** Three retries and a provider-wait cap past five minutes. */
const RETRY_SETTINGS = { "retry.maxRetries": 3, "retry.maxDelayMs": 310_000 } as const;

function selector(provider: string, id: string): string {
	return `${provider}/${id}`;
}

describe("auto-compaction's candidate walk", () => {
	async function compactAfterTwoTurns(
		keyed: string[],
		keyless: string[],
		roles: Record<string, string>,
		refuseAForMs?: number,
		options: {
			keylessKey?: string;
			healthyA?: boolean;
			beforeCompaction?: () => Promise<void>;
			setup?: (upstream: Upstream) => void;
			retryAfterSeconds?: number;
		} = {},
	): Promise<{ upstream: Upstream; summary: string | undefined; refusedRequests: number; elapsedMs: number }> {
		mockSchedulerWaitWithClock();
		const upstream = startUpstream();
		const registry = createRegistry(upstream, keyed, keyless, options.keylessKey);
		const session = await createSession(
			registry,
			A,
			Settings.isolated({
				"compaction.enabled": false,
				"compaction.methodOrder": ["soft"],
				"compaction.keepRecentTokens": 1_000,
				"todo.enabled": false,
				"todo.reminders": false,
				...RETRY_SETTINGS,
				modelRoles: roles,
			}),
		);
		// A long first reply and a short second one: the 1,000-token budget keeps
		// the second turn whole, so the cut lands on its prompt and one compaction
		// attempt sends one summary request, not a split turn's two.
		upstream.pad(1_000);
		await session.prompt("first task");
		await session.waitForIdle();
		upstream.pad(0);
		await session.prompt("second task");
		await session.waitForIdle();
		if (!options.healthyA) upstream.refuse(A, refuseAForMs, options.retryAfterSeconds);
		options.setup?.(upstream);
		await options.beforeCompaction?.();
		const before = upstream.requests[A] ?? 0;
		const started = Date.now();
		await session.runIdleCompaction();
		const elapsedMs = Date.now() - started;
		const entry = session.sessionManager.getEntries().findLast(item => item.type === "compaction");
		return {
			upstream,
			summary: entry?.type === "compaction" ? entry.summary : undefined,
			refusedRequests: (upstream.requests[A] ?? 0) - before,
			elapsedMs,
		};
	}

	it("does not spend the primary's retry delay when fast-failing to a denied fallback", async () => {
		const { summary, refusedRequests, elapsedMs } = await compactAfterTwoTurns(
			[A, B],
			[],
			{ smol: selector(PROVIDER, B) },
			undefined,
			{ retryAfterSeconds: 70, setup: upstream => upstream.deny(B) },
		);
		expect(summary).toBeUndefined();
		expect(refusedRequests).toBe(1);
		expect(elapsedMs).toBeLessThan(30_000);
	});

	/**
	 * The last candidate's summary request retries itself (`retryTransientCompletion`), and its backoff is a plain
	 * timer that the scheduler mock does not drive. A timer of exactly `delayMs`, the reset the candidate's 429 names,
	 * moves the test clock by its length (the mocked `scheduler.wait` adds its delay before it returns) and fires at
	 * once; every other timer stays real. Counts those waits.
	 */
	function resetWaitsOnTestClock(delayMs: number): { count: number } {
		const waits = { count: 0 };
		const schedule = globalThis.setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			callback: (...args: unknown[]) => void,
			delay?: number,
			...args: unknown[]
		) => {
			if (delay !== delayMs) return schedule(callback, delay, ...args);
			waits.count++;
			void scheduler.wait(delayMs);
			return schedule(callback, 0, ...args);
		}) as typeof globalThis.setTimeout);
		return waits;
	}

	// B's 240 s reset lies within `retry.maxDelayMs` (310 s), so B, the last candidate, waits it out inside its own
	// summary request, once per resend (`retry.maxRetries`: 3). A's 20 s cap clears during the first wait, but A
	// fast-failed: the walk never goes back to it.
	it("does not retry a fast-failed model after the later candidate hits a long usage reset", async () => {
		let resetWaits = { count: 0 };
		const { summary, refusedRequests } = await compactAfterTwoTurns(
			[A, B],
			[],
			{ smol: selector(PROVIDER, B) },
			SHORT_CAP_MS,
			{
				setup: upstream => upstream.deny(B, 429, "usage limit reached; quota exceeded", 240),
				beforeCompaction: async () => {
					resetWaits = resetWaitsOnTestClock(240_000);
				},
			},
		);
		expect(summary).toBeUndefined();
		expect(refusedRequests).toBe(1);
		expect(resetWaits.count).toBe(3);
	});

	// B's reset clears after one wait and B serves; A, whose cap cleared during that wait, is still not asked again.
	it("serves on the later candidate once its reset clears, without going back to the fast-failed model", async () => {
		let resetWaits = { count: 0 };
		const { summary, refusedRequests } = await compactAfterTwoTurns(
			[A, B],
			[],
			{ smol: selector(PROVIDER, B) },
			SHORT_CAP_MS,
			{
				setup: upstream => upstream.deny(B, 429, "usage limit reached; quota exceeded", 240, 240_000),
				beforeCompaction: async () => {
					resetWaits = resetWaitsOnTestClock(240_000);
				},
			},
		);
		expect(resetWaits.count).toBe(1);
		expect(summary).toContain(`served by ${B}`);
		expect(refusedRequests).toBe(1);
	});

	// Past `retry.maxDelayMs` (310 s) neither B's own summary request nor the walk waits for B's reset, and the walk
	// ends at B without going back to A.
	it("does not retry a fast-failed model after the later candidate's usage reset passes the wait cap", async () => {
		const { summary, refusedRequests } = await compactAfterTwoTurns(
			[A, B],
			[],
			{ smol: selector(PROVIDER, B) },
			SHORT_CAP_MS,
			{ setup: upstream => upstream.deny(B, 429, "usage limit reached; quota exceeded", 600) },
		);
		expect(summary).toBeUndefined();
		expect(refusedRequests).toBe(1);
	});

	it("costs the refusing candidate one request when the next candidate is usable", async () => {
		const { summary, refusedRequests } = await compactAfterTwoTurns([A, B], [], { smol: selector(PROVIDER, B) });

		expect(summary).toContain(`served by ${B}`);
		expect(summary).not.toContain("split turn");
		expect(refusedRequests).toBe(1);
	});

	// A refuses for 20 s of fake time: the provider's retries outlast it, and the
	// walk's own single-request retries of one candidate (2 s apart) would not.
	it.each<{ name: string; keyless: string[]; roles: Record<string, string> }>([
		{ name: "no other candidate", keyless: [], roles: {} },
		{ name: "a next candidate with no key", keyless: [B], roles: { smol: selector(KEYLESS_PROVIDER, B) } },
	])("keeps the provider's retries with $name", async ({ keyless, roles }) => {
		const { upstream, summary, refusedRequests } = await compactAfterTwoTurns([A], keyless, roles, SHORT_CAP_MS);

		expect(summary).toContain(`served by ${A}`);
		expect(refusedRequests).toBeGreaterThan(1);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	// The no-usable-next guarantee resolves a later candidate's real key before
	// the summary request, so a failing key command runs even on a healthy model;
	// the summarizer still serves and never sends to the keyless fallback.
	it("resolves a fallback's key before a healthy summary request", async () => {
		const keyDir = TempDir.createSync("@pi-rate-limit-side-key-");
		cleanups.push(() => keyDir.removeSync());
		const ran = keyDir.join("ran");
		const { upstream, summary } = await compactAfterTwoTurns(
			[A],
			[B],
			{ smol: selector(KEYLESS_PROVIDER, B) },
			undefined,
			{
				keylessKey: `!touch ${ran}`,
				healthyA: true,
				// Only the compaction is under test: anything earlier that ran the command is forgotten.
				beforeCompaction: async () => {
					await Bun.file(ran)
						.delete()
						.catch(() => {});
				},
			},
		);

		expect(summary).toContain(`served by ${A}`);
		expect(upstream.requests[B] ?? 0).toBe(0);
		expect(await Bun.file(ran).exists()).toBe(true);
	});
});

describe("the advisor's fallback chain", () => {
	async function reviewOneTurn(
		keyed: string[],
		keyless: string[],
		chain: string[],
		/** The model whose reply ends the review; undefined waits for the advisor to settle instead (nothing serves). */
		servingModel: string | undefined,
		refuseAForMs?: number,
		/** A chain model whose credential lookup throws (an unreachable credential store). */
		throwingKeyFor?: string,
		setup?: (upstream: Upstream) => void,
		/** `retry.fallbackOn`: which class of failure recovery walks the chain for. */
		fallbackOn?: "any" | "usage-limit" | "except-usage-limit",
	): Promise<Upstream> {
		mockSchedulerWaitWithClock();
		const upstream = startUpstream();
		upstream.refuse(A, refuseAForMs);
		setup?.(upstream);
		const registry = createRegistry(upstream, keyed, keyless);
		if (throwingKeyFor) {
			const getApiKey = registry.modelRegistry.getApiKey.bind(registry.modelRegistry);
			vi.spyOn(registry.modelRegistry, "getApiKey").mockImplementation(async (model, ...rest) => {
				if (model.id === throwingKeyFor) throw new Error("credential store unreachable");
				return getApiKey(model, ...rest);
			});
		}
		const settings = Settings.isolated({
			"advisor.syncBacklog": "1",
			"compaction.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			...RETRY_SETTINGS,
			"retry.fallbackChains": chain.length > 0 ? { [selector(PROVIDER, A)]: chain } : {},
			...(fallbackOn ? { "retry.fallbackOn": fallbackOn } : {}),
		});
		settings.setModelRole("advisor", selector(PROVIDER, A));
		const session = await createSession(registry, MAIN, settings);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		await session.prompt("only task");
		await session.waitForIdle();
		// The advisor reviews after the turn, off the prompt's path: its reply is
		// the signal. A review that is dropped instead ends the catchup wait at its
		// deadline, and this assertion reports that rather than the test timing out.
		const settled = session.waitForAdvisorCatchup(15_000, { waitThroughRecovery: true });
		if (servingModel) {
			await Promise.race([upstream.servedBy(servingModel), settled]);
			expect(upstream.servedReplies[servingModel] ?? 0).toBeGreaterThan(0);
		} else {
			await settled;
		}
		return upstream;
	}

	it("costs the refusing advisor model one request when its chain's next model is usable", async () => {
		const upstream = await reviewOneTurn([MAIN, A, B], [], [selector(PROVIDER, B)], B);

		expect(upstream.requests[A]).toBe(1);
	});

	// The walk meets B first, and B's lookup throws: it must still reach C, the
	// entry the request gate counted when it took A's rate limit after one request.
	it("reaches a later model when an earlier fallback's credential lookup throws", async () => {
		const upstream = await reviewOneTurn(
			[MAIN, A, B, C],
			[],
			[selector(PROVIDER, B), selector(PROVIDER, C)],
			C,
			undefined,
			B,
		);

		expect(upstream.requests[A]).toBe(1);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	it("fast-fails each advisor model while a later usable candidate exists", async () => {
		const upstream = await reviewOneTurn(
			[MAIN, A, B, C],
			[],
			[selector(PROVIDER, B), selector(PROVIDER, C)],
			C,
			undefined,
			undefined,
			upstream => upstream.refuse(B),
		);
		expect(upstream.requests[A]).toBe(1);
		expect(upstream.requests[B]).toBe(1);
		expect(upstream.requests[C]).toBe(1);
	});

	// The last chain entry keeps its own provider retries: the primary fast-fails
	// (see the one-request test above) and recovery switches to B, which has no
	// usable successor, so its request keeps retryRateLimits on and the provider
	// resends the 429 (anthropic Messages retries an HTTP 429, ~11 times). B is
	// refused for the controls' window below so those provider retries outlast the
	// cap and B serves; a 60 s window would just exceed the ~11-retry budget, so
	// B would never serve and recovery would hold it. requests[B] > 1 proves B
	// kept its retries rather than fast-failing after one request.
	it("lets the advisor's last chain model keep its retries until it serves", async () => {
		const upstream = await reviewOneTurn(
			[MAIN, A, B],
			[],
			[selector(PROVIDER, B)],
			B,
			undefined,
			undefined,
			upstream => upstream.refuse(B, SHORT_CAP_MS),
		);
		expect(upstream.requests[B]).toBeGreaterThan(1);
	});

	it.each<{ name: string; keyless: string[]; chain: string[] }>([
		{ name: "no chain", keyless: [], chain: [] },
		{ name: "a chain whose model has no key", keyless: [B], chain: [selector(KEYLESS_PROVIDER, B)] },
	])("keeps the provider's retries with $name", async ({ keyless, chain }) => {
		const upstream = await reviewOneTurn([MAIN, A], keyless, chain, A, SHORT_CAP_MS);

		expect(upstream.requests[A]).toBeGreaterThan(1);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	// The fixture's 429 reads as a usage limit once it arrives. Recovery walks it
	// under `retry.fallbackOn: "usage-limit"`, so it reaches B after one request.
	it("hands a 429 recovery admits to the next advisor model after one request", async () => {
		const upstream = await reviewOneTurn(
			[MAIN, A, B],
			[],
			[selector(PROVIDER, B)],
			B,
			undefined,
			undefined,
			undefined,
			"usage-limit",
		);
		expect(upstream.requests[A]).toBe(1);
	});

	// Under `except-usage-limit` recovery does not walk this 429, so the model
	// keeps its provider retries and serves once its short cap clears.
	it("keeps the provider's retries for a 429 recovery does not admit", async () => {
		const upstream = await reviewOneTurn(
			[MAIN, A, B],
			[],
			[selector(PROVIDER, B)],
			A,
			SHORT_CAP_MS,
			undefined,
			undefined,
			"except-usage-limit",
		);
		expect(upstream.requests[A]).toBeGreaterThan(1);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	// A 429 recovery does not walk, refused for good: the route goes back to its
	// provider's retries once and keeps them for the batch, and the batch ends on
	// the budget it had without the fast-fail (3 failed batches × 11 requests),
	// plus the one request that fast-failed.
	it("keeps a persistent 429 recovery does not admit within the batch's failure budget", async () => {
		const upstream = await reviewOneTurn(
			[MAIN, A, B],
			[],
			[selector(PROVIDER, B)],
			undefined,
			undefined,
			undefined,
			upstream => upstream.deny(A, 429, "Too many requests"),
			"usage-limit",
		);
		expect(upstream.requests[B] ?? 0).toBe(0);
		expect(upstream.requests[A]).toBe(34);
	});

	// One walked route has already failed when the second returns a 429 that
	// recovery does not walk: it was fast-failed (the batch could still move),
	// so its replay with the provider's own retries runs, and the replay leaves
	// the batch's failure count as it was. B therefore gets its one fast-failed
	// request and the batch's two remaining attempts, each a full provider
	// ladder of 11 sends: 23. A reset count would give it a third, 34. The last
	// chain route is never sent.
	it("runs the provider's retries on a later route whose 429 recovery does not admit", async () => {
		const upstream = await reviewOneTurn(
			[MAIN, A, B, C],
			[],
			[B, C].map(model => selector(PROVIDER, model)),
			undefined,
			undefined,
			undefined,
			upstream => upstream.deny(B, 429, "Too many requests"),
			"usage-limit",
		);
		expect(upstream.requests[A]).toBe(1);
		expect(upstream.requests[B]).toBe(23);
		expect(upstream.requests[C] ?? 0).toBe(0);
	}, 30_000);

	// A and B each move the batch on after one request, which spends two of its
	// three failed requests. A move from C would end the batch before D is sent,
	// so C keeps the provider's retries: they outlast its short cap and C serves
	// the review. Without that rule C fast-fails once and the review is dropped.
	it("keeps the provider's retries when moving on would end the batch", async () => {
		const D = "model-d";
		const upstream = await reviewOneTurn(
			[MAIN, A, B, C, D],
			[],
			[B, C, D].map(model => selector(PROVIDER, model)),
			C,
			undefined,
			undefined,
			upstream => {
				upstream.refuse(B);
				upstream.refuse(C, SHORT_CAP_MS);
			},
		);
		expect(upstream.requests[A]).toBe(1);
		expect(upstream.requests[B]).toBe(1);
		expect(upstream.requests[C] ?? 0).toBeGreaterThan(1);
		expect(upstream.requests[D] ?? 0).toBe(0);
	}, 30_000);
});

describe("the title generator's model list", () => {
	async function titleWith(
		keyed: string[],
		keyless: string[],
		roles: Record<string, string>,
		refuseAForMs?: number,
		options: { keylessKey?: string; healthyA?: boolean; setup?: (upstream: Upstream) => void } = {},
	): Promise<{ upstream: Upstream; title: string | null; elapsedMs: number }> {
		mockSchedulerWaitWithClock();
		const upstream = startUpstream();
		if (!options.healthyA) upstream.refuse(A, refuseAForMs);
		options.setup?.(upstream);
		const registry = createRegistry(upstream, keyed, keyless, options.keylessKey);
		const settings = Settings.isolated({ ...RETRY_SETTINGS, modelRoles: roles });
		const started = Date.now();
		const title = await generateSessionTitle(
			"Investigate the resolver",
			registry.modelRegistry,
			settings,
			"title-session",
		);
		return { upstream, title, elapsedMs: Date.now() - started };
	}

	it("does not replay a fast-failed title model when the fallback is capped", async () => {
		const { upstream, title } = await titleWith(
			[A, B],
			[],
			{ tiny: selector(PROVIDER, A), commit: selector(PROVIDER, B) },
			SHORT_CAP_MS,
			{ setup: upstream => upstream.refuse(B) },
		);
		expect(title).toBeNull();
		expect(upstream.requests[A]).toBe(1);
	});

	it("costs the refusing title model one request when the next title model is usable", async () => {
		const { upstream, title } = await titleWith([A, B], [], {
			tiny: selector(PROVIDER, A),
			commit: selector(PROVIDER, B),
		});

		expect(title?.toLowerCase()).toContain(B);
		expect(upstream.requests[A]).toBe(1);
	});

	// The title generator's own transient retry spaces its three attempts a few
	// seconds apart: with single requests it would give up inside the 20 s cap.
	it.each<{ name: string; keyless: string[]; roles: Record<string, string> }>([
		{ name: "no other title model", keyless: [], roles: { tiny: selector(PROVIDER, A) } },
		{
			name: "a next title model with no key",
			keyless: [B],
			roles: { tiny: selector(PROVIDER, A), commit: selector(KEYLESS_PROVIDER, B) },
		},
	])("keeps the provider's retries with $name", async ({ keyless, roles }) => {
		const { upstream, title } = await titleWith([A], keyless, roles, SHORT_CAP_MS);

		expect(title?.toLowerCase()).toContain(A);
		expect(upstream.requests[A]).toBeGreaterThan(1);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	// The no-usable-next guarantee resolves a later title model's real key before
	// the request, so a failing key command runs even on a healthy title model;
	// titling still serves and never sends to the keyless fallback.
	it("resolves a fallback's key before a healthy title request", async () => {
		const keyDir = TempDir.createSync("@pi-rate-limit-side-key-");
		cleanups.push(() => keyDir.removeSync());
		const ran = keyDir.join("ran");
		const { upstream, title } = await titleWith(
			[A],
			[B],
			{ tiny: selector(PROVIDER, A), commit: selector(KEYLESS_PROVIDER, B) },
			undefined,
			{ keylessKey: `!touch ${ran}`, healthyA: true },
		);

		expect(title?.toLowerCase()).toContain(A);
		expect(upstream.requests[A]).toBe(1);
		expect(await Bun.file(ran).exists()).toBe(true);
	});

	// The look-ahead only decides whether A may fast-fail. B's own attempt reads
	// its key again, so a key that became available after the look-ahead serves.
	it("reads a title fallback's key again when its own attempt starts", async () => {
		mockSchedulerWaitWithClock();
		const upstream = startUpstream();
		upstream.deny(A, 400, "This model does not support the requested title");
		const registry = createRegistry(upstream, [A, B]);
		const getApiKey = registry.modelRegistry.getApiKey.bind(registry.modelRegistry);
		vi.spyOn(registry.modelRegistry, "getApiKey").mockImplementation(async (model, ...rest) => {
			if (model.id === B && !upstream.requests[A]) return undefined;
			return getApiKey(model, ...rest);
		});
		const title = await generateSessionTitle(
			"Investigate the resolver",
			registry.modelRegistry,
			Settings.isolated({
				...RETRY_SETTINGS,
				modelRoles: { tiny: selector(PROVIDER, A), commit: selector(PROVIDER, B) },
			}),
			"title-session",
		);
		expect(title).not.toBeNull();
		expect(title?.toLowerCase()).toContain(B);
		expect(upstream.requests[A]).toBe(1);
		expect(upstream.requests[B]).toBe(1);
	});

	// Each model's look-ahead reads its later models' keys again. A's look-ahead
	// saw C ready; by B's turn C has lost its key, so B has no usable successor
	// and keeps its provider retries rather than fast-failing on A's stale answer.
	it("judges each title model's successors again when its own attempt starts", async () => {
		mockSchedulerWaitWithClock();
		const upstream = startUpstream();
		upstream.refuse(A);
		upstream.refuse(B, SHORT_CAP_MS);
		const registry = createRegistry(upstream, [A, B, C]);
		const getApiKey = registry.modelRegistry.getApiKey.bind(registry.modelRegistry);
		vi.spyOn(registry.modelRegistry, "getApiKey").mockImplementation(async (model, ...rest) => {
			const aSent = (upstream.requests[A] ?? 0) > 0;
			if (model.id === B && !aSent) return undefined;
			if (model.id === C && aSent) return undefined;
			return getApiKey(model, ...rest);
		});
		const title = await generateSessionTitle(
			"Investigate the resolver",
			registry.modelRegistry,
			Settings.isolated({
				...RETRY_SETTINGS,
				modelRoles: {
					tiny: selector(PROVIDER, A),
					commit: selector(PROVIDER, B),
					smol: selector(PROVIDER, C),
				},
			}),
			"title-session",
		);
		expect(title).not.toBeNull();
		expect(title?.toLowerCase()).toContain(B);
		expect(upstream.requests[A]).toBe(1);
		expect(upstream.requests[B]).toBeGreaterThan(1);
		expect(upstream.requests[C] ?? 0).toBe(0);
	});
});

describe("omp auth-gateway stdio's selector candidates", () => {
	async function ask(
		keyed: string[],
		chain: string[],
		stream: boolean | undefined,
		refuseAForMs?: number,
		options: {
			keyless?: string[];
			keylessKey?: string;
			path?: string;
			healthyA?: boolean;
			selector?: string;
			setup?: (upstream: Upstream) => void;
		} = {},
	): Promise<{ upstream: Upstream; status: number; text: string }> {
		mockSchedulerWaitWithClock();
		const upstream = startUpstream();
		if (!options.healthyA) upstream.refuse(A, refuseAForMs);
		options.setup?.(upstream);
		const registry = createRegistry(upstream, keyed, options.keyless, options.keylessKey);
		const settings = Settings.isolated({
			...RETRY_SETTINGS,
			"retry.fallbackChains": chain.length > 0 ? { [selector(PROVIDER, A)]: chain } : {},
		});
		const router = createSelectorRouter(registry.authStorage, settings, registry.modelRegistry);
		cleanups.push(() => router.close());
		const piNative = options.path === "/v1/pi/stream";
		const response = await router.route(
			new Request(`http://stdio${options.path ?? "/v1/messages"}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: options.selector ?? selector(PROVIDER, A),
					max_tokens: 64,
					...(stream === undefined ? {} : { stream }),
					...(piNative
						? { context: { systemPrompt: [], messages: [{ role: "user", content: "Say hi" }] } }
						: { messages: [{ role: "user", content: "Say hi" }] }),
				}),
			}),
		);
		return { upstream, status: response.status, text: await response.text() };
	}

	it("costs the refusing candidate one request when another candidate remains", async () => {
		const { upstream, status, text } = await ask([A, B], [selector(PROVIDER, B)], false);

		expect(status).toBe(200);
		expect(text).toContain(`served by ${B}`);
		expect(upstream.requests[A]).toBe(1);
	});

	it("keeps primary retries when an auth:none fallback cannot be served by the gateway", async () => {
		mockSchedulerWaitWithClock();
		const upstream = startUpstream();
		upstream.refuse(A, SHORT_CAP_MS);
		const root = TempDir.createSync("@pi-rate-limit-auth-none-");
		cleanups.push(() => root.removeSync());
		const storage = createInMemoryAuthStorage();
		cleanups.push(() => storage.close());
		storage.keys.setRuntime(PROVIDER, "fixture-key");
		const configPath = root.join("models.json");
		const spec = (id: string) => ({
			id,
			name: id,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 4_096,
		});
		await Bun.write(
			configPath,
			JSON.stringify({
				providers: {
					[PROVIDER]: {
						api: "anthropic-messages",
						baseUrl: upstream.origin,
						apiKey: FIXTURE_PLACEHOLDER,
						models: [spec(A)],
					},
					[KEYLESS_PROVIDER]: {
						api: "anthropic-messages",
						baseUrl: upstream.origin,
						auth: "none",
						models: [spec(B)],
					},
				},
			}),
		);
		const registry = new ModelRegistry(storage, configPath, { cacheDbPath: root.join("models.db") });
		const fallback = registry.find(KEYLESS_PROVIDER, B);
		expect(fallback).toBeDefined();
		// Control: the registry says auth:none is usable, but gateway storage has no credential.
		expect(await registry.getApiKey(fallback!)).toBeTruthy();
		expect(await storage.keys.getWithCredential(KEYLESS_PROVIDER)).toBeUndefined();
		const settings = Settings.isolated({
			...RETRY_SETTINGS,
			"retry.fallbackChains": { [selector(PROVIDER, A)]: [selector(KEYLESS_PROVIDER, B)] },
		});
		const router = createSelectorRouter(storage, settings, registry);
		cleanups.push(() => router.close());
		const response = await router.route(
			new Request("http://stdio/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: selector(PROVIDER, A),
					max_tokens: 64,
					stream: false,
					messages: [{ role: "user", content: "Say hi" }],
				}),
			}),
		);
		expect(response.status).toBe(200);
		expect(await response.text()).toContain(`served by ${A}`);
		expect(upstream.requests[A]).toBeGreaterThan(1);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	it.each(["/v1/messages", "/v1/pi/stream"])(
		"uses the dispatch credential session for fallback preflight on %s",
		async path => {
			mockSchedulerWaitWithClock();
			const upstream = startUpstream();
			upstream.refuse(A);
			const registry = createRegistry(upstream, [A, B]);
			const seen: Array<string | undefined> = [];
			const getKey = registry.authStorage.keys.getWithCredential.bind(registry.authStorage.keys);
			vi.spyOn(registry.authStorage.keys, "getWithCredential").mockImplementation(
				async (provider, sessionId, options) => {
					if (provider === PROVIDER && options?.modelId === B) seen.push(sessionId);
					return getKey(provider, sessionId, options);
				},
			);
			const settings = Settings.isolated({
				"retry.fallbackChains": { [selector(PROVIDER, A)]: [selector(PROVIDER, B)] },
			});
			const router = createSelectorRouter(registry.authStorage, settings, registry.modelRegistry);
			cleanups.push(() => router.close());
			const payload =
				path === "/v1/pi/stream"
					? { context: { systemPrompt: [], messages: [{ role: "user", content: "Say hi" }] } }
					: { max_tokens: 64, messages: [{ role: "user", content: "Say hi" }] };
			const response = await router.route(
				new Request(`http://stdio${path}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ ...payload, model: selector(PROVIDER, A), stream: false }),
				}),
			);
			expect(response.status).toBe(200);
			expect(await response.text()).toContain(`served by ${B}`);
			// Control: preflight and actual dispatch both performed a lookup.
			expect(seen.length).toBeGreaterThanOrEqual(2);
			expect(seen[0]).toBeTruthy();
			expect(new Set(seen).size).toBe(1);
		},
	);

	it("keeps the provider's retries with no other candidate", async () => {
		const { upstream, status, text } = await ask([A], [], false, SHORT_CAP_MS);

		expect(status).toBe(200);
		expect(text).toContain(`served by ${A}`);
		expect(upstream.requests[A]).toBeGreaterThan(1);
	});

	// A streamed reply starts (status 200) before the provider answers, so the
	// walk cannot move on: the provider keeps its retries even with a chain.
	it("keeps the provider's retries for a streamed reply, whose walk cannot move on", async () => {
		const { upstream, status, text } = await ask([A, B], [selector(PROVIDER, B)], true, SHORT_CAP_MS);

		expect(status).toBe(200);
		expect(text).toContain(`served by ${A}`);
		expect(upstream.requests[A]).toBeGreaterThan(1);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	// A candidate whose key does not resolve is no route, so the primary keeps its
	// provider retries. The key lookup is real (not `hasConfiguredAuth`), which is
	// what lets a keyless fallback leave the primary's retries on.
	it("keeps the provider's retries when the only other candidate has no key", async () => {
		const { upstream, status, text } = await ask([A], [selector(KEYLESS_PROVIDER, B)], false, SHORT_CAP_MS, {
			keyless: [B],
		});

		expect(status).toBe(200);
		expect(text).toContain(`served by ${A}`);
		expect(upstream.requests[A]).toBeGreaterThan(1);
	});

	// `/v1/pi/stream` streams unless the body says `stream: false`, so with the
	// flag left out its walk cannot move on either.
	it("keeps the provider's retries for a pi-native reply that does not say it streams", async () => {
		const { upstream, status } = await ask([A, B], [selector(PROVIDER, B)], undefined, SHORT_CAP_MS, {
			path: "/v1/pi/stream",
		});

		expect(status).toBe(200);
		expect(upstream.requests[A]).toBeGreaterThan(1);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	// With `stream: false` the pi-native route answers with the error's own
	// status, so its walk can move on like any request that is not streamed.
	it("costs the refusing candidate one request for a pi-native reply that says it does not stream", async () => {
		const { upstream, status, text } = await ask([A, B], [selector(PROVIDER, B)], false, undefined, {
			path: "/v1/pi/stream",
		});

		expect(status).toBe(200);
		expect(text).toContain(`served by ${B}`);
		expect(upstream.requests[A]).toBe(1);
	});

	// Fast-failing A is final: a later failure does not re-run A.
	it.each<{ name: string; setup: (upstream: Upstream) => void }>([
		{ name: "is rate limited too", setup: upstream => upstream.refuse(B) },
		{ name: "refuses access", setup: upstream => upstream.deny(B) },
	])("does not replay the refusing model when the next candidate $name", async ({ setup }) => {
		const { upstream, status } = await ask(
			[A, B],
			[selector(PROVIDER, B), selector(KEYLESS_PROVIDER, C)],
			false,
			SHORT_CAP_MS,
			{ keyless: [C], setup },
		);
		expect(status).not.toBe(200);
		expect(upstream.requests[A]).toBe(1);
	});

	it("exposes the fallback's unsupported-parameter response as HTTP 400", async () => {
		const { status } = await ask([A, B], [], false, undefined, {
			selector: selector(PROVIDER, B),
			setup: upstream => upstream.deny(B, 400, "Unsupported parameter: max_tokens is not supported with this model"),
		});
		expect(status).toBe(400);
	});

	it("returns the fallback's HTTP 400 without replaying the early-limited primary", async () => {
		const { upstream, status } = await ask([A, B], [selector(PROVIDER, B)], false, SHORT_CAP_MS, {
			setup: upstream => upstream.deny(B, 400, "Unsupported parameter: max_tokens is not supported with this model"),
		});
		expect(status).toBe(400);
		expect(upstream.requests[A]).toBe(1);
	});

	it("keeps the last candidate's retry budget without replaying the primary", async () => {
		const { upstream } = await ask([A, B], [selector(PROVIDER, B)], false, undefined, {
			setup: upstream => upstream.refuse(B, 60_000),
		});
		expect(upstream.requests[A]).toBe(1);
		expect(upstream.requests[B]).toBeGreaterThan(1);
	});

	it("does not replay Codex after its provider already exhausted its retry budget", async () => {
		mockSchedulerWaitWithClock();
		const upstream = startUpstream();
		const codex = "fixture-codex";
		const codexModel = "codex-a";
		upstream.refuse(codexModel);
		upstream.deny(B);
		const registry = createRegistry(upstream, [B]);
		const jwt = `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } })).toString("base64url")}.fixture`;
		registry.authStorage.keys.setRuntime(codex, jwt);
		registry.modelRegistry.registerProvider(codex, {
			api: "openai-codex-responses",
			baseUrl: upstream.origin,
			apiKey: jwt,
			models: [
				{
					id: codexModel,
					name: codexModel,
					reasoning: true,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200_000,
					maxTokens: 4096,
					preferWebsockets: false,
				},
			],
		});
		const settings = Settings.isolated({
			"retry.fallbackChains": { [selector(codex, codexModel)]: [selector(PROVIDER, B)] },
		});
		const router = createSelectorRouter(registry.authStorage, settings, registry.modelRegistry);
		cleanups.push(() => router.close());
		await router.route(
			new Request("http://stdio/v1/pi/stream", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: selector(codex, codexModel),
					stream: false,
					context: { systemPrompt: [], messages: [{ role: "user", content: "Say hi", timestamp: Date.now() }] },
				}),
			}),
		);
		expect(upstream.requests[codexModel]).toBe(6);
		expect(upstream.requests[B]).toBe(1);
	});

	// The no-usable-next guarantee costs an upfront key lookup: deciding whether
	// the primary may fast-fail resolves the fallback's key before the primary's
	// request, so a failing key command runs even when the primary is healthy.
	it("resolves a fallback's key before a healthy primary's request", async () => {
		const keyDir = TempDir.createSync("@pi-rate-limit-side-key-");
		cleanups.push(() => keyDir.removeSync());
		const ran = keyDir.join("ran");
		const { upstream, status, text } = await ask([A], [selector(KEYLESS_PROVIDER, B)], false, undefined, {
			keyless: [B],
			keylessKey: `!touch ${ran}`,
			healthyA: true,
		});

		expect(status).toBe(200);
		expect(text).toContain(`served by ${A}`);
		expect(upstream.requests[A]).toBe(1);
		expect(await Bun.file(ran).exists()).toBe(true);
	});

	// The gateway refuses a non-chat model on a chat route before it sends, so a
	// keyed embedding model is no fallback for this request: A keeps its retries.
	it("keeps the provider's retries when the only other candidate is a keyed non-chat model", async () => {
		mockSchedulerWaitWithClock();
		const upstream = startUpstream();
		upstream.refuse(A, SHORT_CAP_MS);
		const { modelRegistry, authStorage } = createRegistry(upstream, [A, B]);
		const asEmbedding = (models: Model[]): Model[] =>
			models.map(model => (model.id === B ? { ...model, kind: "embedding" as const } : model));
		const registry = {
			getAll: () => asEmbedding(modelRegistry.getAll()),
			getAvailable: () => asEmbedding(modelRegistry.getAvailable()),
			find: (provider: string, id: string) => modelRegistry.find(provider, id),
			hasProvider: (provider: string) => modelRegistry.hasProvider(provider),
			hasConfiguredAuth: (model: Model) => modelRegistry.hasConfiguredAuth(model),
			hasConfiguredProviderNameAuth: (name: string) => modelRegistry.hasConfiguredProviderNameAuth(name),
		};
		const settings = Settings.isolated({
			...RETRY_SETTINGS,
			"retry.fallbackChains": { [selector(PROVIDER, A)]: [selector(PROVIDER, B)] },
		});
		const router = createSelectorRouter(authStorage, settings, registry);
		cleanups.push(() => router.close());
		const response = await router.route(
			new Request("http://stdio/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: selector(PROVIDER, A),
					max_tokens: 64,
					stream: false,
					messages: [{ role: "user", content: "Say hi" }],
				}),
			}),
		);
		expect(response.status).toBe(200);
		expect(await response.text()).toContain(`served by ${A}`);
		expect(upstream.requests[A]).toBeGreaterThan(1);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});

	// A non-chat model is refused on a chat route before anything is sent, so
	// the walk passes over it to the next chat candidate instead of returning
	// the gateway's refusal.
	it("walks past a non-chat candidate to the next chat candidate", async () => {
		mockSchedulerWaitWithClock();
		const upstream = startUpstream();
		upstream.refuse(A);
		const { modelRegistry, authStorage } = createRegistry(upstream, [A, B, C]);
		const asEmbedding = (models: Model[]): Model[] =>
			models.map(model => (model.id === B ? { ...model, kind: "embedding" as const } : model));
		const registry = {
			getAll: () => asEmbedding(modelRegistry.getAll()),
			getAvailable: () => asEmbedding(modelRegistry.getAvailable()),
			find: (provider: string, id: string) => modelRegistry.find(provider, id),
			hasProvider: (provider: string) => modelRegistry.hasProvider(provider),
			hasConfiguredAuth: (model: Model) => modelRegistry.hasConfiguredAuth(model),
			hasConfiguredProviderNameAuth: (name: string) => modelRegistry.hasConfiguredProviderNameAuth(name),
		};
		const settings = Settings.isolated({
			...RETRY_SETTINGS,
			"retry.fallbackChains": { [selector(PROVIDER, A)]: [selector(PROVIDER, B), selector(PROVIDER, C)] },
		});
		const router = createSelectorRouter(authStorage, settings, registry);
		cleanups.push(() => router.close());
		const response = await router.route(
			new Request("http://stdio/v1/messages", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: selector(PROVIDER, A),
					max_tokens: 64,
					stream: false,
					messages: [{ role: "user", content: "Say hi" }],
				}),
			}),
		);
		expect(response.status).toBe(200);
		expect(await response.text()).toContain(`served by ${C}`);
		expect(upstream.requests[A]).toBe(1);
		expect(upstream.requests[B] ?? 0).toBe(0);
	});
});
