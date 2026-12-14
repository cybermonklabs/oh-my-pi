import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ValidationError } from "@oh-my-pi/pi-ai/error";
import { generateImage, type ImageGenerationRequest } from "@oh-my-pi/pi-ai/images";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { ANTIGRAVITY_PRIMARY_ENDPOINT, ANTIGRAVITY_SANDBOX_ENDPOINT } from "@oh-my-pi/pi-catalog/discovery/antigravity";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import { type FakeClocks, type KeySource, keySource, sentCredential, useFakeClocks } from "./helpers/command-key";

const configuredEndpoint = "https://image-provider.example";
const discoveryPath = "/v1internal:fetchAvailableModels";
const generationPath = "/v1internal:streamGenerateContent?alt=sse";
const projectId = "image-project";
const imageData = Buffer.from("generated image bytes").toString("base64");
const request: ImageGenerationRequest = {
	prompt: "recolor this image",
	inputImages: [{ data: Buffer.from("input image bytes").toString("base64"), mimeType: "image/png" }],
	aspectRatio: "16:9",
	imageSize: "2K",
	count: 2,
};

interface WireRequest {
	url: string;
	key: string;
	body: Record<string, unknown>;
}

function imageResponse(): Response {
	return new Response(
		`data: ${JSON.stringify({
			response: {
				candidates: [
					{
						content: {
							parts: [{ text: "Recolored" }, { inlineData: { data: imageData, mimeType: "image/png" } }],
						},
					},
				],
				usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 11 },
			},
		})}\n\n`,
		{ headers: { "content-type": "text/event-stream" } },
	);
}

describe("command keys across Antigravity image sends", () => {
	let dir: string;
	let source: KeySource;
	let clocks: FakeClocks;
	let storage: AuthStorage;
	let registry: ModelRegistry;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-antigravity-images-"));
		source = keySource(dir, "image");
		clocks = useFakeClocks();
		storage = await AuthStorage.create(":memory:");
		source.emit(credentials(1));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearConfigValueCache();
		storage.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	function credentials(index: number): string {
		return JSON.stringify({ token: source.token(index), projectId });
	}

	function expire(index = 2): void {
		source.emit(credentials(index));
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
	}

	async function configured(mode = "limited"): Promise<Model> {
		const modelsPath = path.join(dir, "models.yml");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"image-command": {
						api: "google-gemini-cli",
						baseUrl: configuredEndpoint,
						apiKey: mode === "static" ? credentials(1) : `!${source.command}`,
						...(mode === "unlimited" ? {} : { apiKeyMaxAgeSeconds: 2 }),
						models: [{ id: "configured-image", name: "Configured image", kind: "image" }],
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath);
		if (mode === "runtime") storage.keys.setRuntime("image-command", credentials(1));
		const model = registry.find("image-command", "configured-image");
		if (!model) throw new Error(`Expected image model: ${registry.getError()}`);
		return model;
	}

	function capture(requests: WireRequest[], respond: (wire: WireRequest, count: number) => Response): FetchImpl {
		return async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			const key = sentCredential(input, init);
			if (!key) return new Response(null, { status: 404 });
			const wire = { url, key, body: JSON.parse(String(init?.body)) as Record<string, unknown> };
			requests.push(wire);
			return respond(wire, requests.length);
		};
	}

	async function generate(model: Model, fetch: FetchImpl): Promise<void> {
		const result = await generateImage(model, request, { apiKey: registry.resolver(model), fetch });
		expect(result.images).toEqual([{ data: imageData, mimeType: "image/png" }]);
		expect(result.text).toBe("Recolored");
		expect(result.usage).toMatchObject({ input: 7, output: 11, totalTokens: 18 });
	}

	function expectGeneration(wire: WireRequest, model = "advertised-image"): void {
		expect(wire.body).toMatchObject({
			project: projectId,
			model,
			request: {
				contents: [{ role: "user", parts: [{ inlineData: request.inputImages?.[0] }, { text: request.prompt }] }],
				generationConfig: {
					responseModalities: ["IMAGE"],
					imageConfig: { aspectRatio: "16:9", imageSize: "2K" },
					candidateCount: 2,
				},
			},
		});
		expect(wire.body).not.toHaveProperty("requestType");
	}

	test("discovery endpoint fallback sends the current extracted bearer and keeps the advertised target", async () => {
		const model = await configured();
		const requests: WireRequest[] = [];
		await generate(
			model,
			capture(requests, (wire, count) => {
				if (count === 1) {
					expire();
					return new Response(null, { status: 503 });
				}
				return wire.url.endsWith(discoveryPath)
					? Response.json({ imageGenerationModelIds: ["advertised-image"] })
					: imageResponse();
			}),
		);
		expect(requests.map(wire => [wire.url, wire.key])).toEqual([
			[`${ANTIGRAVITY_PRIMARY_ENDPOINT}${discoveryPath}`, source.token(1)],
			[`${ANTIGRAVITY_SANDBOX_ENDPOINT}${discoveryPath}`, source.token(2)],
			[`${ANTIGRAVITY_SANDBOX_ENDPOINT}${generationPath}`, source.token(2)],
		]);
		expect(requests.slice(0, 2).map(wire => wire.body)).toEqual([{ project: projectId }, { project: projectId }]);
		expectGeneration(requests[2]);
		expect(source.runs()).toBe(2);
	});

	test("generation after discovery resolves the source before sending its first image request", async () => {
		const model = await configured();
		const requests: WireRequest[] = [];
		await generate(
			model,
			capture(requests, (wire, count) => {
				if (count === 1) {
					expire();
					return Response.json({ imageGenerationModelIds: ["advertised-image"] });
				}
				expectGeneration(wire);
				return imageResponse();
			}),
		);
		expect(requests.map(wire => [wire.url, wire.key])).toEqual([
			[`${ANTIGRAVITY_PRIMARY_ENDPOINT}${discoveryPath}`, source.token(1)],
			[`${ANTIGRAVITY_PRIMARY_ENDPOINT}${generationPath}`, source.token(2)],
		]);
		expect(source.runs()).toBe(2);
	});

	test("generation rate-limit and server-error fallbacks reread the source without changing the image payload", async () => {
		const model = await configured();
		const requests: WireRequest[] = [];
		await generate(
			model,
			capture(requests, (wire, count) => {
				if (wire.url.endsWith(discoveryPath))
					return Response.json({ imageGenerationModelIds: ["advertised-image"] });
				if (count < 4) {
					expire(count);
					return new Response(null, { status: count === 2 ? 429 : 503 });
				}
				return imageResponse();
			}),
		);
		expect(requests.map(wire => [wire.url, wire.key])).toEqual([
			[`${ANTIGRAVITY_PRIMARY_ENDPOINT}${discoveryPath}`, source.token(1)],
			[`${ANTIGRAVITY_PRIMARY_ENDPOINT}${generationPath}`, source.token(1)],
			[`${configuredEndpoint}${generationPath}`, source.token(2)],
			[`${ANTIGRAVITY_SANDBOX_ENDPOINT}${generationPath}`, source.token(3)],
		]);
		for (const wire of requests.slice(1)) {
			expectGeneration(wire);
			expect(wire.body).toEqual(requests[1].body);
		}
		expect(source.runs()).toBe(3);
	});

	for (const mode of ["unlimited", "static", "runtime"] as const) {
		test(`${mode} credentials preserve caching and precedence through both endpoint fallback sequences`, async () => {
			const model = await configured(mode);
			const requests: WireRequest[] = [];
			await generate(
				model,
				capture(requests, (wire, count) => {
					if (count === 1) expire();
					if (count === 1 || count === 3) return new Response(null, { status: 503 });
					return wire.url.endsWith(discoveryPath)
						? Response.json({ imageGenerationModelIds: ["advertised-image"] })
						: imageResponse();
				}),
			);
			expect(requests.map(wire => [wire.url, wire.key])).toEqual([
				[`${ANTIGRAVITY_PRIMARY_ENDPOINT}${discoveryPath}`, source.token(1)],
				[`${ANTIGRAVITY_SANDBOX_ENDPOINT}${discoveryPath}`, source.token(1)],
				[`${ANTIGRAVITY_SANDBOX_ENDPOINT}${generationPath}`, source.token(1)],
				[`${configuredEndpoint}${generationPath}`, source.token(1)],
			]);
			for (const wire of requests.slice(2)) expectGeneration(wire);
			expect(source.runs()).toBe(mode === "unlimited" ? 1 : 0);
		});
	}

	/** Credentials whose project changes with the key, as a command that moves to another account prints them. */
	function accountCredentials(index: number): string {
		return JSON.stringify({ token: source.token(index), projectId: `account-project-${index}` });
	}

	function switchAccount(index: number): void {
		source.emit(accountCredentials(index));
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
	}

	test("generation after the key moves to another account sends its bearer and project on every endpoint fallback, and nothing else in the body changes", async () => {
		source.emit(accountCredentials(1));
		const model = await configured();
		const requests: WireRequest[] = [];
		await generate(
			model,
			capture(requests, (_wire, count) => {
				if (count === 1) {
					switchAccount(2);
					return Response.json({ imageGenerationModelIds: ["advertised-image"] });
				}
				return count === 2 ? new Response(null, { status: 503 }) : imageResponse();
			}),
		);
		expect(requests.map(wire => [wire.url, wire.key, wire.body.project])).toEqual([
			[`${ANTIGRAVITY_PRIMARY_ENDPOINT}${discoveryPath}`, source.token(1), "account-project-1"],
			[`${ANTIGRAVITY_PRIMARY_ENDPOINT}${generationPath}`, source.token(2), "account-project-2"],
			[`${configuredEndpoint}${generationPath}`, source.token(2), "account-project-2"],
		]);
		for (const wire of requests.slice(1)) {
			expect(wire.body).toEqual({
				project: "account-project-2",
				model: "advertised-image",
				request: {
					contents: [{ role: "user", parts: [{ inlineData: request.inputImages?.[0] }, { text: request.prompt }] }],
					systemInstruction: { parts: [{ text: expect.any(String) }] },
					generationConfig: {
						responseModalities: ["IMAGE"],
						imageConfig: { aspectRatio: "16:9", imageSize: "2K" },
						candidateCount: 2,
					},
					safetySettings: expect.any(Array),
				},
				requestId: expect.stringMatching(/^agent-/),
				userAgent: "antigravity",
			});
		}
		expect(requests[2].body).toEqual(requests[1].body);
		expect(source.runs()).toBe(2);
	});

	test("discovery endpoint fallback after the key moves to another account sends that account's project", async () => {
		source.emit(accountCredentials(1));
		const model = await configured();
		const requests: WireRequest[] = [];
		await generate(
			model,
			capture(requests, (wire, count) => {
				if (count === 1) {
					switchAccount(2);
					return new Response(null, { status: 503 });
				}
				return wire.url.endsWith(discoveryPath)
					? Response.json({ imageGenerationModelIds: ["advertised-image"] })
					: imageResponse();
			}),
		);
		expect(requests.map(wire => [wire.url, wire.key, wire.body])).toEqual([
			[`${ANTIGRAVITY_PRIMARY_ENDPOINT}${discoveryPath}`, source.token(1), { project: "account-project-1" }],
			[`${ANTIGRAVITY_SANDBOX_ENDPOINT}${discoveryPath}`, source.token(2), { project: "account-project-2" }],
			[`${ANTIGRAVITY_SANDBOX_ENDPOINT}${generationPath}`, source.token(2), expect.objectContaining({ project: "account-project-2" })],
		]);
	});

	test("unadvertised accounts keep the configured model and endpoint after discovery expires the key", async () => {
		const model = await configured();
		const requests: WireRequest[] = [];
		await generate(
			model,
			capture(requests, (wire, count) => {
				if (count === 1) expire();
				return wire.url.endsWith(discoveryPath) ? Response.json({}) : imageResponse();
			}),
		);
		expect(requests.map(wire => [wire.url, wire.key])).toEqual([
			[`${ANTIGRAVITY_PRIMARY_ENDPOINT}${discoveryPath}`, source.token(1)],
			[`${configuredEndpoint}${generationPath}`, source.token(2)],
		]);
		expectGeneration(requests[1], "configured-image");
	});

	for (const stage of ["initial", "reread"] as const) {
		test(`${stage} malformed structured credentials are rejected before another credential-bearing image send`, async () => {
			const model = await configured();
			const malformed = JSON.stringify({ token: source.token(2) });
			if (stage === "initial") source.emit(malformed);
			const requests: WireRequest[] = [];
			const fetch = capture(requests, wire => {
				if (wire.url.endsWith(discoveryPath))
					return Response.json({ imageGenerationModelIds: ["advertised-image"] });
				expire();
				source.emit(malformed);
				return new Response(null, { status: 503 });
			});
			await expect(
				generateImage(model, request, { apiKey: registry.resolver(model), fetch }),
			).rejects.toBeInstanceOf(ValidationError);
			expect(requests.map(wire => [wire.url, wire.key])).toEqual(
				stage === "initial"
					? []
					: [
							[`${ANTIGRAVITY_PRIMARY_ENDPOINT}${discoveryPath}`, source.token(1)],
							[`${ANTIGRAVITY_PRIMARY_ENDPOINT}${generationPath}`, source.token(1)],
						],
			);
			expect(source.runs()).toBe(stage === "initial" ? 1 : 2);
		});
	}
});
