import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { fetchOpenAICompatibleModels } from "../src/discovery/openai-compatible";
import type { FetchImpl } from "../src/types";
import { listFetch, restoreEnvAfterEach, withTempDir } from "./helpers/ucatalog2";

const discover = (fetch?: FetchImpl, timeoutMs?: number) =>
	fetchOpenAICompatibleModels({
		provider: "custom",
		api: "openai-completions",
		baseUrl: "https://gateway.example/v1",
		fetch,
		timeoutMs,
	});
const tlsOf = (init?: RequestInit) => (init as { tls?: { ca?: string | string[] } } | undefined)?.tls;

describe("OpenAI-compatible discovery", () => {
	it("emits null limits when unknown and arms an abort deadline without signal or timeoutMs", async () => {
		const { fetch, calls } = listFetch([{ id: "some-model", name: "Some Model" }]);
		expect(await discover(fetch)).toMatchObject([{ id: "some-model", contextWindow: null, maxTokens: null }]);
		expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
	});

	it("resolves to null instead of hanging when the endpoint never responds", async () => {
		const stallingFetch: FetchImpl = (_url, init) => {
			const { promise, reject } = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
			return promise;
		};
		expect(await discover(stallingFetch, 50)).toBeNull();
	});
});

describe("OpenAI-compatible discovery slicing", () => {
	afterEach(() => vi.restoreAllMocks());

	it("maps a long model list in slices that return to the event loop", async () => {
		const body = JSON.stringify({ data: Array.from({ length: 2_000 }, (_, index) => ({ id: `model-${index}` })) });
		// Each clock read is 1 ms of work, so a slice ends every ten checks.
		let now = 1_000;
		vi.spyOn(performance, "now").mockImplementation(() => now++);
		// Counts passes through the event loop's check phase while the fetch runs.
		let loopTurns = 0;
		let counting = true;
		const countTurns = () => {
			if (!counting) return;
			loopTurns++;
			setImmediate(countTurns);
		};
		setImmediate(countTurns);
		const models = await fetchOpenAICompatibleModels({
			provider: "custom",
			api: "openai-completions",
			baseUrl: "https://api.example.com/v1",
			fetch: async () => new Response(body, { status: 200, headers: { "Content-Type": "application/json" } }),
		}).finally(() => {
			counting = false;
		});
		expect(models?.length).toBe(2_000);
		// About 200 slices: the event loop went round between them.
		expect(loopTurns).toBeGreaterThan(50);
	});
});

describe("discovery extra-CA fallback fetch", () => {
	const SAMPLE_PEM = "-----BEGIN CERTIFICATE-----\nMIIBkTCCATegAwIBAgIUF/sample=\n-----END CERTIFICATE-----\n";
	const originalFetch = globalThis.fetch;
	restoreEnvAfterEach("NODE_EXTRA_CA_CERTS");
	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	it("carries the NODE_EXTRA_CA_CERTS bundle on the global fallback, never on an injected fetch", async () => {
		await withTempDir(async dir => {
			Bun.env.NODE_EXTRA_CA_CERTS = path.join(dir, "corp.pem");
			await Bun.write(Bun.env.NODE_EXTRA_CA_CERTS, SAMPLE_PEM);
			const global = listFetch([{ id: "some-model" }]);
			globalThis.fetch = global.fetch as typeof globalThis.fetch;
			expect(await discover()).toHaveLength(1);
			expect(tlsOf(global.calls[0]?.init)?.ca).toContain(SAMPLE_PEM);

			const injected = listFetch([{ id: "some-model" }]);
			expect(await discover(injected.fetch)).toHaveLength(1);
			expect(tlsOf(injected.calls[0]?.init)).toBeUndefined();
		});
	});
});
