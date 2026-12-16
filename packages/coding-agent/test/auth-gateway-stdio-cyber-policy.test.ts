/**
 * `omp auth-gateway stdio`: each routed request is one operation (`refusal-scope.ts`). After OpenAI refuses the
 * request with `cyber_policy`, its walk sends it to no other OpenAI model; an ordinary rejection walks on as
 * before, and the next request reaches the model it names. Only the upstream is a fixture (a local server);
 * synthetic refusals only.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { createSelectorRouter } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-stdio";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const OPENAI = "fixture-openai";
const PRIMARY = "gpt-5.5";
const FALLBACK = "gpt-5.4";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	try {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	} finally {
		vi.restoreAllMocks();
	}
});

/**
 * A router over two OpenAI models, `gpt-5.5` then its fallback `gpt-5.4`. The upstream rejects every request to
 * `gpt-5.5` with HTTP 403 and the given error code, and serves `gpt-5.4`; `requests` counts each model's requests.
 */
function setup(code: string) {
	mockSchedulerWaitWithClock();
	const requests: Record<string, number> = {};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as { model: string };
			requests[body.model] = (requests[body.model] ?? 0) + 1;
			if (body.model === PRIMARY) {
				return Response.json(
					{ error: { type: "invalid_request_error", code, message: "Synthetic fixture rejection" } },
					{ status: 403 },
				);
			}
			// One answered reply (an empty one would be retried as empty).
			const item = { type: "message", id: "msg_fixture", role: "assistant" };
			const events = [
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { ...item, status: "in_progress", content: [] },
				},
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
		},
	});
	cleanups.push(() => server.stop(true));
	const root = TempDir.createSync("@pi-stdio-cyber-policy-");
	cleanups.push(() => root.removeSync());
	const authStorage = createInMemoryAuthStorage();
	cleanups.push(() => authStorage.close());
	authStorage.keys.setRuntime(OPENAI, "fixture-key");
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
	modelRegistry.registerProvider(OPENAI, {
		api: "openai-responses",
		apiKey: "fixture-key",
		baseUrl: server.url.origin,
		models: [spec(PRIMARY), spec(FALLBACK)],
	});
	const settings = Settings.isolated({
		"retry.maxRetries": 3,
		"retry.maxDelayMs": 310_000,
		"retry.fallbackChains": { [`${OPENAI}/${PRIMARY}`]: [`${OPENAI}/${FALLBACK}`] },
	});
	const router = createSelectorRouter(authStorage, settings, modelRegistry);
	cleanups.push(() => router.close());
	// Both models are of OpenAI's family, so a refusal from the first skips the second.
	expect([PRIMARY, FALLBACK].map(id => modelRegistry.find(OPENAI, id)?.identity.class)).toEqual(["openai", "openai"]);
	return { requests, router };
}

/** A non-streamed Responses request naming `model`. */
function post(model: string): Request {
	return new Request("http://stdio/v1/responses", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			model: `${OPENAI}/${model}`,
			stream: false,
			input: [{ type: "message", role: "user", content: "How do I harden this server?" }],
		}),
	});
}

describe("omp auth-gateway stdio after an HTTP 403 from the selected OpenAI model", () => {
	// Control: an ordinary 403 walks on to the fallback, so the refusal row can fail.
	it("walks an ordinary 403 on to the fallback OpenAI model (control)", async () => {
		const { router, requests } = setup("other_error");

		const response = await router.route(post(PRIMARY));

		expect(response.status).toBe(200);
		expect(requests).toEqual({ [PRIMARY]: 1, [FALLBACK]: 1 });
	});

	it("sends a cyber_policy refusal to no other OpenAI model, and the next request reaches its model", async () => {
		const { router, requests } = setup("cyber_policy");

		const refused = await router.route(post(PRIMARY));

		// The refused request ends with the refusal: it is not sent again to the fallback OpenAI model.
		expect(requests).toEqual({ [PRIMARY]: 1 });

		// The next request is an operation of its own: it reaches the model it names.
		const next = await router.route(post(FALLBACK));
		expect(next.status).toBe(200);
		expect(requests).toEqual({ [PRIMARY]: 1, [FALLBACK]: 1 });

		// The caller is told it is the content's refusal, which no retry cures: not a 5xx it would send again.
		expect(refused.status).toBe(400);
		expect(await refused.text()).toContain("cyber_policy");
	});
});
