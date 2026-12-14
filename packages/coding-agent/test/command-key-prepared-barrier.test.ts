/**
 * C4 at the composed head (note §8.1, the `dispatchPreparedWhenOpen` row): the fork's own barriers
 * that run a call's credential list themselves (the native judge, the speech and image tools'
 * `pauseHeldFetch`, mnemopi's `fetchBehindHold`) send each request through
 * `dispatchPreparedWhenOpen`. The seam calls it twice, 3 s apart, with the same request; the raw
 * fetch its send step calls sees the as-built key, then the key resolved for the later send.
 * Without `apiKeyMaxAgeSeconds` both sends carry the first key and the command runs once.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ApiKeyResolver } from "@oh-my-pi/pi-ai/auth-retry";
import { generateOpenAIImage } from "@oh-my-pi/pi-ai/images/openai-images";
import { NativeJudge } from "@oh-my-pi/pi-ai/judgment/native";
import { synthesizeSpeech } from "@oh-my-pi/pi-ai/speech";
import type { DispatchHold, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import * as dispatchHold from "@oh-my-pi/pi-ai/utils/dispatch-hold";
import { embed, resetEmbeddingProviderForTests } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { callRemoteLlm } from "@oh-my-pi/pi-mnemopi/core/local-llm";
import { withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import { pauseHeldFetch } from "../src/tools/pause-held-fetch";
import { type FakeClocks, type KeySource, keySource, sentCredential, useFakeClocks } from "./helpers/command-key";

const IMAGE = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

let dir: string;
let source: KeySource;
let clocks: FakeClocks;
let storage: AuthStorage;
let registry: ModelRegistry;

beforeEach(async () => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-prepared-barrier-"));
	source = keySource(dir);
	clocks = useFakeClocks();
	storage = await AuthStorage.create(":memory:");
});

afterEach(() => {
	vi.restoreAllMocks();
	clearConfigValueCache();
	resetEmbeddingProviderForTests();
	storage.close();
	fs.rmSync(dir, { recursive: true, force: true });
});

async function configured(limited: boolean): Promise<Model> {
	const modelsPath = path.join(dir, "models.json");
	await Bun.write(
		modelsPath,
		JSON.stringify({
			providers: {
				"barrier-provider": {
					api: "openai-completions",
					baseUrl: "https://barrier.example/v1",
					apiKey: `!${source.command}`,
					...(limited ? { apiKeyMaxAgeSeconds: 2 } : {}),
					models: [{ id: "fixture-model", name: "Fixture model", input: ["text"] }],
				},
			},
		}),
	);
	registry = new ModelRegistry(storage, modelsPath);
	const model = registry.find("barrier-provider", "fixture-model");
	if (!model) throw new Error(`Expected the configured model: ${JSON.stringify(registry.getError())}`);
	return model;
}

/**
 * The seam: the stack's one request through the barrier goes through it twice with the same
 * arguments. Between the two, the key's output ages 3 s past its 2 s limit and the command's next
 * run prints the second token.
 */
function sendTwiceAtThePreparedBarrier(): void {
	let used = false;
	const real = dispatchHold.dispatchPreparedWhenOpen;
	vi.spyOn(dispatchHold, "dispatchPreparedWhenOpen").mockImplementation(async (hold, input, init, send, site) => {
		if (used) return await real(hold, input, init, send, site);
		used = true;
		const first: unknown = await real(hold, input, init, send, site);
		if (first instanceof Response) await first.body?.cancel();
		source.emit(source.token(2));
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
		return await real(hold, input, init, send, site);
	});
}

/** A dispatch hold that is always open, so the stack's barrier runs. */
const openHold: DispatchHold = () => undefined;

interface Row {
	name: string;
	run: (model: Model, apiKey: ApiKeyResolver, fetch: FetchImpl) => Promise<unknown>;
	answer: () => Response;
}

const rows: Row[] = [
	{
		name: "4.19 native judge",
		run: (_model, apiKey, fetch) =>
			new NativeJudge({ apiKey, fetch }).judge({
				state: "state",
				questions: { q: { type: "noul", instructions: "Is it valid?" } },
			}),
		answer: () =>
			Response.json({
				model: "fixture-model",
				answers: { q: { type: "noul", noul: 1 } },
				usage: { input_tokens: 1, output_tokens: 1 },
			}),
	},
	{
		name: "4.18 image generation through the image tool's pauseHeldFetch",
		run: (model, apiKey, fetch) => {
			const imageModel: Model = { ...model, api: "openai-images" };
			return generateOpenAIImage(
				imageModel,
				{ prompt: "a circle" },
				{ apiKey, fetch: pauseHeldFetch(fetch, imageModel) },
			);
		},
		answer: () => Response.json({ data: [{ b64_json: IMAGE }] }),
	},
	{
		name: "4.20 speech synthesis through the tts tool's pauseHeldFetch",
		run: (model, apiKey, fetch) => {
			const speechModel: Model = { ...model, api: "openai-speech" };
			return synthesizeSpeech(
				speechModel,
				{ text: "hi", format: "mp3" },
				{ apiKey, fetch: pauseHeldFetch(fetch, speechModel) },
			);
		},
		answer: () => new Response(new Uint8Array([1, 2, 3])),
	},
	{
		name: "4.24 mnemopi remote LLM behind its instance's hold",
		run: (_model, apiKey, fetch) =>
			withMnemopiRuntimeOptions(
				{
					llm: { baseUrl: "https://barrier.example/v1", apiKey, model: "fixture-model" },
					beforeDispatch: openHold,
				},
				() => callRemoteLlm("prepared barrier", 0.2, { fetch }),
			),
		answer: () => Response.json({ choices: [{ message: { content: "Remote summary." } }] }),
	},
	{
		name: "4.24 mnemopi embeddings behind its instance's hold",
		run: (_model, apiKey, fetch) => {
			const originalFetch = globalThis.fetch;
			vi.spyOn(globalThis, "fetch").mockImplementation(
				Object.assign(fetch, { preconnect: originalFetch.preconnect }),
			);
			resetEmbeddingProviderForTests();
			return withMnemopiRuntimeOptions(
				{
					embeddings: { model: "text-embedding-v4", apiUrl: "https://barrier.example/v1", apiKey },
					beforeDispatch: openHold,
				},
				() => embed(["prepared barrier"]),
			);
		},
		answer: () => Response.json({ data: [{ index: 0, embedding: [1, 0, 0] }] }),
	},
];

describe("C4 at the composed head: dispatchPreparedWhenOpen sends a request twice, 3 s apart", () => {
	for (const row of rows) {
		for (const limited of [true, false]) {
			test(
				limited
					? `${row.name}: the second send carries the key resolved at the barrier`
					: `${row.name} without apiKeyMaxAgeSeconds: both sends carry the first key, from one command run`,
				async () => {
					const model = await configured(limited);
					sendTwiceAtThePreparedBarrier();
					const sent: string[] = [];
					const result = await row.run(model, registry.resolver(model), async (input, init) => {
						sent.push(sentCredential(input, init));
						return row.answer();
					});

					expect(result).toBeTruthy();
					expect(sent).toEqual([source.token(1), source.token(limited ? 2 : 1)]);
					expect(source.runs()).toBe(limited ? 2 : 1);
				},
			);
		}
	}
});
