import { afterEach, describe, expect, test, vi } from "bun:test";
import * as http2 from "node:http2";
import {
	bindSendCredential,
	createSendCredentialSource,
	type FetchImpl,
	isCredentialFailure,
	preparedFetch,
	type SendCredentialSource,
} from "@oh-my-pi/pi-utils";
import { fetchAntigravityDiscoveryModels } from "../src/discovery/antigravity";
import { fetchCodexModels } from "../src/discovery/codex";
import { fetchCursorUsableModels } from "../src/discovery/cursor";
import { fetchDevinModels } from "../src/discovery/devin";
import { fetchFactoryDroidModels } from "../src/discovery/factory-droid";
import { fetchGeminiModels } from "../src/discovery/gemini";
import { fetchGeminiCliQuotaModels } from "../src/discovery/gemini-cli";
import {
	discoverGitLabDuoWorkflowNamespace,
	discoverGitLabDuoWorkflowRuntimeNamespace,
} from "../src/discovery/gitlab-duo-workflow";
import { fetchOpenAICompatibleModels } from "../src/discovery/openai-compatible";
import { fetchTypeSafeModels } from "../src/discovery/typesafe";
import { ollamaCloudModelManagerOptions } from "../src/provider-models/ollama";
import {
	deepinfraModelManagerOptions,
	fetchLmStudioNativeModelMetadata,
	fireworksModelManagerOptions,
	githubCopilotModelManagerOptions,
	litellmModelManagerOptions,
	umansModelManagerOptions,
} from "../src/provider-models/openai-compat";

const KEY = ["discovery", "key", "1"].join("-");

/** A source whose reread fails as a key command does when it times out. */
function failingSource(): SendCredentialSource {
	const source = createSendCredentialSource({
		admitted: KEY,
		reread: async () => {
			throw new Error("key command timed out");
		},
	});
	if (!source) throw new Error("Expected a source");
	return source;
}

/** A failing source whose first-send claim an earlier send of the call took, so the next send resolves. */
async function claimedFailingSource(): Promise<SendCredentialSource> {
	const source = failingSource();
	await bindSendCredential(
		preparedFetch(async () => new Response(null, { status: 204 })),
		source,
		() => ({}),
	)("https://claim.example/");
	return source;
}

/** A claimed source whose first reread fails and every later one succeeds. */
async function claimedFailOnceSource(): Promise<SendCredentialSource> {
	let rereads = 0;
	const source = createSendCredentialSource({
		admitted: KEY,
		reread: async () => {
			rereads += 1;
			if (rereads === 1) throw new Error("key command timed out");
			return { apiKey: KEY };
		},
	});
	if (!source) throw new Error("Expected a source");
	await bindSendCredential(
		preparedFetch(async () => new Response(null, { status: 204 })),
		source,
		() => ({}),
	)("https://claim.example/");
	return source;
}

/** A fetch that rejects as a transport failure does, counting its calls. */
function brokenFetch(): FetchImpl & { calls: number } {
	const fetch = Object.assign(
		async () => {
			fetch.calls += 1;
			throw new TypeError("fetch failed");
		},
		{ calls: 0 },
	);
	return fetch;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error("Expected a rejection");
		},
		error => error,
	);
}

describe("catalog discovery credential preparation failures", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("Gemini: a credential failure on a later page propagates; a transport rejection still returns null", async () => {
		let pages = 0;
		const marked = await rejection(
			fetchGeminiModels({
				apiKey: KEY,
				sendCredential: failingSource(),
				fetch: async () => {
					pages += 1;
					return Response.json({ models: [], nextPageToken: "next" });
				},
			}),
		);
		expect(isCredentialFailure(marked)).toBe(true);
		expect(pages).toBe(1);
		expect(await fetchGeminiModels({ apiKey: KEY, fetch: brokenFetch() })).toBeNull();
	});

	test("Cursor: a credential failure propagates with no HTTP/2 attempt; a transport rejection takes HTTP/2", async () => {
		const connect = vi.spyOn(http2, "connect");
		const transport = brokenFetch();
		vi.spyOn(globalThis, "fetch").mockImplementation(Object.assign(transport, { preconnect: fetch.preconnect }));
		const options = { apiKey: KEY, baseUrl: "http://127.0.0.1:9", timeoutMs: 500 };
		let rereads = 0;
		const source = createSendCredentialSource({
			admitted: KEY,
			reread: async () => {
				rereads += 1;
				throw new Error("key command timed out");
			},
		});
		await bindSendCredential(
			preparedFetch(async () => new Response(null, { status: 204 })),
			source,
			() => ({}),
		)("https://claim.example/");
		const marked = await rejection(fetchCursorUsableModels({ ...options, sendCredential: source }));
		expect(isCredentialFailure(marked)).toBe(true);
		// One resolution per RPC: an HTTP/2 retry would resolve each again.
		expect(rereads).toBe(3);
		expect(transport.calls).toBe(0);
		expect(connect).not.toHaveBeenCalled();
		expect(await fetchCursorUsableModels(options)).toBeNull();
		expect(connect).toHaveBeenCalled();
	});

	const valueRows: Array<{
		name: string;
		run: (sendCredential: SendCredentialSource | undefined, fetch: FetchImpl) => Promise<unknown>;
		unmarked: unknown;
		/**
		 * Which reread fails: "later" leaves the first send of the call as built and fails the next;
		 * "once" fails only the first reread, so a catch that swallows it would let a later send succeed.
		 */
		failure?: "later" | "once";
	}> = [
		{
			name: "OpenAI-compatible list",
			run: (sendCredential, fetch) =>
				fetchOpenAICompatibleModels({
					api: "openai-completions",
					provider: "groq",
					baseUrl: "https://catalog.example/v1",
					apiKey: KEY,
					sendCredential,
					fetch,
				}),
			unmarked: null,
		},
		{
			name: "TypeSafe roster",
			run: (sendCredential, fetch) => fetchTypeSafeModels({ apiKey: KEY, sendCredential, fetch }),
			unmarked: null,
		},
		{
			name: "Devin model configs",
			run: (sendCredential, fetch) => fetchDevinModels({ apiKey: KEY, sendCredential, fetch }),
			unmarked: null,
		},
		{
			name: "Gemini CLI project lookup",
			run: (sendCredential, fetcher) =>
				fetchGeminiCliQuotaModels({ token: KEY, sendCredential, fetcher: fetcher as typeof fetch }),
			unmarked: null,
		},
		{
			name: "Gemini CLI quota",
			run: (sendCredential, fetcher) =>
				fetchGeminiCliQuotaModels({
					token: KEY,
					projectId: "project",
					sendCredential,
					fetcher: fetcher as typeof fetch,
				}),
			unmarked: null,
		},
		{
			name: "Antigravity endpoint loop",
			run: (sendCredential, fetcher) =>
				fetchAntigravityDiscoveryModels({ token: KEY, userAgent: "fixture", sendCredential, fetcher }),
			unmarked: null,
		},
		{
			name: "Codex endpoint loop",
			run: (sendCredential, fetchFn) => fetchCodexModels({ accessToken: KEY, sendCredential, fetchFn }),
			unmarked: null,
		},
		{
			name: "Ollama Cloud show metadata",
			run: async (sendCredential, fetch) => {
				let tags = 0;
				const tagsThenFetch: FetchImpl = async (input, init) => {
					if (String(input).endsWith("/api/tags") && tags++ === 0)
						return Response.json({ models: [{ name: "fixture-model" }] });
					return fetch(input, init);
				};
				const models = await ollamaCloudModelManagerOptions({
					apiKey: KEY,
					sendCredential,
					fetch: tagsThenFetch,
				}).fetchDynamicModels!();
				return models?.map(model => model.id);
			},
			unmarked: ["fixture-model"],
			failure: "later",
		},
		{
			name: "Factory feature flags",
			run: (sendCredential, fetch) => fetchFactoryDroidModels({ apiKey: KEY, sendCredential, fetch }),
			unmarked: null,
		},
		{
			name: "DeepInfra list",
			run: (sendCredential, fetch) =>
				deepinfraModelManagerOptions({ apiKey: KEY, sendCredential, fetch }).fetchDynamicModels!(),
			unmarked: null,
		},
		{
			name: "Fireworks control-plane pages",
			run: (sendCredential, fetch) =>
				fireworksModelManagerOptions({ apiKey: KEY, sendCredential, fetch }).fetchDynamicModels!(),
			unmarked: null,
		},
		{
			name: "LM Studio native metadata",
			run: async (sendCredential, fetch) => {
				const metadata = await fetchLmStudioNativeModelMetadata("http://127.0.0.1:1234/v1", fetch, {
					apiKey: KEY,
					sendCredential,
				});
				return metadata && [...metadata.keys()];
			},
			unmarked: null,
		},
		{
			name: "LiteLLM rich endpoint pages",
			run: async (sendCredential, fetch) => {
				let listed = 0;
				const listThenFetch: FetchImpl = async (input, init) => {
					if (new URL(String(input)).pathname.endsWith("/v1/models") && listed++ === 0)
						return Response.json({ data: [{ id: "fixture-model" }] });
					return fetch(input, init);
				};
				const models = await litellmModelManagerOptions({
					apiKey: KEY,
					baseUrl: "http://127.0.0.1:4000/v1",
					sendCredential,
					fetch: listThenFetch,
				}).fetchDynamicModels!();
				return models?.map(model => model.id);
			},
			unmarked: ["fixture-model"],
			failure: "later",
		},
		{
			name: "Copilot personal endpoint lookup",
			run: async (sendCredential, fetch) => {
				const models = await githubCopilotModelManagerOptions({ apiKey: KEY, sendCredential, fetch })
					.fetchDynamicModels!();
				return models?.map(model => model.id);
			},
			unmarked: undefined,
			failure: "once",
		},
	];

	for (const row of valueRows) {
		test(`${row.name}: a credential failure fails discovery; a transport rejection keeps today's value`, async () => {
			const transport = brokenFetch();
			const source =
				row.failure === "later"
					? failingSource()
					: row.failure === "once"
						? await claimedFailOnceSource()
						: await claimedFailingSource();
			const marked = await rejection(row.run(source, transport));
			expect(isCredentialFailure(marked)).toBe(true);
			expect(await row.run(undefined, brokenFetch())).toEqual(row.unmarked);
		});
	}

	test("Factory: a credential failure of the optional settings request fails discovery; its transport rejection is suppressed", async () => {
		const answer: FetchImpl = async input =>
			String(input).endsWith("/api/feature-flags") ? Response.json({ flags: {} }) : Response.json({});
		const marked = await rejection(
			fetchFactoryDroidModels({ apiKey: KEY, sendCredential: failingSource(), fetch: answer }),
		);
		expect(isCredentialFailure(marked)).toBe(true);
		const models = await fetchFactoryDroidModels({
			apiKey: KEY,
			fetch: async (input, init) =>
				String(input).endsWith("/api/feature-flags") ? answer(input, init) : brokenFetch()(input, init),
		});
		expect(models).not.toBeNull();
	});

	test("Umans: a credential failure is rethrown unchanged; a transport rejection is still wrapped", async () => {
		const run = (sendCredential: SendCredentialSource | undefined) =>
			umansModelManagerOptions({ apiKey: KEY, sendCredential, fetch: brokenFetch() }).fetchDynamicModels!();
		const marked = await rejection(run(await claimedFailingSource()));
		expect((marked as Error).message).toBe("key command timed out");
		expect(isCredentialFailure(marked)).toBe(true);
		const unmarked = await rejection(run(undefined));
		expect((unmarked as Error).message).toBe("Failed to fetch Umans models info");
	});

	test("Cursor HTTP/2: a credential failure of the fallback request propagates; its transport failure returns null", async () => {
		const transport = brokenFetch();
		vi.spyOn(globalThis, "fetch").mockImplementation(Object.assign(transport, { preconnect: fetch.preconnect }));
		let rereads = 0;
		const source = createSendCredentialSource({
			admitted: KEY,
			reread: async () => {
				rereads += 1;
				if (rereads > 1) throw new Error("key command timed out");
				return { apiKey: KEY };
			},
		});
		await bindSendCredential(
			preparedFetch(async () => new Response(null, { status: 204 })),
			source,
			() => ({}),
		)("https://claim.example/");
		const options = { apiKey: KEY, baseUrl: "http://127.0.0.1:9", timeoutMs: 2_000 };
		const marked = await rejection(fetchCursorUsableModels({ ...options, sendCredential: source }));
		expect(isCredentialFailure(marked)).toBe(true);
		expect(transport.calls).toBe(1);
		expect(await fetchCursorUsableModels(options)).toBeNull();
	});

	const gitLabRows = [
		{ name: "namespace override enrichment", options: { namespaceId: "10" }, runtime: true },
		{ name: "project REST lookup", options: { projectId: "group/project" }, runtime: true },
		{ name: "top-level group pages", options: {}, runtime: true },
		{ name: "GraphQL availability", options: { namespaceId: "10" }, runtime: false },
	] as const;
	for (const row of gitLabRows) {
		test(`GitLab ${row.name}: a credential failure fails discovery before any fallback send`, async () => {
			const transport = brokenFetch();
			const discover = row.runtime ? discoverGitLabDuoWorkflowRuntimeNamespace : discoverGitLabDuoWorkflowNamespace;
			const config = { apiKey: KEY, cwd: "/nonexistent-fixture-dir", ...row.options, fetch: transport };
			const marked = await rejection(discover({ ...config, sendCredential: await claimedFailingSource() }));
			expect(isCredentialFailure(marked)).toBe(true);
			expect(transport.calls).toBe(0);
			const unmarked = await discover(config).then(
				selection => selection.rootNamespaceId,
				(error: Error) => error.message,
			);
			expect(unmarked).toEqual(
				row.runtime && row.name === "namespace override enrichment"
					? "10"
					: expect.stringContaining("Unable to find"),
			);
		});
	}
});
