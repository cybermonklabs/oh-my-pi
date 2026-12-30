/**
 * `omp auth-gateway stdio`: each routed request walks its candidates on its own (`refusal-walk.ts`). After OpenAI refuses the
 * request with `cyber_policy`, its walk sends it to no other OpenAI model and goes on to a model of another family
 * if the chain has one, else it ends with the refusal; an ordinary rejection walks on as before, and the next
 * request reaches the model it names. Only the upstream is a fixture (a local server); synthetic refusals only.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createSelectorRouter } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-stdio";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { installModelCooldownGuard } from "@oh-my-pi/pi-coding-agent/session/model-cooldown-guard";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const OPENAI = "fixture-openai";
const ANTHROPIC = "fixture-anthropic";
const PRIMARY = "gpt-5.5";
const FALLBACK = "gpt-5.4";
const SONNET = "claude-sonnet-4-5";
const HAIKU = "claude-haiku-4-5";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	try {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	} finally {
		vi.restoreAllMocks();
	}
});

/** One answered OpenAI Responses reply (an empty one would be retried as empty). */
function openAiAnswer(): Response {
	const item = { type: "message", id: "msg_fixture", role: "assistant" };
	const events = [
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.output_text.delta", output_index: 0, item_id: item.id, delta: "Served" },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { ...item, status: "completed", content: [{ type: "output_text", text: "Served" }] },
		},
		{
			type: "response.completed",
			response: {
				id: "resp_fixture",
				status: "completed",
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			},
		},
	];
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

/** One answered Anthropic Messages reply from `model`. */
function anthropicAnswer(model: string): Response {
	const usage = { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
	const events = [
		{
			type: "message_start",
			message: {
				id: `msg_${model}`,
				type: "message",
				role: "assistant",
				model,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { ...usage, output_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `served by ${model}` } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage },
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

interface Setup {
	/** The status and error code the upstream rejects every request to `gpt-5.5` with. */
	status: number;
	code: string;
	/** `gpt-5.5`'s fallback chain. */
	chain: string[];
	/** Anthropic models the upstream rejects with HTTP 400 (the request's own fault), instead of answering. */
	anthropicRejects?: string[];
	/** Anthropic models the upstream answers with HTTP 429 this many times (`Infinity`: always) before serving. */
	rateLimited?: Record<string, number>;
	/** Anthropic's provider has auth configured but no key to send (a key command printing nothing). */
	keylessAnthropic?: boolean;
	/** The name the OpenAI models' provider is registered under. */
	openAiProvider?: string;
	/** The body the upstream rejects `gpt-5.5` with, in place of the error naming `code`. */
	primaryBody?: object;
}

/** A router over `gpt-5.5` and its chain; `requests` counts each model's requests at the upstream. */
function setup({
	status,
	code,
	chain,
	anthropicRejects = [],
	rateLimited = {},
	keylessAnthropic = false,
	openAiProvider = OPENAI,
	primaryBody,
}: Setup) {
	mockSchedulerWaitWithClock();
	const requests: Record<string, number> = {};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as { model: string };
			requests[body.model] = (requests[body.model] ?? 0) + 1;
			if (body.model === PRIMARY) {
				const rejection = {
					error: { type: "invalid_request_error", code, message: "Synthetic fixture rejection" },
				};
				return Response.json(primaryBody ?? rejection, { status });
			}
			if (new URL(request.url).pathname.endsWith("/messages")) {
				if ((rateLimited[body.model] ?? 0) >= requests[body.model]) {
					return Response.json(
						{ type: "error", error: { type: "rate_limit_error", message: "Synthetic rate limit" } },
						{ status: 429, headers: { "retry-after": "2" } },
					);
				}
				if (anthropicRejects.includes(body.model)) {
					return Response.json(
						{ type: "error", error: { type: "invalid_request_error", message: "Synthetic bad request" } },
						{ status: 400 },
					);
				}
				return anthropicAnswer(body.model);
			}
			return openAiAnswer();
		},
	});
	cleanups.push(() => server.stop(true));
	const root = TempDir.createSync("@pi-stdio-cyber-policy-");
	cleanups.push(() => root.removeSync());
	const authStorage = createInMemoryAuthStorage();
	cleanups.push(() => authStorage.close());
	authStorage.keys.setRuntime(openAiProvider, "fixture-key");
	if (!keylessAnthropic) authStorage.keys.setRuntime(ANTHROPIC, "fixture-key");
	const modelRegistry = new ModelRegistry(authStorage, root.join("models.yml"), {
		cacheDbPath: root.join("models.db"),
	});
	const spec = (id: string) => ({
		id,
		name: id,
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 4_096,
	});
	modelRegistry.registerProvider(openAiProvider, {
		api: "openai-responses",
		apiKey: "fixture-key",
		baseUrl: server.url.origin,
		models: [spec(PRIMARY), spec(FALLBACK)],
	});
	modelRegistry.registerProvider(ANTHROPIC, {
		api: "anthropic-messages",
		apiKey: keylessAnthropic ? "!false" : "fixture-key",
		baseUrl: server.url.origin,
		models: [spec(SONNET), spec(HAIKU)],
	});
	const settings = Settings.isolated({
		"retry.maxRetries": 3,
		"retry.maxDelayMs": 310_000,
		"retry.fallbackChains": { [`${openAiProvider}/${PRIMARY}`]: chain },
	});
	const router = createSelectorRouter(authStorage, settings, modelRegistry);
	cleanups.push(() => router.close());
	// The refusal skips OpenAI's family; Anthropic's models are of another family.
	expect([PRIMARY, FALLBACK].map(id => modelRegistry.find(openAiProvider, id)?.identity.class)).toEqual([
		"openai",
		"openai",
	]);
	expect([SONNET, HAIKU].map(id => modelRegistry.find(ANTHROPIC, id)?.identity.class)).toEqual([
		"anthropic",
		"anthropic",
	]);
	return { requests, router, modelRegistry };
}

/** A non-streamed Responses request naming `model` of `provider`. */
function post(model: string, provider = OPENAI): Request {
	return new Request("http://stdio/v1/responses", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			model: `${provider}/${model}`,
			stream: false,
			input: [{ type: "message", role: "user", content: "How do I harden this server?" }],
		}),
	});
}

describe("omp auth-gateway stdio after the selected OpenAI model rejects a request", () => {
	const openAiChain = [`${OPENAI}/${FALLBACK}`];
	const anthropicChain = [`${ANTHROPIC}/${SONNET}`];

	// Control: an ordinary 403 walks on to the fallback, so the refusal rows can fail.
	it("walks an ordinary 403 on to the fallback OpenAI model (control)", async () => {
		const { router, requests } = setup({ status: 403, code: "other_error", chain: openAiChain });

		const response = await router.route(post(PRIMARY));

		expect(response.status).toBe(200);
		expect(requests).toEqual({ [PRIMARY]: 1, [FALLBACK]: 1 });
	});

	/** A server error under `wrappers` codeless `error` wrappers. */
	function nested(wrappers: number): object {
		let error: object = { code: "server_error", message: "Upstream unavailable." };
		for (let level = 0; level < wrappers; level++) error = { error };
		return { error };
	}

	// A body the reader could not read to its end may be OpenAI's refusal: the walk ends there, and no candidate of
	// any family gets the request. The client reads the note.
	it("ends the walk at a 503 whose body nests past the depth bound, sent once, with the note", async () => {
		const { router, requests } = setup({ status: 503, code: "", chain: anthropicChain, primaryBody: nested(32) });

		const response = await router.route(post(PRIMARY));

		expect(requests).toEqual({ [PRIMARY]: 1 });
		expect(await response.text()).toContain(AIError.OUTCOME_UNKNOWN_NOTE);
	});

	it("walks a 503 whose body nests within the depth bound on to a model of another family (control)", async () => {
		const { router, requests } = setup({ status: 503, code: "", chain: anthropicChain, primaryBody: nested(31) });

		const response = await router.route(post(PRIMARY));

		expect(response.status).toBe(200);
		expect(await response.text()).toContain(`served by ${SONNET}`);
		expect(requests[SONNET]).toBe(1);
	});

	it("sends a cyber_policy refusal to no other OpenAI model, and the next request reaches its model", async () => {
		const { router, requests } = setup({ status: 403, code: "cyber_policy", chain: openAiChain });

		const refused = await router.route(post(PRIMARY));

		// The chain holds no other family: the request ends with the refusal, sent once.
		expect(requests).toEqual({ [PRIMARY]: 1 });

		// The next request is an operation of its own: it reaches the model it names.
		const next = await router.route(post(FALLBACK));
		expect(next.status).toBe(200);
		expect(requests).toEqual({ [PRIMARY]: 1, [FALLBACK]: 1 });

		// The caller is told it is the content's refusal, which no retry cures: not a 5xx it would send again. It is
		// OpenAI's own refusal: the walk dropped the fallback before trying it, so the send-time guard never had to
		// skip it (its skip would be the last answer otherwise).
		expect(refused.status).toBe(400);
		const text = await refused.text();
		expect(text).toContain("Synthetic fixture rejection");
		expect(text).not.toContain("it is not sent to");
	});

	it.each([400, 403])("walks a cyber_policy refusal at HTTP %d on to a model of another family", async status => {
		const { router, requests } = setup({ status, code: "cyber_policy", chain: anthropicChain });

		const response = await router.route(post(PRIMARY));

		expect(response.status).toBe(200);
		expect(await response.text()).toContain(`served by ${SONNET}`);
		expect(requests).toEqual({ [PRIMARY]: 1, [SONNET]: 1 });
	});

	// Only the refused attempt walks on: a later candidate's own 400 is the request's fault, as before, and ends
	// the walk there. The client gets the refusal: no other model answered the request.
	it("ends with the refusal at a later candidate's own 400, without trying the next one", async () => {
		const { router, requests } = setup({
			status: 403,
			code: "cyber_policy",
			chain: [`${ANTHROPIC}/${SONNET}`, `${ANTHROPIC}/${HAIKU}`],
			anthropicRejects: [SONNET],
		});

		const response = await router.route(post(PRIMARY));

		expect(response.status).toBe(400);
		expect(await response.text()).toContain("Synthetic fixture rejection");
		expect(requests).toEqual({ [PRIMARY]: 1, [SONNET]: 1 });
	});

	// After the refusal, a later candidate that fails (its rate limit outlasting its retries, here) answers nothing:
	// the client gets the refusal, which no retry cures, not the fallback's failure, which invites one.
	it("ends with the refusal when the last candidate the refusal leaves fails", async () => {
		const { router, requests } = setup({
			status: 403,
			code: "cyber_policy",
			chain: [`${ANTHROPIC}/${SONNET}`, `${OPENAI}/${FALLBACK}`],
			rateLimited: { [SONNET]: Number.POSITIVE_INFINITY },
		});

		const response = await router.route(post(PRIMARY));

		expect(requests[PRIMARY]).toBe(1);
		expect(requests[SONNET]).toBeGreaterThanOrEqual(1);
		expect(requests[FALLBACK]).toBeUndefined();
		expect(response.status).toBe(400);
		const text = await response.text();
		expect(text).toContain("Synthetic fixture rejection");
		expect(text).not.toContain("Synthetic rate limit");
	});

	// A cooling route the model-cooldown guard holds sends nothing, so no provider refused it, even when its
	// selector reads like a refusal code: the walk goes on to the OpenAI fallback, as for any held route.
	it.each([OPENAI, "fixture-cyber_policy-openai"])(
		"walks a cooling route held by the cooldown guard on to the OpenAI fallback: %s",
		async provider => {
			const { router, requests, modelRegistry } = setup({
				status: 403,
				code: "other_error",
				chain: [`${provider}/${FALLBACK}`],
				openAiProvider: provider,
			});
			modelRegistry.suppressSelector(`${provider}/${PRIMARY}`, Date.now() + 60_000, "error");
			cleanups.push(installModelCooldownGuard(modelRegistry, {}));

			const response = await router.route(post(PRIMARY, provider));

			expect({ status: response.status, requests }).toEqual({ status: 200, requests: { [FALLBACK]: 1 } });
		},
	);

	// Both behaviours of one walk together. The refusal drops the OpenAI fallback, so Claude is the last candidate
	// this request can go to: it keeps its provider retries through a 429 rather than fast-failing to a fallback
	// the walk will not send to. The 429 fast-fail's look-ahead reads the same walk's refusal.
	it("lets the last candidate the refusal leaves keep its retries through a 429", async () => {
		const { router, requests } = setup({
			status: 403,
			code: "cyber_policy",
			chain: [`${ANTHROPIC}/${SONNET}`, `${OPENAI}/${FALLBACK}`],
			rateLimited: { [SONNET]: 1 },
		});

		const response = await router.route(post(PRIMARY));

		expect(response.status).toBe(200);
		expect(await response.text()).toContain(`served by ${SONNET}`);
		expect(requests).toEqual({ [PRIMARY]: 1, [SONNET]: 2 });
	});

	// And the 429 fast-fail still runs inside a refused request's walk: Claude, with another Claude model after it,
	// hands its rate limit on after one request.
	it("fast-fails a candidate's 429 to a later usable one after the refusal", async () => {
		const { router, requests } = setup({
			status: 403,
			code: "cyber_policy",
			chain: [`${ANTHROPIC}/${SONNET}`, `${ANTHROPIC}/${HAIKU}`],
			rateLimited: { [SONNET]: Number.POSITIVE_INFINITY },
		});

		const response = await router.route(post(PRIMARY));

		expect(response.status).toBe(200);
		expect(await response.text()).toContain(`served by ${HAIKU}`);
		expect(requests).toEqual({ [PRIMARY]: 1, [SONNET]: 1, [HAIKU]: 1 });
	});

	// A fallback the gateway cannot send to (no credential) answers before any request goes out: it is no answer
	// to the refused request, so the client gets the refusal, not the fallback's credential error.
	it("returns the refusal when the only other-family fallback has no credential", async () => {
		const { router, requests } = setup({
			status: 403,
			code: "cyber_policy",
			chain: [`${ANTHROPIC}/${SONNET}`, `${OPENAI}/${FALLBACK}`],
			keylessAnthropic: true,
		});

		const response = await router.route(post(PRIMARY));

		expect(requests).toEqual({ [PRIMARY]: 1 });
		expect(response.status).toBe(400);
		const text = await response.text();
		expect(text).toContain("Synthetic fixture rejection");
		expect(text).not.toContain("No credential available");
	});
});

describe("omp auth-gateway stdio image generation after the selected OpenAI model rejects a prompt", () => {
	const GEMINI = "fixture-gemini";
	const OPENAI_IMAGE = "gpt-image-1";
	const GEMINI_IMAGE = "gemini-2.5-flash-image";

	/**
	 * A router over `gpt-image-1`, which the upstream rejects with `status`/`code`, and its Gemini fallback. The
	 * stdio selector resolves only models of a selectable kind, and the OpenAI Images API serves kind `image`, so
	 * GPT Image is reached as a Gemini-API proxy serves it: an OpenAI model, by its catalog identity, on the
	 * gateway's image route.
	 */
	function imageSetup(status: number, code: string) {
		mockSchedulerWaitWithClock();
		const sent: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const path = new URL(request.url).pathname;
				if (path.endsWith(`/models/${OPENAI_IMAGE}:generateContent`)) {
					sent.push(OPENAI_IMAGE);
					return Response.json(
						{ error: { type: "invalid_request_error", code, message: "Synthetic fixture rejection" } },
						{ status },
					);
				}
				if (path.endsWith(`/models/${GEMINI_IMAGE}:generateContent`)) {
					sent.push(GEMINI_IMAGE);
					return Response.json({
						candidates: [
							{
								content: { parts: [{ inlineData: { data: "aW1hZ2U=", mimeType: "image/png" } }] },
								finishReason: "STOP",
							},
						],
						usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7 },
					});
				}
				return new Response("not found", { status: 404 });
			},
		});
		cleanups.push(() => server.stop(true));
		const root = TempDir.createSync("@pi-stdio-image-refusal-");
		cleanups.push(() => root.removeSync());
		const authStorage = createInMemoryAuthStorage();
		cleanups.push(() => authStorage.close());
		authStorage.keys.setRuntime(OPENAI, "fixture-key");
		authStorage.keys.setRuntime(GEMINI, "fixture-key");
		const modelRegistry = new ModelRegistry(authStorage, root.join("models.yml"), {
			cacheDbPath: root.join("models.db"),
		});
		const spec = (id: string) => ({
			id,
			name: id,
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32_000,
			maxTokens: 4_096,
		});
		modelRegistry.registerProvider(OPENAI, {
			api: "google-generative-ai",
			apiKey: "fixture-key",
			baseUrl: server.url.origin,
			models: [spec(OPENAI_IMAGE)],
		});
		modelRegistry.registerProvider(GEMINI, {
			api: "google-generative-ai",
			apiKey: "fixture-key",
			baseUrl: server.url.origin,
			models: [spec(GEMINI_IMAGE)],
		});
		const settings = Settings.isolated({
			"retry.maxRetries": 0,
			"retry.fallbackChains": { [`${OPENAI}/${OPENAI_IMAGE}`]: [`${GEMINI}/${GEMINI_IMAGE}`] },
		});
		const router = createSelectorRouter(authStorage, settings, modelRegistry);
		cleanups.push(() => router.close());
		// The refusal skips OpenAI's family; the Gemini image model is of another.
		expect(modelRegistry.find(OPENAI, OPENAI_IMAGE)?.identity.class).toBe("openai");
		expect(modelRegistry.find(GEMINI, GEMINI_IMAGE)?.identity.class).toBe("gemini");
		const generate = () =>
			router.route(
				new Request("http://stdio/v1/images/generations", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						model: `${OPENAI}/${OPENAI_IMAGE}`,
						prompt: "paint a lighthouse",
						response_format: "b64_json",
					}),
				}),
			);
		return { sent, generate };
	}

	// Control: an ordinary 403 walks on to the Gemini image model, so the refusal row can fail.
	it("walks an ordinary 403 on to the Gemini image model (control)", async () => {
		const { sent, generate } = imageSetup(403, "other_error");

		const response = await generate();

		expect({ status: response.status, sent }).toEqual({ status: 200, sent: [OPENAI_IMAGE, GEMINI_IMAGE] });
	});

	// Image routes have no chat admission: the walk sends the refused prompt on to the image model of another
	// family, as the gateway dispatches it.
	it("walks a cyber_policy refusal on to the Gemini image model", async () => {
		const { sent, generate } = imageSetup(400, "cyber_policy");

		const response = await generate();

		expect({ status: response.status, sent }).toEqual({ status: 200, sent: [OPENAI_IMAGE, GEMINI_IMAGE] });
	});
});
