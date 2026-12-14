import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type FetchImpl, type Model, withAuth } from "@oh-my-pi/pi-ai";
import { buildAnthropicClientOptions } from "@oh-my-pi/pi-ai/providers/anthropic";
import { AnthropicUserProfilesClient } from "@oh-my-pi/pi-ai/providers/anthropic-user-profiles";
import { type CallCredential, credentialHeaderValues } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { ExtractionClient } from "@oh-my-pi/pi-mnemopi/core/extraction/client";
import { resetExtractionStats } from "@oh-my-pi/pi-mnemopi/core/extraction/diagnostics";
import { createSendCredentialSource, type SendCredentialReread } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import { type FakeClocks, type KeySource, keySource, sentHeaders, useFakeClocks } from "./helpers/command-key";

const profile = {
	type: "user_profile",
	id: "uprof_reusable",
	created_at: "2026-09-04T00:00:00Z",
	updated_at: "2026-09-04T00:00:00Z",
	metadata: {},
	trust_grants: {},
};
const messages = [{ role: "user", content: "Extract a preference." }];

function chatResponse(): Response {
	return Response.json({ choices: [{ message: { content: "A preference was extracted." } }] });
}

function requestModel(init?: RequestInit): string {
	const body: unknown = JSON.parse(String(init?.body));
	if (typeof body === "object" && body !== null && "model" in body && typeof body.model === "string") {
		return body.model;
	}
	throw new Error("Expected a model in the extraction request");
}

describe("command keys in reusable resource and extraction clients", () => {
	let dir: string;
	let storage: AuthStorage;
	let source: KeySource;
	let clocks: FakeClocks;
	let registry: ModelRegistry;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-reusable-"));
		storage = await AuthStorage.create(":memory:");
		source = keySource(dir, "reusable-source");
		clocks = useFakeClocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearConfigValueCache();
		resetExtractionStats();
		storage.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	async function configured(limited = true): Promise<Model<"anthropic-messages">> {
		const modelsPath = path.join(dir, "models.yml");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"reusable-provider": {
						api: "anthropic-messages",
						baseUrl: "https://reusable.example",
						apiKey: `!${source.command}`,
						...(limited ? { apiKeyMaxAgeSeconds: 2 } : {}),
						headers: { "x-source": `!${source.command}`, "x-equal-literal": source.token(1) },
						models: [{ id: "reusable-model", name: "Reusable model" }],
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath);
		const model = registry.find("reusable-provider", "reusable-model");
		if (!model) throw new Error("Expected a configured reusable model");
		return model as Model<"anthropic-messages">;
	}

	function expire(n = 2): void {
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
		source.emit(source.token(n));
	}

	/** `withAuth`'s call credential, with the model's provenance-marked headers built from each key as the stream layer builds them. */
	function callCredential(
		model: Model,
		apiKey: string,
		reread: SendCredentialReread | undefined,
	): CallCredential | undefined {
		const credentialSource = createSendCredentialSource({ admitted: apiKey, reread });
		return (
			credentialSource && {
				source: credentialSource,
				derive: key => {
					const marked = credentialHeaderValues(model, key, undefined);
					return { apiKey: key, patch: marked ? { headers: { set: marked } } : {} };
				},
			}
		);
	}

	for (const limited of [true, false]) {
		test(`UserProfiles pagination ${limited ? "refreshes an aged command key" : "retains an unlimited command key"}`, async () => {
			const model = await configured(limited);
			const sent: Headers[] = [];
			const urls: string[] = [];
			const fetchImpl: FetchImpl = async (input, init) => {
				sent.push(sentHeaders(input, init));
				urls.push(String(input));
				if (sent.length === 1) {
					expire();
					return Response.json({ data: [profile], next_page: "next-cursor" });
				}
				return Response.json({ data: [{ ...profile, id: "uprof_second" }], next_page: null });
			};
			const ids: string[] = [];
			await withAuth(registry.resolver(model), async (apiKey, rereadApiKey) => {
				const headers = await registry.resolveModelHeaders(model);
				const client = new AnthropicUserProfilesClient(
					buildAnthropicClientOptions({
						model: { ...model, headers },
						apiKey,
						sendCredential: callCredential(model, apiKey, rereadApiKey),
						fetch: fetchImpl,
					}),
				);
				for await (const page of client.iterateUserProfilePages({ limit: 1 }, { workspaceId: "workspace-pages" })) {
					ids.push(...page.data.map(item => item.id));
				}
			});
			expect(sent.map(headers => headers.get("authorization"))).toEqual([
				`Bearer ${source.token(1)}`,
				`Bearer ${source.token(limited ? 2 : 1)}`,
			]);
			if (limited) expect(sent.map(headers => headers.get("x-source"))).toEqual([source.token(1), source.token(2)]);
			expect(sent.map(headers => headers.get("x-equal-literal"))).toEqual([source.token(1), source.token(1)]);
			expect(sent.map(headers => headers.get("anthropic-workspace-id"))).toEqual([
				"workspace-pages",
				"workspace-pages",
			]);
			expect(new URL(urls[1]).searchParams.get("page")).toBe("next-cursor");
			expect(ids).toEqual(["uprof_reusable", "uprof_second"]);
		});
	}

	test("reusing UserProfiles refreshes defaults without rewriting equal request literals or leaking request options", async () => {
		const model = await configured();
		const sent: Headers[] = [];
		const fetchImpl: FetchImpl = async (input, init) => {
			sent.push(sentHeaders(input, init));
			expire(sent.length + 1);
			return Response.json(profile);
		};
		await withAuth(registry.resolver(model), async (apiKey, rereadApiKey) => {
			const headers = await registry.resolveModelHeaders(model);
			const client = new AnthropicUserProfilesClient(
				buildAnthropicClientOptions({
					model: { ...model, headers },
					apiKey,
					sendCredential: callCredential(model, apiKey, rereadApiKey),
					fetch: fetchImpl,
				}),
			);
			await client.getUserProfile(profile.id);
			await client.getUserProfile(profile.id, {
				workspaceId: "workspace-one-request",
				headers: { Authorization: `Bearer ${source.token(1)}`, "X-Source": source.token(1) },
			});
			await client.getUserProfile(profile.id);
		});
		expect(sent.map(headers => headers.get("authorization"))).toEqual([
			`Bearer ${source.token(1)}`,
			`Bearer ${source.token(1)}`,
			`Bearer ${source.token(3)}`,
		]);
		expect(sent.map(headers => headers.get("x-source"))).toEqual([source.token(1), source.token(1), source.token(3)]);
		expect(sent.map(headers => headers.get("x-equal-literal"))).toEqual([
			source.token(1),
			source.token(1),
			source.token(1),
		]);
		expect(sent.map(headers => headers.get("anthropic-workspace-id"))).toEqual([null, "workspace-one-request", null]);
	});

	test("a static UserProfiles client retains default auth and keeps request overrides local", async () => {
		const sent: Headers[] = [];
		const literal = source.token(1);
		const client = new AnthropicUserProfilesClient({
			apiKey: source.token(9),
			authToken: source.token(9),
			defaultHeaders: { "x-API-key": literal, authorization: `Bearer ${literal}` },
			fetch: async (input, init) => {
				sent.push(sentHeaders(input, init));
				expire();
				return Response.json(profile);
			},
		});
		await client.getUserProfile(profile.id, { headers: { "X-Api-Key": source.token(2) } });
		await client.getUserProfile(profile.id);
		expect(sent.map(headers => headers.get("x-api-key"))).toEqual([source.token(2), literal]);
		expect(sent.map(headers => headers.get("authorization"))).toEqual([`Bearer ${literal}`, `Bearer ${literal}`]);
	});

	for (const [name, status, limited] of [
		["transient failure", 503, true],
		["rate limit", 429, true],
		["unlimited command control", 503, false],
	] as const) {
		test(`ExtractionClient.chat retries ${name} with the current source`, async () => {
			const model = await configured(limited);
			const sent: string[] = [];
			const wireModels: string[] = [];
			const client = new ExtractionClient({
				model: "primary-extraction",
				apiKey: registry.resolver(model),
				baseUrl: "https://extraction.example/v1",
				fetch: async (input, init) => {
					sent.push(sentHeaders(input, init).get("authorization") ?? "");
					wireModels.push(requestModel(init));
					if (sent.length === 1) {
						expire();
						return new Response(null, { status });
					}
					return chatResponse();
				},
			});
			const result = await client.chat(messages);
			expect(sent).toEqual([`Bearer ${source.token(1)}`, `Bearer ${source.token(limited ? 2 : 1)}`]);
			expect(wireModels).toEqual(["primary-extraction", "primary-extraction"]);
			expect(result).toBe("A preference was extracted.");
		});
	}

	test("ExtractionClient.chat preserves static keys on transient retries", async () => {
		const sent: string[] = [];
		const client = new ExtractionClient({
			apiKey: source.token(1),
			fetch: async (input, init) => {
				sent.push(sentHeaders(input, init).get("authorization") ?? "");
				if (sent.length === 1) {
					expire();
					return new Response(null, { status: 503 });
				}
				return chatResponse();
			},
		});
		expect(await client.chat(messages)).toBe("A preference was extracted.");
		expect(sent).toEqual([`Bearer ${source.token(1)}`, `Bearer ${source.token(1)}`]);
	});

	test("ExtractionClient.chat falls back on a rejected model with a newly resolved command key", async () => {
		const model = await configured();
		const sent: string[] = [];
		const wireModels: string[] = [];
		const client = new ExtractionClient({
			model: "rejected-primary",
			apiKey: registry.resolver(model),
			fetch: async (input, init) => {
				sent.push(sentHeaders(input, init).get("authorization") ?? "");
				wireModels.push(requestModel(init));
				if (sent.length === 1) {
					expire();
					return new Response(null, { status: 400 });
				}
				return chatResponse();
			},
		});
		expect(await client.chat(messages)).toBe("A preference was extracted.");
		expect(sent).toEqual([`Bearer ${source.token(1)}`, `Bearer ${source.token(2)}`]);
		expect(wireModels).toEqual(["rejected-primary", "google/gemini-flash-latest"]);
	});
});
