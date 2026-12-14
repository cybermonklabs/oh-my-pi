import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Api, type Context, type Model, withAuth } from "@oh-my-pi/pi-ai";
import {
	bindSendCredential,
	type CredentialPatchBuilder,
	createSendCredentialSource,
	isCredentialFailure,
	preparedFetch,
} from "@oh-my-pi/pi-utils";
import {
	hashProviderFileCredential,
	ProviderFileCache,
	type ProviderFileClient,
} from "@oh-my-pi/pi-coding-agent/blob-broker/provider-file-types";
import {
	anthropicFileCredential,
	createAnthropicFileClient,
} from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files-anthropic";
import {
	createGeminiProviderFileClient,
	geminiFileCredential,
} from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files-gemini";
import {
	createOpenAIFileClient,
	openAIFileCredential,
} from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files-openai";
import { ProviderFileManager } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files";
import { providerFileCachePath } from "@oh-my-pi/pi-coding-agent/blob-broker/service";
import type { FetchImpl } from "@oh-my-pi/pi-coding-agent/blob-broker/uploader-runtime";
import { runImagesCommand } from "@oh-my-pi/pi-coding-agent/cli/images-cli";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { clearConfigValueCache } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type FakeClocks, type KeySource, keySource, sentHeaders, useFakeClocks } from "./helpers/command-key";

interface FileBranch {
	name: string;
	provider: "openai" | "anthropic" | "google";
	api: Api;
	baseUrl: string;
	oauth?: boolean;
	create: (model: Model, credential: string, fetchImpl: FetchImpl) => ProviderFileClient | null;
	credential: CredentialPatchBuilder;
}

const branches: readonly FileBranch[] = [
	{
		name: "OpenAI",
		provider: "openai",
		api: "openai-responses",
		baseUrl: "https://api.openai.com/v1",
		create: createOpenAIFileClient,
		credential: openAIFileCredential,
	},
	{
		name: "Anthropic API key",
		provider: "anthropic",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
		create: createAnthropicFileClient,
		credential: anthropicFileCredential,
	},
	{
		name: "Anthropic OAuth",
		provider: "anthropic",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
		oauth: true,
		create: createAnthropicFileClient,
		credential: anthropicFileCredential,
	},
	{
		name: "Gemini",
		provider: "google",
		api: "google-generative-ai",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		create: createGeminiProviderFileClient,
		credential: geminiFileCredential,
	},
];

const images: Context = {
	messages: [
		{
			role: "user",
			content: [
				{
					type: "image",
					mimeType: "image/png",
					data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
				},
				{
					type: "image",
					mimeType: "image/png",
					data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
				},
			],
			timestamp: 0,
		},
	],
};

interface Wire {
	fetch: FetchImpl;
	auth: Record<string, string>[];
	finalize: Record<string, string>[];
}

describe("command keys for provider-native files", () => {
	let dir: string;
	let storage: AuthStorage;
	let source: KeySource;
	let clocks: FakeClocks;
	let registry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-provider-files-"));
		storage = await AuthStorage.create(":memory:");
		clocks = useFakeClocks();
		source = keySource(dir, "file-source");
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		vi.restoreAllMocks();
		clearConfigValueCache();
		storage.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	function token(branch: FileBranch, n: number): string {
		return branch.oauth ? ["sk", "ant", "oat01", source.token(n)].join("-") : source.token(n);
	}

	async function configured(branch: FileBranch, limited = true): Promise<Model> {
		source.emit(token(branch, 1));
		const modelsPath = path.join(dir, "models.yml");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					[branch.provider]: {
						api: branch.api,
						baseUrl: branch.baseUrl,
						apiKey: `!${source.command}`,
						...(limited ? { apiKeyMaxAgeSeconds: 2 } : {}),
						models: [{ id: "file-model", name: "File model", input: ["text", "image"] }],
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath);
		const model = registry.find(branch.provider, "file-model");
		if (!model) throw new Error("Expected a configured image model");
		return model;
	}

	function expire(branch: FileBranch, n: number): void {
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
		source.emit(token(branch, n));
	}

	function expectedAuth(branch: FileBranch, credential: string): Record<string, string> {
		if (branch.provider === "openai" || branch.oauth) return { authorization: `Bearer ${credential}` };
		if (branch.provider === "google") return { "x-goog-api-key": credential };
		return { "x-api-key": credential };
	}

	function wire(branch: FileBranch): Wire {
		const auth: Record<string, string>[] = [];
		const finalize: Record<string, string>[] = [];
		let uploads = 0;
		return {
			auth,
			finalize,
			fetch: async (input, init) => {
				const headers = sentHeaders(input, init);
				if (headers.get("x-goog-upload-command") === "upload, finalize") {
					finalize.push(Object.fromEntries(headers));
					return Response.json({
						file: {
							name: `files/upload-${uploads}`,
							uri: `https://generativelanguage.googleapis.com/v1beta/files/upload-${uploads}`,
							mimeType: "image/png",
							expirationTime: new Date(clocks.wallMs + 86_400_000).toISOString(),
							state: "ACTIVE",
						},
					});
				}
				const authFields: Record<string, string> = {};
				for (const name of ["authorization", "x-api-key", "x-goog-api-key"]) {
					const value = headers.get(name);
					if (value !== null) authFields[name] = value;
				}
				auth.push(authFields);
				expire(branch, auth.length + 1);
				if (init?.method === "DELETE") return new Response(null, { status: 204 });
				uploads++;
				if (branch.provider === "google") {
					return new Response(null, {
						headers: { "X-Goog-Upload-URL": `https://upload.example/session/${uploads}` },
					});
				}
				return Response.json(
					branch.provider === "openai"
						? { id: `upload-${uploads}`, bytes: 1, status: "processed" }
						: { id: `upload-${uploads}`, size_bytes: 1, mime_type: "image/png" },
				);
			},
		};
	}

	async function sdkContext(model: Model, backend: Wire): Promise<{ context: Context; settings: Settings }> {
		// Flush the SDK-owned cache without waiting for its unrelated disk debounce.
		const set = ProviderFileCache.prototype.set;
		vi.spyOn(ProviderFileCache.prototype, "set").mockImplementation(function (this: ProviderFileCache, ...args) {
			set.call(this, ...args);
			this.save();
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(backend.fetch, { preconnect: globalThis.fetch.preconnect }),
		);
		const settings = Settings.isolated({
			"images.urls.enabled": true,
			"images.urls.backends": ["provider-files"],
			"compaction.enabled": false,
		});
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			sessionManager: SessionManager.inMemory(dir),
			authStorage: storage,
			modelRegistry: registry,
			settings,
			model,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			workspaceTree: { rootPath: dir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			taskDepth: 1,
			agentId: "SubAgent",
			toolNames: [],
		});
		sessions.push(session);
		return { context: await session.agent.buildSideRequestContext(images.messages), settings };
	}

	for (const branch of branches) {
		test(`${branch.name}: registry -> SDK -> manager resolves each image upload after 3 s`, async () => {
			const model = await configured(branch);
			const backend = wire(branch);
			const { context, settings } = await sdkContext(model, backend);
			expect(backend.auth).toEqual([expectedAuth(branch, token(branch, 1)), expectedAuth(branch, token(branch, 2))]);
			const providers: (string | undefined)[] = [];
			for (const message of context.messages) {
				if (!Array.isArray(message.content)) continue;
				for (const block of message.content) {
					if (block.type === "image") providers.push(block.providerFile?.provider);
				}
			}
			expect(providers).toEqual([branch.provider, branch.provider]);
			const cachePath = providerFileCachePath(settings, dir);
			const cache = new ProviderFileCache(cachePath);
			const entries = [...cache.entries()].sort((a, b) => (a.handle.id ?? "").localeCompare(b.handle.id ?? ""));
			// One call's uploads share the admitted credential's cache scope, though the later upload carried a newer key.
			expect(entries.map(entry => entry.credentialHash)).toEqual([
				hashProviderFileCredential(token(branch, 1)),
				hashProviderFileCredential(token(branch, 1)),
			]);
			const persisted = await Bun.file(cachePath).text();
			for (const n of [1, 2]) expect(persisted).not.toContain(token(branch, n));
			if (branch.provider === "google") expect(backend.finalize).toHaveLength(2);
			for (const headers of backend.finalize) {
				expect(headers).not.toHaveProperty("x-goog-api-key");
				expect(headers).not.toHaveProperty("authorization");
			}
		});

		test(`${branch.name}: one live client refreshes uploads and deletion after 3 s`, async () => {
			const model = await configured(branch);
			const backend = wire(branch);
			const client = await withAuth(registry.resolver(model), async (apiKey, rereadApiKey) =>
				branch.create(
					model,
					apiKey,
					bindSendCredential(
						preparedFetch(backend.fetch),
						createSendCredentialSource({ admitted: apiKey, reread: rereadApiKey }),
						branch.credential,
					),
				),
			);
			if (!client) throw new Error("Expected an official file client");
			const first = await client.upload({ bytes: new Uint8Array([1]), mimeType: "image/png" });
			await client.upload({ bytes: new Uint8Array([2]), mimeType: "image/png" });
			await client.delete(first);
			expect(backend.auth).toEqual([1, 2, 3].map(n => expectedAuth(branch, token(branch, n))));
			if (branch.provider === "google") expect(backend.finalize).toHaveLength(2);
			for (const headers of backend.finalize) {
				expect(headers).not.toHaveProperty("x-goog-api-key");
				expect(headers).not.toHaveProperty("authorization");
			}
		});
	}

	test("without an age setting, multiple SDK uploads keep the cached command output", async () => {
		const branch = branches[0];
		const model = await configured(branch, false);
		const backend = wire(branch);
		await sdkContext(model, backend);
		expect(backend.auth).toEqual([expectedAuth(branch, token(branch, 1)), expectedAuth(branch, token(branch, 1))]);
		expect(source.runs()).toBe(1);
	});

	test("a runtime key wins over a configured age-limited command for every SDK upload", async () => {
		const branch = branches[0];
		const model = await configured(branch);
		const runtime = `runtime-${source.token(1)}`;
		storage.keys.setRuntime(branch.provider, runtime);
		const backend = wire(branch);
		await sdkContext(model, backend);
		expect(backend.auth).toEqual([expectedAuth(branch, runtime), expectedAuth(branch, runtime)]);
		expect(source.runs()).toBe(0);
	});

	/** The image providers of `context`'s blocks, in order; `undefined` for a block left inline. */
	function blockProviders(context: Context): (string | undefined)[] {
		const providers: (string | undefined)[] = [];
		for (const message of context.messages) {
			if (!Array.isArray(message.content)) continue;
			for (const block of message.content) {
				if (block.type === "image") providers.push(block.providerFile?.provider);
			}
		}
		return providers;
	}

	/** A manager over `fetchImpl` whose credential admits key 1 and rereads with `reread`. */
	function manager(branch: FileBranch, reread: () => Promise<{ apiKey: string }>, fetchImpl: FetchImpl) {
		return new ProviderFileManager(
			new ProviderFileCache(path.join(dir, "manager-files.json"), { saveDebounceMs: 60_000 }),
			async () => ({ apiKey: token(branch, 1), rereadApiKey: reread }),
			undefined,
			fetchImpl,
		);
	}

	test("a credential failure in a concurrent upload's preparation rejects decoration instead of falling back to the next image backend", async () => {
		const branch = branches[0];
		const model = await configured(branch);
		const uploads: (string | null)[] = [];
		let rereads = 0;
		const failure = await manager(
			branch,
			async () => {
				rereads++;
				throw new Error("key command timed out");
			},
			async (input, init) => {
				uploads.push(sentHeaders(input, init).get("authorization"));
				return Response.json({ id: `upload-${uploads.length}`, bytes: 1, status: "processed" });
			},
		)
			.decorateContext(images, model)
			.catch((error: unknown) => error);
		expect(isCredentialFailure(failure)).toBe(true);
		expect((failure as Error).message).toContain("key command timed out");
		// One upload took the first-send claim; the other resolved, and its reread failed.
		expect(uploads).toEqual([`Bearer ${token(branch, 1)}`]);
		expect(rereads).toBe(1);
	});

	test("an unmarked failure of a concurrent upload still leaves that image to the next image backend", async () => {
		const branch = branches[0];
		const model = await configured(branch);
		const uploads: (string | null)[] = [];
		const decorated = await manager(
			branch,
			async () => ({ apiKey: token(branch, 2) }),
			async (input, init) => {
				uploads.push(sentHeaders(input, init).get("authorization"));
				if (uploads.length === 2) throw new TypeError("fetch failed");
				return Response.json({ id: `upload-${uploads.length}`, bytes: 1, status: "processed" });
			},
		).decorateContext(images, model);
		expect(uploads).toEqual([`Bearer ${token(branch, 1)}`, `Bearer ${token(branch, 2)}`]);
		expect(blockProviders(decorated).sort()).toEqual([branch.provider, undefined]);
	});

	test("purge resolves each entry and skips an old credential hash after the first deletion takes 3 s", async () => {
		const branch = branches[0];
		await configured(branch);
		const cachePath = path.join(dir, "purge-files.json");
		const cache = new ProviderFileCache(cachePath, { saveDebounceMs: 60_000 });
		for (const [index, hash] of ["a", "b"].entries()) {
			cache.set("openai", token(branch, 1), hash.repeat(64), {
				provider: "openai",
				id: `file-${index}`,
				mimeType: "image/png",
				bytes: 1,
				delete: { method: "DELETE", url: `https://api.openai.com/v1/files/file-${index}` },
			});
		}
		cache.save();
		const backend = wire(branch);
		const result = await runImagesCommand(
			{ action: "purge", flags: { apply: true, all: true, dir } },
			{
				loadSettings: async () => Settings.isolated(),
				resolveConfig: () => ({
					enabled: true,
					orderedBackends: ["provider-files"],
					configs: [],
					providerFileCachePath: cachePath,
					savingsJournalPath: path.join(dir, "savings.jsonl"),
				}),
				openAuthStorage: async () => storage,
				queryPurge: async () => ({
					applied: true,
					purgedBlobs: 0,
					reclaimedBytes: 0,
					publications: [],
					remoteDeletes: [],
					attempted: 0,
					deleted: 0,
					errors: [],
				}),
				fetch: backend.fetch,
				writeStdout: () => {},
				writeStderr: () => {},
			},
		);
		expect(backend.auth).toEqual([expectedAuth(branch, token(branch, 1))]);
		expect(result).toMatchObject({ providerFiles: { selected: 2, deleted: 1, skippedAuth: 1 } });
		expect(new ProviderFileCache(cachePath).entries().map(entry => entry.handle.id)).toEqual(["file-1"]);
	});
});
