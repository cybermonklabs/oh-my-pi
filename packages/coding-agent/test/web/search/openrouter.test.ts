import { afterEach, describe, expect, it } from "bun:test";
import { addModelCallGuard } from "@oh-my-pi/pi-ai";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { searchOpenRouterGrounded } from "@oh-my-pi/pi-coding-agent/web/search/providers/openrouter";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const KEY = "selected-openrouter-key";
const storages: Array<{ close(): void }> = [];

afterEach(() => {
	for (const storage of storages.splice(0)) storage.close();
});

function search(fetch: FetchImpl) {
	const authStorage = createInMemoryAuthStorage();
	storages.push(authStorage);
	authStorage.keys.setRuntime("openrouter", KEY);
	const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
	const model = buildModel({
		id: "vendor/selected-grounding-model",
		name: "Selected OpenRouter Grounding",
		api: "openrouter",
		provider: "openrouter",
		baseUrl: "https://openrouter-grounding.example.test/api/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	});
	return searchOpenRouterGrounded({
		query: "ground this answer",
		systemPrompt: "Use web search.",
		numSearchResults: 7,
		authStorage,
		modelRegistry,
		model,
		fetch,
	});
}

describe("OpenRouter grounded search", () => {
	it("sends the selected catalog model through the web plugin and maps url citations", async () => {
		const seen: { url?: string; headers?: Headers; body?: unknown } = {};
		const source = { url: "https://example.com/source", title: "Grounded source" };
		const evidence = "Evidence returned by the OpenRouter web plugin.";
		const result = await search(async (input, init) => {
			seen.url = String(input);
			seen.headers = new Headers(init?.headers);
			seen.body = JSON.parse(String(init?.body));
			const annotations = [{ type: "url_citation", url_citation: { ...source, content: evidence } }];
			return Response.json({
				id: "or-grounded-response",
				model: "vendor/selected-grounding-model",
				choices: [{ message: { content: "The selected model returned a grounded answer.", annotations } }],
			});
		});

		expect(seen.url).toBe("https://openrouter-grounding.example.test/api/v1/chat/completions");
		expect(seen.headers?.get("authorization")).toBe(`Bearer ${KEY}`);
		expect(seen.body).toEqual({
			model: "vendor/selected-grounding-model",
			plugins: [{ id: "web", max_results: 7 }],
			messages: [{ role: "user", content: "ground this answer" }],
		});
		expect(result.sources).toEqual([{ ...source, snippet: evidence }]);
		expect(result.citations).toEqual([{ ...source, citedText: evidence }]);
	});

	it("surfaces HTTP failures from the plugin transport", async () => {
		await expect(search(async () => new Response("upstream unavailable", { status: 503 }))).rejects.toMatchObject({
			provider: "openrouter",
			status: 503,
		});
	});

	// A grounded search is a model call (its query is drawn from the conversation): while a model-call hold stands
	// on the selected model it sends nothing; with no hold the same search is sent.
	it.each([
		["holds a search while a model-call hold stands on the selected model", true],
		["sends the same search when no hold stands (control)", false],
	])("%s", async (_name, held) => {
		const modelId = "vendor/selected-grounding-model";
		let requests = 0;
		const fetch: FetchImpl = async () => {
			requests++;
			return Response.json({ id: "or", model: modelId, choices: [{ message: { content: "Found it." } }] });
		};
		const removeGuard = addModelCallGuard({
			refuse: model => (held && model.id === modelId ? "held: cyber_policy" : undefined),
		});
		try {
			const outcome = await search(fetch).then(
				() => "sent",
				(error: unknown) => String(error),
			);
			expect(requests).toBe(held ? 0 : 1);
			if (held) expect(outcome).toContain("held: cyber_policy");
			else expect(outcome).toBe("sent");
		} finally {
			removeGuard();
		}
	});
});
