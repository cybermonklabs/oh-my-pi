import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import type { Api, Context, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	hashProviderFileContent,
	ProviderFileCache,
	type ProviderFileClient,
	type ProviderFileHandle,
} from "@oh-my-pi/pi-coding-agent/blob-broker/provider-file-types";
import {
	type ProviderFileClientFactory,
	ProviderFileManager,
} from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files";
import { createAnthropicFileClient } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files-anthropic";
import { createGeminiProviderFileClient } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files-gemini";
import { createOpenAIFileClient } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files-openai";
import { ImageUrlService } from "@oh-my-pi/pi-coding-agent/blob-broker/service";
import type { FetchImpl } from "@oh-my-pi/pi-coding-agent/blob-broker/uploader-runtime";
import {
	noConversation,
	refusalOf,
	type SendTicket,
	SessionSender,
} from "@oh-my-pi/pi-coding-agent/session/provider-send";
import { StaleRequestError } from "@oh-my-pi/pi-coding-agent/session/session-request-census";
import { TempDir } from "@oh-my-pi/pi-utils";
import { withOfficialVendorEndpoints } from "./helpers/anthropic-endpoint";

withOfficialVendorEndpoints();

interface RecordedRequest {
	readonly url: string;
	readonly init: RequestInit;
}

function testModel<TApi extends Api>(api: TApi, provider: string, baseUrl: string): Model<TApi> {
	return buildModel({
		id: `${provider}-vision-test`,
		name: `${provider} vision test`,
		api,
		provider,
		baseUrl,
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	});
}

const openAIModel = testModel("openai-responses", "openai", "https://api.openai.com/v1");
const anthropicModel = testModel("anthropic-messages", "anthropic", "https://api.anthropic.com");
const geminiModel = testModel("google-generative-ai", "google", "https://generativelanguage.googleapis.com/v1beta");
const unsupportedModel = testModel("openai-responses", "openrouter", "https://openrouter.ai/api/v1");

/** The conversation a request ticket binds; the senders here never compare it with anything. */
const BINDING = { staleMarks: 0, generation: 0, leafId: null, branchVersion: 0 } as const;

/** The ticket of one model request whose sender admits every send. */
function admittedTicket(): SendTicket {
	return new SessionSender(() => {}).issue("ephemeral", BINDING);
}

const UPLOAD_TICKET = admittedTicket();

function scriptedFetch(responses: readonly Response[]): {
	readonly fetch: FetchImpl;
	readonly requests: RecordedRequest[];
} {
	const requests: RecordedRequest[] = [];
	let responseIndex = 0;
	return {
		requests,
		fetch: async (input, init = {}) => {
			const url = input instanceof Request ? input.url : String(input);
			requests.push({ url, init });
			const response = responses[responseIndex++];
			if (!response) throw new Error(`Unexpected request ${url}`);
			return response;
		},
	};
}

function normalizedHeaders(init: RequestInit): Record<string, string> {
	return Object.fromEntries(new Headers(init.headers).entries());
}

function requireFormData(init: RequestInit): FormData {
	if (!(init.body instanceof FormData)) throw new Error("Expected multipart request body");
	return init.body;
}

function requireFile(value: string | File | null): File {
	if (!(value instanceof File)) throw new Error("Expected multipart file field");
	return value;
}

function deferred<T>(): {
	readonly promise: Promise<T>;
	readonly resolve: (value: T | PromiseLike<T>) => void;
} {
	let resolvePromise: (value: T | PromiseLike<T>) => void = () => {
		throw new Error("Deferred promise was not initialized");
	};
	const promise = new Promise<T>(resolve => {
		resolvePromise = resolve;
	});
	return { promise, resolve: resolvePromise };
}

describe("provider-native file clients", () => {
	test("OpenAI uses the vision multipart contract and authenticated file deletion", async () => {
		const bytes = new Uint8Array([0, 1, 2, 255]);
		const signal = new AbortController().signal;
		const wire = scriptedFetch([
			Response.json({ id: "file/id 1", bytes: bytes.byteLength, status: "processed" }),
			Response.json({ id: "file/id 1", deleted: true }),
		]);
		const client = createOpenAIFileClient(openAIModel, "openai-secret", wire.fetch);
		if (!client) throw new Error("Expected the official OpenAI model to support native files");

		const handle = await client.upload(
			{
				bytes,
				mimeType: "image/png",
				filename: "screenshots\\frame.png",
				signal,
			},
			UPLOAD_TICKET,
		);

		expect(wire.requests).toHaveLength(1);
		const upload = wire.requests[0];
		expect(upload.url).toBe("https://api.openai.com/v1/files");
		// The ticket's send step follows redirects itself, one hop per call (`followingRedirects`).
		expect(Object.keys(upload.init).sort()).toEqual(["body", "headers", "method", "redirect", "signal"]);
		expect(upload.init.redirect).toBe("manual");
		expect(upload.init.method).toBe("POST");
		expect(upload.init.signal).toBe(signal);
		expect(normalizedHeaders(upload.init)).toEqual({ authorization: "Bearer openai-secret" });
		const form = requireFormData(upload.init);
		expect(form.get("purpose")).toBe("vision");
		const file = requireFile(form.get("file"));
		expect(file.name).toBe("frame.png");
		expect(file.type).toBe("image/png");
		expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
		expect(handle).toEqual({
			provider: "openai",
			id: "file/id 1",
			mimeType: "image/png",
			bytes: 4,
			delete: {
				method: "DELETE",
				url: "https://api.openai.com/v1/files/file%2Fid%201",
				headers: { Authorization: "Bearer openai-secret" },
			},
		});

		await client.delete(handle, UPLOAD_TICKET);
		expect(wire.requests).toHaveLength(2);
		const deletion = wire.requests[1];
		expect(deletion).toEqual({
			url: "https://api.openai.com/v1/files/file%2Fid%201",
			init: { method: "DELETE", headers: { Authorization: "Bearer openai-secret" }, redirect: "manual" },
		});
	});

	test("Anthropic uses its beta multipart headers, response metadata, and delete endpoint", async () => {
		const expiresAt = "2026-08-22T12:30:00.000Z";
		const bytes = new Uint8Array([9, 8, 7]);
		const signal = new AbortController().signal;
		const wire = scriptedFetch([
			Response.json({
				id: "file_123/odd",
				mime_type: "image/webp",
				size_bytes: 31,
				expires_at: expiresAt,
			}),
			new Response(null, { status: 204 }),
		]);
		const client = createAnthropicFileClient(anthropicModel, "anthropic-secret", wire.fetch);
		if (!client) throw new Error("Expected the official Anthropic model to support native files");

		const handle = await client.upload(
			{ bytes, mimeType: "image/png", filename: "capture.png", signal },
			UPLOAD_TICKET,
		);

		expect(wire.requests).toHaveLength(1);
		const upload = wire.requests[0];
		expect(upload.url).toBe("https://api.anthropic.com/v1/files");
		expect(Object.keys(upload.init).sort()).toEqual(["body", "headers", "method", "redirect", "signal"]);
		expect(upload.init.redirect).toBe("manual");
		expect(upload.init.method).toBe("POST");
		expect(upload.init.signal).toBe(signal);
		expect(normalizedHeaders(upload.init)).toEqual({
			"anthropic-beta": "files-api-2025-04-14",
			"anthropic-version": "2023-06-01",
			"x-api-key": "anthropic-secret",
		});
		const file = requireFile(requireFormData(upload.init).get("file"));
		expect(file.name).toBe("capture.png");
		expect(file.type).toBe("image/png");
		expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
		expect(handle).toEqual({
			provider: "anthropic",
			id: "file_123/odd",
			mimeType: "image/webp",
			bytes: 31,
			expiresAt: Date.parse(expiresAt),
			delete: {
				method: "DELETE",
				url: "https://api.anthropic.com/v1/files/file_123%2Fodd",
				headers: {
					"x-api-key": "anthropic-secret",
					"anthropic-version": "2023-06-01",
					"anthropic-beta": "files-api-2025-04-14",
				},
			},
		});

		await client.delete(handle, UPLOAD_TICKET);
		expect(wire.requests).toHaveLength(2);
		const deletion = wire.requests[1];
		expect(deletion.url).toBe("https://api.anthropic.com/v1/files/file_123%2Fodd");
		expect(Object.keys(deletion.init).sort()).toEqual(["headers", "method", "redirect"]);
		expect(deletion.init.method).toBe("DELETE");
		expect(normalizedHeaders(deletion.init)).toEqual({
			"anthropic-beta": "files-api-2025-04-14",
			"anthropic-version": "2023-06-01",
			"x-api-key": "anthropic-secret",
		});
	});

	test("Gemini performs resumable start, byte finalize, and resource deletion on distinct wires", async () => {
		const bytes = new Uint8Array([4, 5, 6, 7, 8]);
		const signal = new AbortController().signal;
		const expirationTime = "2026-08-23T00:00:00.000Z";
		const uploadUrl = "https://upload.example.test/session/abc?upload-token=opaque";
		const wire = scriptedFetch([
			new Response(null, { status: 200, headers: { "X-Goog-Upload-URL": uploadUrl } }),
			Response.json({
				file: {
					name: "files/gemini-1",
					uri: "https://generativelanguage.googleapis.com/v1beta/files/gemini-1",
					mimeType: "image/png",
					expirationTime,
					state: "ACTIVE",
				},
			}),
			new Response(null, { status: 204 }),
		]);
		const client = createGeminiProviderFileClient(geminiModel, "gemini-secret", wire.fetch);
		if (!client) throw new Error("Expected the official Gemini model to support native files");

		const handle = await client.upload(
			{ bytes, mimeType: "image/png", filename: "frame.png", signal },
			UPLOAD_TICKET,
		);

		expect(wire.requests).toHaveLength(2);
		const start = wire.requests[0];
		expect(start.url).toBe("https://generativelanguage.googleapis.com/upload/v1beta/files");
		expect(Object.keys(start.init).sort()).toEqual(["body", "headers", "method", "redirect", "signal"]);
		expect(start.init.redirect).toBe("manual");
		expect(start.init.method).toBe("POST");
		expect(start.init.signal).toBe(signal);
		expect(normalizedHeaders(start.init)).toEqual({
			"content-type": "application/json",
			"x-goog-api-key": "gemini-secret",
			"x-goog-upload-command": "start",
			"x-goog-upload-header-content-length": "5",
			"x-goog-upload-header-content-type": "image/png",
			"x-goog-upload-protocol": "resumable",
		});
		expect(start.init.body).toBe(JSON.stringify({ file: { display_name: "frame.png" } }));

		const finalize = wire.requests[1];
		expect(finalize.url).toBe(uploadUrl);
		expect(Object.keys(finalize.init).sort()).toEqual(["body", "headers", "method", "redirect", "signal"]);
		expect(finalize.init.redirect).toBe("manual");
		expect(finalize.init.method).toBe("POST");
		expect(finalize.init.signal).toBe(signal);
		expect(normalizedHeaders(finalize.init)).toEqual({
			"content-length": "5",
			"x-goog-upload-command": "upload, finalize",
			"x-goog-upload-offset": "0",
		});
		expect(finalize.init.body).toEqual(bytes);
		expect(handle).toEqual({
			provider: "google",
			id: "files/gemini-1",
			uri: "https://generativelanguage.googleapis.com/v1beta/files/gemini-1",
			mimeType: "image/png",
			bytes: 5,
			expiresAt: Date.parse(expirationTime),
			delete: {
				method: "DELETE",
				url: "https://generativelanguage.googleapis.com/v1beta/files/gemini-1",
				headers: { "x-goog-api-key": "gemini-secret" },
			},
		});

		await client.delete(handle, UPLOAD_TICKET);
		expect(wire.requests).toHaveLength(3);
		expect(wire.requests[2]).toEqual({
			url: "https://generativelanguage.googleapis.com/v1beta/files/gemini-1",
			init: { method: "DELETE", headers: { "x-goog-api-key": "gemini-secret" }, redirect: "manual" },
		});
	});

	test("all clients reject compatible-looking non-official endpoints before network access", () => {
		let requestCount = 0;
		const forbiddenFetch: FetchImpl = async () => {
			requestCount++;
			throw new Error("A rejected model must not reach the network");
		};

		expect(
			createOpenAIFileClient({ ...openAIModel, baseUrl: "https://openrouter.ai/api/v1" }, "secret", forbiddenFetch),
		).toBeNull();
		expect(
			createAnthropicFileClient(
				{ ...anthropicModel, baseUrl: "https://anthropic-proxy.example.test" },
				"secret",
				forbiddenFetch,
			),
		).toBeNull();
		expect(
			createGeminiProviderFileClient(
				{ ...geminiModel, baseUrl: "https://vertex.example.test/v1beta" },
				"secret",
				forbiddenFetch,
			),
		).toBeNull();
		expect(requestCount).toBe(0);
	});
});

describe("ProviderFileCache", () => {
	test("persists sanitized handles by account and drops only the account whose handle expires", async () => {
		using tempDir = TempDir.createSync("@omp-provider-file-cache-");
		const indexPath = tempDir.join("provider-files.json");
		const bytes = new Uint8Array([1, 3, 3, 7]);
		const contentHash = hashProviderFileContent(bytes);
		let now = 1_000;
		const cache = new ProviderFileCache(indexPath, { saveDebounceMs: 60_000, now: () => now });
		cache.set("openai", "account-a-secret", contentHash, {
			provider: "openai",
			id: "account-a-file",
			mimeType: "image/png",
			bytes: bytes.byteLength,
			expiresAt: 2_000,
			delete: {
				method: "DELETE",
				url: "https://api.openai.com/v1/files/account-a-file",
				headers: { Authorization: "Bearer account-a-secret", "x-safe": "retained" },
			},
		});
		cache.set("openai", "account-b-secret", contentHash, {
			provider: "openai",
			id: "account-b-file",
			mimeType: "image/png",
			bytes: bytes.byteLength,
			delete: {
				method: "DELETE",
				url: "https://api.openai.com/v1/files/account-b-file",
				headers: { Authorization: "Bearer account-b-secret", "x-safe": "retained" },
			},
		});
		cache.save();

		const persisted = await Bun.file(indexPath).text();
		expect(persisted).not.toContain("account-a-secret");
		expect(persisted).not.toContain("account-b-secret");
		now = 1_500;
		const restored = new ProviderFileCache(indexPath, { saveDebounceMs: 60_000, now: () => now });
		expect(restored.get("openai", "account-a-secret", contentHash)?.id).toBe("account-a-file");
		expect(restored.get("openai", "account-b-secret", contentHash)?.id).toBe("account-b-file");
		expect(restored.get("openai", "another-account", contentHash)).toBeUndefined();
		expect(restored.get("openai", "account-a-secret", contentHash)?.delete.headers).toEqual({
			"x-safe": "retained",
		});

		now = 2_000;
		expect(restored.get("openai", "account-a-secret", contentHash)).toBeUndefined();
		expect(restored.get("openai", "account-b-secret", contentHash)?.id).toBe("account-b-file");
		expect(restored.status()).toMatchObject({
			entries: 1,
			bytes: 4,
			providers: { openai: 1, anthropic: 0, google: 0 },
			dirty: true,
		});
		restored.save();
		const reloaded = new ProviderFileCache(indexPath, { saveDebounceMs: 60_000, now: () => now });
		expect(reloaded.get("openai", "account-a-secret", contentHash)).toBeUndefined();
		expect(reloaded.get("openai", "account-b-secret", contentHash)?.id).toBe("account-b-file");
	});
});

describe("ProviderFileManager", () => {
	function contextWithRepeatedImage(): Context {
		return {
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "first" },
						{ type: "image", data: "AQID", mimeType: "image/png" },
					],
					timestamp: 1,
				},
				{
					role: "developer",
					content: [{ type: "image", data: "AQID", mimeType: "image/png" }],
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "screenshot",
					content: [{ type: "image", data: "AQID", mimeType: "image/png" }],
					isError: false,
					timestamp: 3,
				},
			],
		};
	}

	test("deduplicates concurrent uploads, decorates every image-bearing input transiently, and reuses the cache", async () => {
		using tempDir = TempDir.createSync("@omp-provider-file-manager-");
		const cache = new ProviderFileCache(tempDir.join("provider-files.json"), { saveDebounceMs: 60_000 });
		const started = deferred<void>();
		const release = deferred<void>();
		let uploadCount = 0;
		const client: ProviderFileClient = {
			provider: "openai",
			async upload(request): Promise<ProviderFileHandle> {
				uploadCount++;
				expect(request.bytes).toEqual(new Uint8Array([1, 2, 3]));
				expect(request.mimeType).toBe("image/png");
				started.resolve(undefined);
				await release.promise;
				return {
					provider: "openai",
					id: `uploaded-${uploadCount}`,
					mimeType: request.mimeType,
					bytes: request.bytes.byteLength,
					delete: { method: "DELETE", url: `https://api.openai.com/v1/files/uploaded-${uploadCount}` },
				};
			},
			async delete(): Promise<void> {},
		};
		const factory: ProviderFileClientFactory = model => (model.provider === "openai" ? client : null);
		const manager = new ProviderFileManager(cache, async () => "account-a", [factory]);
		const original = contextWithRepeatedImage();

		const firstDecoration = manager.decorateContext(original, openAIModel, UPLOAD_TICKET);
		const secondDecoration = manager.decorateContext(original, openAIModel, UPLOAD_TICKET);
		await started.promise;
		expect(uploadCount).toBe(1);
		release.resolve(undefined);
		const [first, second] = await Promise.all([firstDecoration, secondDecoration]);

		expect(first).toEqual({
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "first" },
						{
							type: "image",
							data: "AQID",
							mimeType: "image/png",
							providerFile: { provider: "openai", id: "uploaded-1" },
						},
					],
					timestamp: 1,
				},
				{
					role: "developer",
					content: [
						{
							type: "image",
							data: "AQID",
							mimeType: "image/png",
							providerFile: { provider: "openai", id: "uploaded-1" },
						},
					],
					timestamp: 2,
				},
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "screenshot",
					content: [
						{
							type: "image",
							data: "AQID",
							mimeType: "image/png",
							providerFile: { provider: "openai", id: "uploaded-1" },
						},
					],
					isError: false,
					timestamp: 3,
				},
			],
		});
		expect(second).toEqual(first);
		expect(original).toEqual(contextWithRepeatedImage());
		expect(await manager.decorateContext(original, openAIModel, UPLOAD_TICKET)).toEqual(first);
		expect(uploadCount).toBe(1);
		expect(manager.status()).toMatchObject({
			entries: 1,
			bytes: 3,
			providers: { openai: 1, anthropic: 0, google: 0 },
		});
		manager.save();
		expect(manager.status().dirty).toBe(false);
		expect(manager.deleteAll()).toHaveLength(1);
		expect(manager.status()).toMatchObject({
			entries: 0,
			bytes: 0,
			providers: { openai: 0, anthropic: 0, google: 0 },
			dirty: true,
		});
		manager.save();
	});

	test("replaces a mismatched reference, leaves unsupported models inline, and invalidates rejected handles", async () => {
		using tempDir = TempDir.createSync("@omp-provider-file-manager-invalidation-");
		const cache = new ProviderFileCache(tempDir.join("provider-files.json"), { saveDebounceMs: 60_000 });
		let uploadCount = 0;
		const deleted: string[] = [];
		const client: ProviderFileClient = {
			provider: "openai",
			async upload(request): Promise<ProviderFileHandle> {
				uploadCount++;
				return {
					provider: "openai",
					id: `fresh-${uploadCount}`,
					mimeType: request.mimeType,
					bytes: request.bytes.byteLength,
					delete: { method: "DELETE", url: `https://api.openai.com/v1/files/fresh-${uploadCount}` },
				};
			},
			async delete(handle): Promise<void> {
				if (handle.id) deleted.push(handle.id);
			},
		};
		const factory: ProviderFileClientFactory = model => (model.provider === "openai" ? client : null);
		const manager = new ProviderFileManager(cache, async () => "account-a", [factory]);
		const context: Context = {
			messages: [
				{
					role: "user",
					content: [
						{
							type: "image",
							data: "AQID",
							mimeType: "image/png",
							providerFile: {
								provider: "google",
								uri: "https://generativelanguage.googleapis.com/v1beta/files/stale",
							},
						},
					],
					timestamp: 1,
				},
			],
		};

		const decorated = await manager.decorateContext(context, openAIModel, UPLOAD_TICKET);
		expect(decorated.messages).toEqual([
			{
				role: "user",
				content: [
					{
						type: "image",
						data: "AQID",
						mimeType: "image/png",
						providerFile: { provider: "openai", id: "fresh-1" },
					},
				],
				timestamp: 1,
			},
		]);

		const unsupported = await manager.decorateContext(context, unsupportedModel, UPLOAD_TICKET);
		expect(unsupported).toBe(context);
		expect(unsupported).toEqual(context);
		expect(uploadCount).toBe(1);

		await manager.invalidateContext(decorated, openAIModel);
		expect(manager.status().entries).toBe(0);
		const redecorated = await manager.decorateContext(context, openAIModel, UPLOAD_TICKET);
		expect(redecorated.messages).toEqual([
			{
				role: "user",
				content: [
					{
						type: "image",
						data: "AQID",
						mimeType: "image/png",
						providerFile: { provider: "openai", id: "fresh-2" },
					},
				],
				timestamp: 1,
			},
		]);
		expect(uploadCount).toBe(2);
		expect(deleted).toEqual([]);
		manager.save();
	});
});

describe("provider file uploads under the model request's ticket", () => {
	function imageContext(): Context {
		return {
			messages: [
				{
					role: "user",
					content: [{ type: "image", data: "AQID", mimeType: "image/png" }],
					timestamp: 1,
				},
			],
		};
	}

	const uploadedContext: Context = {
		messages: [
			{
				role: "user",
				content: [
					{
						type: "image",
						data: "AQID",
						mimeType: "image/png",
						providerFile: { provider: "openai", id: "file-1" },
					},
				],
				timestamp: 1,
			},
		],
	};

	/** A manager whose OpenAI client sends through `fetch`, the wire these rows watch. */
	function openAIManager(tempDir: TempDir, fetch: FetchImpl): ProviderFileManager {
		const cache = new ProviderFileCache(tempDir.join("provider-files.json"), { saveDebounceMs: 60_000 });
		return new ProviderFileManager(cache, async () => "account-a", [
			(model, credential) => createOpenAIFileClient(model, credential, fetch),
		]);
	}

	function uploadResponse(): Response {
		return Response.json({ id: "file-1", bytes: 3, status: "processed" });
	}

	test("a refused ticket uploads nothing and the images fall back; the next request uploads under its own ticket", async () => {
		using tempDir = TempDir.createSync("@omp-provider-file-ticket-refused-");
		const wire = scriptedFetch([uploadResponse()]);
		const manager = openAIManager(tempDir, wire.fetch);
		const refused = new SessionSender(() => {
			throw new StaleRequestError("stale", "ephemeral");
		}).issue("ephemeral", BINDING);
		const context = imageContext();

		expect(await manager.decorateContext(context, openAIModel, refused)).toBe(context);
		expect(refusalOf(refused)).toBeInstanceOf(StaleRequestError);
		expect(wire.requests).toHaveLength(0);
		expect(manager.status().entries).toBe(0);

		// The refusal cached nothing: the same manager and wire upload for the next request, under its ticket.
		expect(await manager.decorateContext(context, openAIModel, admittedTicket())).toEqual(uploadedContext);
		expect(wire.requests.map(request => `${request.init.method} ${request.url}`)).toEqual([
			"POST https://api.openai.com/v1/files",
		]);
		expect(manager.status().entries).toBe(1);
		manager.save();
	});

	test("a request with no ticket uploads nothing and keeps its images inline", async () => {
		using tempDir = TempDir.createSync("@omp-provider-file-ticket-missing-");
		const wire = scriptedFetch([uploadResponse()]);
		const manager = openAIManager(tempDir, wire.fetch);
		const service = new ImageUrlService(tempDir.path(), [], {
			daemon: false,
			providerFiles: manager,
			providerFilePosition: 0,
		});
		const context = imageContext();

		expect(await service.decorateContext(context, openAIModel, undefined)).toBe(context);
		expect(await manager.decorateContext(context, openAIModel, undefined)).toBe(context);
		expect(wire.requests).toHaveLength(0);
		expect(manager.status().entries).toBe(0);

		// The same service uploads once the request carries a ticket.
		expect(await service.decorateContext(context, openAIModel, admittedTicket())).toEqual(uploadedContext);
		expect(wire.requests).toHaveLength(1);
		manager.save();
	});

	async function expectOneUpload(ticket: () => SendTicket): Promise<void> {
		using tempDir = TempDir.createSync("@omp-provider-file-ticket-admitted-");
		const wire = scriptedFetch([uploadResponse()]);
		const manager = openAIManager(tempDir, wire.fetch);
		const service = new ImageUrlService(tempDir.path(), [], {
			daemon: false,
			providerFiles: manager,
			providerFilePosition: 0,
		});

		expect(await service.decorateContext(imageContext(), openAIModel, ticket())).toEqual(uploadedContext);
		// The next request reuses the cached handle: the wire scripts one response, so a second upload would fail.
		expect(await service.decorateContext(imageContext(), openAIModel, ticket())).toEqual(uploadedContext);
		expect(wire.requests.map(request => `${request.init.method} ${request.url}`)).toEqual([
			"POST https://api.openai.com/v1/files",
		]);
		manager.save();
	}

	test("an admitted request ticket uploads once through the image service", async () => {
		await expectOneUpload(admittedTicket);
	});

	test("a no-conversation ticket uploads once through the image service", async () => {
		// Any census key's ticket passes the send point's check; the key names no request of this file.
		await expectOneUpload(() => noConversation("provider-files-purge"));
	});
});

/**
 * Several caches saving one index at once, each in a worker thread of this process, as subagent
 * sessions on worker threads do, or each in a process of its own. Nothing is mocked: the
 * writers start together and each saves the index `rounds` times.
 */
describe("ProviderFileCache writers of one index", () => {
	const providerFileTypes = path.join(import.meta.dir, "../src/blob-broker/provider-file-types.ts");
	// Each save syncs the index to disk (writeFileAtomicallySync), which a loaded disk makes slow.
	const rounds = 100;
	const writerBody = `const { ProviderFileCache, hashProviderFileContent } = await import(${JSON.stringify(providerFileTypes)});
const run = (indexPath, id, rounds) => {
	const cache = new ProviderFileCache(indexPath, { saveDebounceMs: 60_000 });
	const contentHash = hashProviderFileContent(new Uint8Array([id]));
	const errors = [];
	for (let round = 0; round < rounds; round++) {
		cache.set("openai", "account-" + id, contentHash, {
			provider: "openai",
			id: "file-" + id + "-" + round,
			mimeType: "image/png",
			bytes: 1,
			delete: { method: "DELETE", url: "https://api.openai.com/v1/files/file-" + id, headers: {} },
		});
		try {
			cache.save();
		} catch (error) {
			errors.push(String(error?.code ?? error));
		}
	}
	return errors;
};
`;

	/**
	 * Whether the index after the writers parses and holds only entries the writers set. How many
	 * it holds is not checked: a cache that loads the index after the other writer's first save
	 * keeps that writer's entry as well.
	 */
	async function readIndex(indexPath: string): Promise<{ parses: boolean; ids: boolean }> {
		let parsed: unknown;
		try {
			parsed = JSON.parse(await Bun.file(indexPath).text());
		} catch {
			return { parses: false, ids: false };
		}
		const entries = parsed && typeof parsed === "object" && "entries" in parsed ? parsed.entries : undefined;
		const ids = Array.isArray(entries) ? entries.map(entry => entry?.handle?.id) : [];
		return {
			parses: true,
			ids: ids.length > 0 && ids.every(id => typeof id === "string" && /^file-[12]-\d+$/.test(id)),
		};
	}

	test("two worker threads of one process saving one index never share a temporary file", async () => {
		using tempDir = TempDir.createSync("@omp-provider-file-cache-threads-");
		const indexPath = tempDir.join("provider-files.json");
		const script = tempDir.join("writer.ts");
		// Both threads wait at a shared barrier, then save at once.
		await Bun.write(
			script,
			`import { parentPort, workerData } from "node:worker_threads";
${writerBody}
const { indexPath, id, rounds, barrier } = workerData;
const arrived = new Int32Array(barrier);
Atomics.add(arrived, 0, 1);
while (Atomics.load(arrived, 0) < 2) Atomics.wait(arrived, 0, Atomics.load(arrived, 0), 1);
parentPort.postMessage(run(indexPath, id, rounds));
`,
		);
		const barrier = new SharedArrayBuffer(4);
		const errors = await Promise.all(
			[1, 2].map(id => {
				const worker = new Worker(script, { workerData: { indexPath, id, rounds, barrier } });
				const { promise, resolve, reject } = Promise.withResolvers<string[]>();
				worker.once("message", resolve);
				worker.once("error", reject);
				worker.once("exit", code => reject(new Error(`writer ${id} exited with ${code} before its result`)));
				return promise.finally(() => worker.terminate());
			}),
		);

		expect(errors.flat()).toEqual([]);
		expect(await readIndex(indexPath)).toEqual({ parses: true, ids: true });
	}, 120_000);

	test("two processes saving one index never share a temporary file (control for the harness)", async () => {
		using tempDir = TempDir.createSync("@omp-provider-file-cache-processes-");
		const indexPath = tempDir.join("provider-files.json");
		const script = tempDir.join("writer.ts");
		// Each process says it is ready (a file of its own), and both save once the test makes
		// the `go` file.
		await Bun.write(
			script,
			`${writerBody}
import * as fs from "node:fs";
const [indexPath, id, rounds, dir] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4]), process.argv[5]];
fs.writeFileSync(dir + "/ready-" + id, "");
while (!fs.existsSync(dir + "/go")) Bun.sleepSync(1);
console.log(JSON.stringify(run(indexPath, id, rounds)));
`,
		);
		const children = [1, 2].map(id =>
			Bun.spawn([process.execPath, script, indexPath, String(id), String(rounds), tempDir.path()], {
				stdout: "pipe",
				stderr: "inherit",
			}),
		);
		const ready = () => [1, 2].every(id => fs.existsSync(tempDir.join(`ready-${id}`)));
		// Another process's readiness has no event this process can await: poll the files it
		// writes. The poll only waits; no verdict depends on its timing.
		while (!ready()) await Bun.sleep(5);
		await Bun.write(tempDir.join("go"), "");
		const errors = await Promise.all(
			children.map(async child => {
				const [text, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
				expect(exitCode).toBe(0);
				return JSON.parse(text.trim()) as string[];
			}),
		);

		expect(errors.flat()).toEqual([]);
		expect(await readIndex(indexPath)).toEqual({ parses: true, ids: true });
	}, 120_000);
});
