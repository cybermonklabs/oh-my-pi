/**
 * `apiKeyMaxAgeSeconds` through the auth gateway's own media routes (note §4 row 4.21): a route
 * hands the media module the gateway's key resolver, whose later resolution reads a rereadable
 * key again, so a later send of the route's request carries the key resolved at the module's final
 * send step; without the setting the route's sends are as before.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createAuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import * as utils from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import { type FakeClocks, type KeySource, keySource, useFakeClocks } from "./helpers/command-key";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const MEDIA_BASE = "https://media.example/v1";

type HeaderEntries = Array<[string, string]>;

interface Sent {
	url: string;
	headers: HeaderEntries;
	body: string | undefined;
}

/** The headers a request carried, in their container's own order and casing. */
function headerEntries(init: RequestInit | undefined): HeaderEntries {
	const headers = init?.headers;
	if (headers === undefined) return [];
	if (headers instanceof Headers || Array.isArray(headers)) return [...new Headers(headers)];
	return Object.entries(headers).map(([name, value]): [string, string] => [name, String(value)]);
}

/** `entries` with each name of `owned` (case-insensitive) set as the credential sets it. */
function withOwned(entries: HeaderEntries, owned: Record<string, string>): HeaderEntries {
	const fields = new Map(Object.entries(owned).map(([name, value]) => [name.toLowerCase(), [name, value] as const]));
	return entries.map(([name, value]) => {
		const field = fields.get(name.toLowerCase());
		return field ? [field[0], field[1]] : [name, value];
	});
}

/**
 * Note §8.1 seam for media: the final step `preparedFetch` returns. Its first key-bearing request
 * is sent twice, with `between` run after the first send; every other request passes through.
 */
function doubleAtPreparedFetch(between: () => void): void {
	let used = false;
	const prepare = utils.preparedFetch;
	vi.spyOn(utils, "preparedFetch").mockImplementation(fetchImpl => {
		const prepared = prepare(fetchImpl);
		if (prepared === fetchImpl) return prepared;
		const twice: FetchImpl = async (input, init) => {
			if (used || !new Headers(init?.headers).has("authorization")) return prepared(input, init);
			used = true;
			const first = await prepared(input, init);
			await first.body?.cancel();
			between();
			return prepared(input, init);
		};
		for (const stamp of Object.getOwnPropertySymbols(prepared)) {
			Object.defineProperty(twice, stamp, Object.getOwnPropertyDescriptor(prepared, stamp)!);
		}
		if (prepared.preconnect) twice.preconnect = prepared.preconnect;
		return twice;
	});
}

interface Route {
	name: string;
	api: Api;
	path: string;
	body: (model: string) => Record<string, unknown>;
	respond: () => Response;
	/** Whether the module's request carries the configured model's headers. */
	modelHeaders: boolean;
}

const routes: Route[] = [
	{
		name: "image generations (openai-images)",
		api: "openai-images",
		path: "/v1/images/generations",
		body: model => ({ model, prompt: "a circle" }),
		respond: () => Response.json({ data: [{ b64_json: PNG }] }),
		modelHeaders: true,
	},
	{
		name: "speech (openai-speech)",
		api: "openai-speech",
		path: "/v1/audio/speech",
		body: model => ({ model, input: "hi", voice: "sky", response_format: "mp3" }),
		respond: () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mpeg" } }),
		modelHeaders: true,
	},
	{
		name: "embeddings (openai-embeddings)",
		api: "openai-embeddings",
		path: "/v1/embeddings",
		body: model => ({ model, input: "hello" }),
		respond: () =>
			Response.json({
				object: "list",
				model: "media-model",
				data: [{ object: "embedding", index: 0, embedding: [0.25, 0.5] }],
				usage: { prompt_tokens: 1, total_tokens: 1 },
			}),
		modelHeaders: false,
	},
];

describe("apiKeyMaxAgeSeconds through the auth gateway's media routes", () => {
	let dir: string;
	let clocks: FakeClocks;
	let storage: AuthStorage;
	let registry: ModelRegistry;
	let source: KeySource;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-gateway-media-"));
		clocks = useFakeClocks();
		storage = await AuthStorage.create(":memory:");
		source = keySource(dir);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearConfigValueCache();
		storage.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	/** A models.yml provider whose key and `X-Source` header come from the test's key command. */
	async function configured(api: Api, limited: boolean): Promise<Model<Api>> {
		const modelsPath = path.join(dir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"media-provider": {
						api: "openai-completions",
						baseUrl: MEDIA_BASE,
						apiKey: `!${source.command}`,
						...(limited ? { apiKeyMaxAgeSeconds: 2 } : {}),
						headers: { "X-Source": `!${source.command}`, "X-Literal": source.token(1) },
						models: [{ id: "media-model", name: "Media model" }],
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath);
		const model = registry.find("media-provider", "media-model");
		if (!model) throw new Error(`Expected the configured model: ${JSON.stringify(registry.getError())}`);
		return { ...model, api };
	}

	function expire(): void {
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
		source.emit(source.token(2));
	}

	/** One client request to `route` through the gateway's router; the router's upstream fetch records each physical send. */
	async function request(route: Route, model: Model<Api>, sent: Sent[]): Promise<Response> {
		const router = createAuthGatewayRouter({
			storage,
			resolveModel: () => model,
			fetch: async (input, init) => {
				sent.push({
					url: input instanceof Request ? input.url : String(input),
					headers: headerEntries(init),
					body: typeof init?.body === "string" ? init.body : undefined,
				});
				return route.respond();
			},
		});
		try {
			const response = await router.route(
				new Request(`http://gateway.test${route.path}`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(route.body(`${model.provider}/${model.id}`)),
				}),
				"test",
			);
			if (!response.ok) throw new Error(`${route.path} answered ${response.status}: ${await response.text()}`);
			await response.arrayBuffer();
			return response;
		} finally {
			router.close();
		}
	}

	function owned(route: Route, n: number): Record<string, string> {
		return {
			Authorization: `Bearer ${source.token(n)}`,
			...(route.modelHeaders ? { "X-Source": source.token(n) } : {}),
		};
	}

	for (const route of routes) {
		test(`C4 4.21 gateway ${route.name}: a request sent again 3 s later at preparedFetch carries the new credential, and every other header keeps its value, casing and place`, async () => {
			const model = await configured(route.api, true);
			const resolutions = vi.spyOn(storage.keys, "getWithCredential");
			doubleAtPreparedFetch(expire);
			const sent: Sent[] = [];
			const response = await request(route, model, sent);

			expect(response.status).toBe(200);
			expect(sent).toHaveLength(2);
			expect(sent[0].headers).toEqual(withOwned(sent[0].headers, owned(route, 1)));
			expect(sent[1].headers).toEqual(withOwned(sent[0].headers, owned(route, 2)));
			if (route.modelHeaders) {
				expect(sent[1].headers).toContainEqual(["X-Literal", source.token(1)]);
			}
			expect(sent[1].url).toBe(sent[0].url);
			expect(sent[1].body).toBe(sent[0].body);
			expect(source.runs()).toBe(2);
			expect(resolutions).toHaveBeenCalledTimes(2);
		});

		test(`C6 4.21 gateway ${route.name} without the setting: the repeated request equals the first, with one command run, one key resolution and one header resolution`, async () => {
			const configuredModel = await configured(route.api, false);
			const resolveHeaders = vi.fn(configuredModel.resolveHeaders!);
			const model = { ...configuredModel, resolveHeaders };
			const resolutions = vi.spyOn(storage.keys, "getWithCredential");
			doubleAtPreparedFetch(expire);
			const sent: Sent[] = [];
			const response = await request(route, model, sent);

			expect(response.status).toBe(200);
			expect(sent).toHaveLength(2);
			expect(sent[1]).toEqual(sent[0]);
			expect(sent[0].headers).toEqual(withOwned(sent[0].headers, owned(route, 1)));
			expect(source.runs()).toBe(1);
			expect(resolutions).toHaveBeenCalledTimes(1);
			expect(resolveHeaders).toHaveBeenCalledTimes(route.modelHeaders ? 1 : 0);
		});
	}
});
