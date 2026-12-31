import { describe, expect, test } from "bun:test";
import {
	aimlApiModelManagerOptions,
	isLikelyAimlApiChatModelId,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { listFetch } from "./helpers/ucatalog2";

describe("AIML API built-in provider", () => {
	test("discovers chat models over the OpenAI-compatible completions transport", async () => {
		const { fetch, calls } = listFetch([
			{ id: "alibaba/qwen-image" },
			{ id: "claude-sonnet-4-5" },
			{ id: "gpt-4o", name: "GPT-4o" },
			{ id: "text-embedding-3-large" },
		]);
		const options = aimlApiModelManagerOptions({ apiKey: "aiml-test-key", fetch });
		const models = await options.fetchDynamicModels?.();

		expect(options.providerId).toBe("aimlapi");
		expect(calls).toMatchObject([
			{ url: "https://api.aimlapi.com/v1/models", authorization: "Bearer aiml-test-key" },
		]);
		expect(models?.map(model => model.id)).toEqual(["claude-sonnet-4-5", "gpt-4o"]);
		expect(models?.[1]).toMatchObject({
			name: "GPT-4o",
			api: "openai-completions",
			provider: "aimlapi",
			baseUrl: "https://api.aimlapi.com/v1",
		});
	});

	test.each([
		{ listing: "listed under the same prefix", siblingListed: true },
		{ listing: "not listed", siblingListed: false },
	])(
		"offers a listing under its own prefix as its catalog row, sent as listed, its effort variant $listing",
		async ({ siblingListed }) => {
			// The bundled row routes its efforts to the bare `-thinking` variant: a route goes out under
			// the id the gateway listed, and one to an unlisted variant is dropped.
			const id = "baidu/ernie-4-5-21b-a3b";
			const listed = `aimlapi/${id}`;
			const { fetch } = listFetch(siblingListed ? [{ id: listed }, { id: `${listed}-thinking` }] : [{ id: listed }]);
			const testKey = "aiml-test-key";
			const options = aimlApiModelManagerOptions({ apiKey: testKey, baseUrl: "https://gw.example/v1", fetch });
			const models = (await options.fetchDynamicModels?.()) ?? [];
			const model = models.find(row => row.id === id);

			expect(models.map(row => row.id).sort()).toEqual(siblingListed ? [id, `${id}-thinking`] : [id]);
			expect(model?.requestModelId).toBe(listed);
			const routed = new Set(Object.values(model?.thinking?.effortRouting ?? {}));
			expect(routed.has(`${listed}-thinking`)).toBe(siblingListed);
			expect([...routed].filter(wireId => !wireId?.startsWith("aimlapi/"))).toEqual([]);
		},
	);

	test.each([
		["alibaba/qwen-image", false],
		["gpt-4o-mini-tts", false],
		["google/veo-3.1-first-last-image-to-video", false],
		["text-embedding-3-large", false],
		["bytedance/seedance-1-0-lite-i2v", false],
		["dall-e-3", false],
		["flux-2", false],
		["imagen-3.0-generate-002", false],
		["sora-2-i2v", false],
		["whisper-large", false],
		["gpt-4o", true],
		["deepseek-v3.2", true],
	] as const)("classifies %s as chat=%p", (id, chat) => {
		expect(isLikelyAimlApiChatModelId(id)).toBe(chat);
	});
});
