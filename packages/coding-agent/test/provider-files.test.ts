import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import {
	type Api,
	AuthStorage,
	type Context,
	type ImageContent,
	type Model,
	type OAuthCredential,
} from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	hashProviderFileContent,
	ProviderFileCache,
	type ProviderFileClient,
	type ProviderFileHandle,
	type ProviderFileUploadRequest,
} from "@oh-my-pi/pi-coding-agent/blob-broker/provider-file-types";
import { resolveProviderFileCredential } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-file-credential";
import { ProviderFileManager } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files";
import { createAnthropicFileClient } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files-anthropic";
import { createGeminiProviderFileClient } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files-gemini";
import { createOpenAIFileClient } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files-openai";
import type { FetchImpl } from "@oh-my-pi/pi-coding-agent/blob-broker/uploader-runtime";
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

describe("resolveProviderFileCredential", () => {
	test("keeps a 1-year Anthropic grant off the Files API but not a regular login", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		try {
			const login = (access: string, email: string, scope: string): OAuthCredential => ({
				type: "oauth",
				access,
				refresh: "",
				expires: Date.now() + 3_600_000,
				accountId: email,
				email,
				orgId: `org-${email}`,
				scope,
			});
			await authStorage.credentials.set("anthropic", [
				login("sk-ant-oat01-regular", "a@example.test", "user:inference user:profile user:file_upload"),
				login("sk-ant-oat01-year", "b@example.test", "user:inference user:profile"),
			]);
			const resolve = (key: string) =>
				resolveProviderFileCredential({ authStorage, getApiKey: async () => key }, anthropicModel);

			expect(await resolve("sk-ant-oat01-regular")).toBe("sk-ant-oat01-regular");
			expect(await resolve("sk-ant-oat01-year")).toBeUndefined();
			// API keys match no stored grant and keep uploading.
			expect(await resolve("sk-ant-api03-key")).toBe("sk-ant-api03-key");
		} finally {
			authStorage.close();
		}
	});
});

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

function expectRequest(
	request: RecordedRequest,
	url: string,
	method: string,
	headers: Record<string, string>,
	signal?: AbortSignal,
) {
	expect(request.url).toBe(url);
	expect(request.init.method).toBe(method);
	expect(Object.fromEntries(new Headers(request.init.headers))).toEqual(headers);
	if (signal) expect(request.init.signal).toBe(signal);
}

const expiresAt = "2026-08-22T12:30:00.000Z";
type MultipartCase = {
	name: string;
	create: (fetch: FetchImpl) => ProviderFileClient | null;
	url: string;
	metadata: object;
	headers: Record<string, string>;
	purpose: string | null;
	expected: Omit<ProviderFileHandle, "delete">;
};

const formCases: MultipartCase[] = [
	{
		name: "OpenAI",
		create: (fetch: FetchImpl) => createOpenAIFileClient(openAIModel, "secret", fetch),
		url: "https://api.openai.com/v1/files",
		metadata: { id: "file/id 1", bytes: 4, status: "processed" },
		headers: { authorization: "Bearer secret" },
		purpose: "vision",
		expected: { provider: "openai", id: "file/id 1", mimeType: "image/png", bytes: 4 },
	},
	{
		name: "Anthropic",
		create: (fetch: FetchImpl) => createAnthropicFileClient(anthropicModel, "secret", fetch),
		url: "https://api.anthropic.com/v1/files",
		metadata: { id: "file/id 1", mime_type: "image/webp", size_bytes: 31, expires_at: expiresAt },
		headers: { "anthropic-beta": "files-api-2025-04-14", "anthropic-version": "2023-06-01", "x-api-key": "secret" },
		purpose: null,
		expected: {
			provider: "anthropic",
			id: "file/id 1",
			mimeType: "image/webp",
			bytes: 31,
			expiresAt: Date.parse(expiresAt),
		},
	},
];

describe("provider-native file clients", () => {
	test.each(formCases)(
		"$name uploads multipart bytes and deletes the encoded file id",
		async ({ create, url, metadata, headers, purpose, expected }) => {
			const bytes = new Uint8Array([0, 1, 2, 255]);
			const signal = new AbortController().signal;
			const wire = scriptedFetch([Response.json(metadata), Response.json({ deleted: true })]);
			const client = create(wire.fetch)!;
			const handle = await client.upload({
				bytes,
				mimeType: "image/png",
				filename: "screenshots\\frame.png",
				signal,
			});
			expect(wire.requests).toHaveLength(1);
			const upload = wire.requests[0];
			expectRequest(upload, url, "POST", headers, signal);
			const form = upload.init.body as FormData;
			expect(form.get("purpose")).toBe(purpose);
			const file = form.get("file") as File;
			expect(file.name).toBe("frame.png");
			expect(file.type).toBe("image/png");
			expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
			const deleteUrl = `${url}/file%2Fid%201`;
			expect(handle).toEqual({
				...expected,
				delete: {
					method: "DELETE",
					url: deleteUrl,
					headers: headers.authorization ? { Authorization: headers.authorization } : headers,
				},
			});
			await client.delete(handle);
			expect(wire.requests).toHaveLength(2);
			expectRequest(wire.requests[1], deleteUrl, "DELETE", headers);
		},
	);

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

		const handle = await client.upload({ bytes, mimeType: "image/png", filename: "frame.png", signal });

		expect(wire.requests).toHaveLength(2);
		const [start, finalize] = wire.requests;
		expectRequest(
			start,
			"https://generativelanguage.googleapis.com/upload/v1beta/files",
			"POST",
			{
				"content-type": "application/json",
				"x-goog-api-key": "gemini-secret",
				"x-goog-upload-command": "start",
				"x-goog-upload-header-content-length": "5",
				"x-goog-upload-header-content-type": "image/png",
				"x-goog-upload-protocol": "resumable",
			},
			signal,
		);
		expect(JSON.parse(String(start.init.body))).toEqual({ file: { display_name: "frame.png" } });
		expectRequest(
			finalize,
			uploadUrl,
			"POST",
			{
				"content-length": "5",
				"x-goog-upload-command": "upload, finalize",
				"x-goog-upload-offset": "0",
			},
			signal,
		);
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

		await client.delete(handle);
		expect(wire.requests).toHaveLength(3);
		expect(wire.requests[2]).toEqual({
			url: "https://generativelanguage.googleapis.com/v1beta/files/gemini-1",
			init: { method: "DELETE", headers: { "x-goog-api-key": "gemini-secret" } },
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
		for (const account of ["a", "b"]) {
			const id = `account-${account}-file`;
			const key = `account-${account}-secret`;
			cache.set("openai", key, contentHash, {
				...fileHandle(id, "image/png", bytes.byteLength),
				...(account === "a" ? { expiresAt: 2_000 } : {}),
				delete: {
					method: "DELETE",
					url: `https://api.openai.com/v1/files/${id}`,
					headers: { Authorization: `Bearer ${key}`, "x-safe": "retained" },
				},
			});
		}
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

function fileHandle(id: string, mimeType: string, bytes: number): ProviderFileHandle {
	return {
		provider: "openai",
		id,
		mimeType,
		bytes,
		delete: { method: "DELETE", url: `https://api.openai.com/v1/files/${id}` },
	};
}

const image: ImageContent = { type: "image", data: "AQID", mimeType: "image/png" };
const userImages = (content: ImageContent): Context => ({
	messages: [{ role: "user", content: [content], timestamp: 1 }],
});
const openAIImage = (id: string): ImageContent => ({ ...image, providerFile: { provider: "openai", id } });

function fileManager(dir: TempDir, beforeUpload?: (request: ProviderFileUploadRequest) => Promise<void>) {
	const cache = new ProviderFileCache(dir.join("provider-files.json"), { saveDebounceMs: 60_000 });
	let uploads = 0;
	const deleted: string[] = [];
	const client: ProviderFileClient = {
		provider: "openai",
		async upload(request) {
			const id = `file-${++uploads}`;
			await beforeUpload?.(request);
			return fileHandle(id, request.mimeType, request.bytes.byteLength);
		},
		async delete(handle) {
			if (handle.id) deleted.push(handle.id);
		},
	};
	const manager = new ProviderFileManager(cache, async () => "account-a", [
		model => (model.provider === "openai" ? client : null),
	]);
	return { manager, deleted, uploads: () => uploads };
}

describe("ProviderFileManager", () => {
	function repeatedImages(block: ImageContent): Context {
		return {
			messages: [
				{ role: "user", content: [{ type: "text", text: "first" }, { ...block }], timestamp: 1 },
				{ role: "developer", content: [{ ...block }], timestamp: 2 },
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "screenshot",
					content: [{ ...block }],
					isError: false,
					timestamp: 3,
				},
			],
		};
	}

	test("deduplicates concurrent uploads, decorates every image transiently, and reuses the cache", async () => {
		using dir = TempDir.createSync("@omp-provider-file-manager-");
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { manager, uploads } = fileManager(dir, async request => {
			expect(request.bytes).toEqual(new Uint8Array([1, 2, 3]));
			expect(request.mimeType).toBe("image/png");
			started.resolve();
			await release.promise;
		});
		const original = repeatedImages(image);
		const firstDecoration = manager.decorateContext(original, openAIModel);
		const secondDecoration = manager.decorateContext(original, openAIModel);
		await started.promise;
		expect(uploads()).toBe(1);
		release.resolve();
		const [first, second] = await Promise.all([firstDecoration, secondDecoration]);
		expect(first).toEqual(repeatedImages(openAIImage("file-1")));
		expect(second).toEqual(first);
		expect(original).toEqual(repeatedImages(image));
		expect(await manager.decorateContext(original, openAIModel)).toEqual(first);
		expect(uploads()).toBe(1);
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

	test("replaces mismatched and rejected handles but leaves unsupported models alone", async () => {
		using dir = TempDir.createSync("@omp-provider-file-invalidation-");
		const { manager, uploads, deleted } = fileManager(dir);
		const context = userImages({
			...image,
			providerFile: { provider: "google", uri: "https://generativelanguage.googleapis.com/v1beta/files/stale" },
		});
		const decorated = await manager.decorateContext(context, openAIModel);
		expect(decorated).toEqual(userImages(openAIImage("file-1")));
		expect(await manager.decorateContext(context, unsupportedModel)).toBe(context);
		expect(uploads()).toBe(1);

		await manager.invalidateContext(decorated, openAIModel);
		expect(manager.status().entries).toBe(0);
		expect(await manager.decorateContext(context, openAIModel)).toEqual(userImages(openAIImage("file-2")));
		expect(uploads()).toBe(2);
		expect(deleted).toEqual([]);
		manager.save();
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
