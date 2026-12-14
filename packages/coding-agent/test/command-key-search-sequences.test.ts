import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import { searchTinyFish } from "../src/web/search/providers/tinyfish";
import { searchZai } from "../src/web/search/providers/zai";
import {
	type FakeClocks,
	type KeySource,
	keySource,
	sentCredential,
	sentHeaders,
	useFakeClocks,
} from "./helpers/command-key";

describe("command keys across search sequences", () => {
	let dir: string;
	let clocks: FakeClocks;
	let storage: AuthStorage;
	let registry: ModelRegistry | undefined;
	let source: KeySource;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-search-sequences-"));
		clocks = useFakeClocks();
		storage = await AuthStorage.create(":memory:");
		source = keySource(dir);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearConfigValueCache();
		registry = undefined;
		storage.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	async function configure(provider: string, limited = true, apiKey = `!${source.command}`): Promise<void> {
		const modelsPath = path.join(dir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					[provider]: {
						api: "openai-completions",
						baseUrl: "https://provider.example/v1",
						apiKey,
						...(limited ? { apiKeyMaxAgeSeconds: 2 } : {}),
						models: [{ id: "search-key", name: "Search key" }],
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath);
	}

	function expire(): void {
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
		source.emit(source.token(2));
	}

	for (const mode of ["limited", "unlimited", "runtime", "static"] as const) {
		test(`TinyFish ${mode} keys preserve pagination, deduplication and the result limit`, async () => {
			const literal = ["fixed", "search", "key"].join("-");
			await configure("tinyfish", mode !== "unlimited", mode === "static" ? literal : undefined);
			if (mode === "runtime") storage.keys.setRuntime("tinyfish", literal);
			const model = registry?.find("web", "tinyfish");
			if (!model || !registry) throw new Error("Expected TinyFish search model");
			const requests: { key: string; page: string | null; count: string | null }[] = [];
			const fetch: FetchImpl = async (input, init) => {
				const url = new URL(input instanceof Request ? input.url : input);
				requests.push({
					key: sentCredential(input, init),
					page: url.searchParams.get("page"),
					count: url.searchParams.get("num_results"),
				});
				const offset = requests.length === 1 ? 0 : 9;
				const results = Array.from({ length: 10 }, (_, index) => ({
					title: `Result ${offset + index}`,
					url: `https://example.com/result-${offset + index}`,
					snippet: `Snippet ${offset + index}`,
				}));
				if (requests.length === 1) expire();
				return Response.json({ results });
			};
			const result = await searchTinyFish({
				query: "search sequences",
				limit: 12,
				authStorage: storage,
				model,
				modelRegistry: registry,
				systemPrompt: "",
				fetch,
			});
			const first = mode === "runtime" || mode === "static" ? literal : source.token(1);
			expect(requests).toEqual([
				{ key: first, page: "0", count: "10" },
				{ key: mode === "limited" ? source.token(2) : first, page: "1", count: "10" },
			]);
			expect(result.sources.map(item => item.url)).toEqual(
				Array.from({ length: 12 }, (_, index) => `https://example.com/result-${index}`),
			);
			expect(source.runs()).toBe(mode === "limited" ? 2 : mode === "unlimited" ? 1 : 0);
		});
	}

	for (const row of [
		{ name: "initialize to notification", expireAfter: 1, argumentFailures: 0 },
		{ name: "notification to tools/call", expireAfter: 2, argumentFailures: 0 },
		{ name: "first argument-shape fallback", expireAfter: 3, argumentFailures: 1 },
		{ name: "second argument-shape fallback", expireAfter: 6, argumentFailures: 2 },
	] as const) {
		test(`Z.AI ${row.name} sends the newly resolved key without changing its MCP session or payload`, async () => {
			await configure("zai");
			const requests: { key: string; session: string | null; body: Record<string, unknown> }[] = [];
			let calls = 0;
			let sessions = 0;
			const fetch: FetchImpl = async (input, init) => {
				const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
				requests.push({
					key: sentCredential(input, init),
					session: sentHeaders(input, init).get("mcp-session-id"),
					body,
				});
				if (requests.length === row.expireAfter) expire();
				if (body.method === "initialize") {
					sessions++;
					return Response.json(
						{ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {} } },
						{ headers: { "Mcp-Session-Id": `search-session-${sessions}` } },
					);
				}
				if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
				calls++;
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					...(calls <= row.argumentFailures
						? { error: { code: 400, message: "Invalid query argument" } }
						: {
								result: {
									content: [
										{
											type: "text",
											text: JSON.stringify({
												request_id: "search-result",
												search_result: [
													{ title: "Result", link: "https://example.com/zai", content: "Snippet" },
												],
											}),
										},
									],
								},
							}),
				});
			};
			const result = await searchZai({ query: "search sequences", authStorage: storage, fetch, num_results: 1 });
			expect(requests.map(item => item.key)).toEqual(
				Array.from({ length: (row.argumentFailures + 1) * 3 }, (_, index) =>
					source.token(index < row.expireAfter ? 1 : 2),
				),
			);
			const argumentsByAttempt = [
				{ query: "search sequences", count: 1 },
				{ search_query: "search sequences", count: 1 },
				{ search_query: "search sequences", search_engine: "search-prime", count: 1 },
			];
			for (let attempt = 0; attempt <= row.argumentFailures; attempt++) {
				const [initialize, notification, tool] = requests.slice(attempt * 3, attempt * 3 + 3);
				expect(initialize.session).toBeNull();
				expect(initialize.body).toMatchObject({
					jsonrpc: "2.0",
					method: "initialize",
					params: { protocolVersion: "2025-03-26", capabilities: {} },
				});
				expect(notification.session).toBe(`search-session-${attempt + 1}`);
				expect(notification.body).toEqual({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
				expect(tool.session).toBe(`search-session-${attempt + 1}`);
				expect(tool.body).toMatchObject({
					method: "tools/call",
					params: { name: "web_search_prime", arguments: argumentsByAttempt[attempt] },
				});
			}
			expect(result.sources.map(item => item.url)).toEqual(["https://example.com/zai"]);
			expect(result.requestId).toBe("search-result");
			expect(source.runs()).toBe(2);
		});
	}

	for (const mode of ["unlimited", "runtime", "static"] as const) {
		test(`Z.AI ${mode} key does not become a command-backed key between protocol sends`, async () => {
			const literal = ["fixed", "search", "key"].join("-");
			await configure("zai", mode !== "unlimited", mode === "static" ? literal : undefined);
			if (mode === "runtime") storage.keys.setRuntime("zai", literal);
			const sent: string[] = [];
			const fetch: FetchImpl = async (input, init) => {
				sent.push(sentCredential(input, init));
				if (sent.length === 1) expire();
				const body = JSON.parse(String(init?.body)) as { id?: string; method: string };
				return body.method === "notifications/initialized"
					? new Response(null, { status: 202 })
					: Response.json({ jsonrpc: "2.0", id: body.id, result: { search_result: [] } });
			};
			const result = await searchZai({ query: "search controls", authStorage: storage, fetch });
			const key = mode === "unlimited" ? source.token(1) : literal;
			expect(sent).toEqual([key, key, key]);
			expect(result.sources).toEqual([]);
			expect(source.runs()).toBe(mode === "unlimited" ? 1 : 0);
		});
	}
});
