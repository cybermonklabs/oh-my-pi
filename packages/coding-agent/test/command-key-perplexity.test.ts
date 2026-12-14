import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import { searchPerplexity } from "../src/web/search/providers/perplexity";
import { restoreEnvValue } from "./helpers/settings-test-state";
import {
	type FakeClocks,
	type KeySource,
	keySource,
	okChatCompletionStream,
	sentCredential,
	unauthorizedResponse,
	useFakeClocks,
} from "./helpers/command-key";

function responses(): Response {
	const events = [
		{ type: "response.created", response: { id: "response-search", status: "in_progress", output: [] } },
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { id: "message-search", type: "message", role: "assistant", content: [] },
		},
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "ok" },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: {
				id: "message-search",
				type: "message",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "ok", annotations: [] }],
			},
		},
		{
			type: "response.completed",
			response: {
				id: "response-search",
				status: "completed",
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
				search_results: [{ title: "Result", url: "https://example.com/perplexity" }],
			},
		},
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

function rateLimited(): Response {
	return Response.json(
		{ error: { type: "rate_limit_error", message: "Too many requests" } },
		{ status: 429, headers: { "retry-after": "0" } },
	);
}

describe("Perplexity search keeps its configured command-key source", () => {
	let dir: string;
	let clocks: FakeClocks;
	let storage: AuthStorage;
	// Command-age registrations live only as long as their registries.
	const registries: ModelRegistry[] = [];
	let source: KeySource;
	let savedEnv: Record<string, string | undefined>;
	const envNames = ["PERPLEXITY_COOKIES", "PERPLEXITY_API_KEY", "PI_PERPLEXITY_RESPONSES", "PI_PERPLEXITY_API_MODEL"];

	beforeEach(async () => {
		savedEnv = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
		for (const name of envNames) delete process.env[name];
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-perplexity-"));
		clocks = useFakeClocks();
		storage = await AuthStorage.create(":memory:");
		source = keySource(dir);
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearConfigValueCache();
		registries.length = 0;
		storage.close();
		fs.rmSync(dir, { recursive: true, force: true });
		for (const name of envNames) restoreEnvValue(name, savedEnv[name]);
	});

	async function configure(mode = "limited"): Promise<void> {
		const modelsPath = path.join(dir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					perplexity: {
						api: "openai-completions",
						baseUrl: "https://api.perplexity.ai",
						...(mode === "env"
							? {}
							: { apiKey: mode === "static" ? ["static", "search", "key"].join("-") : `!${source.command}` }),
						...(mode === "unlimited" || mode === "env" ? {} : { apiKeyMaxAgeSeconds: 2 }),
						models: [{ id: "search-key", name: "Search key" }],
					},
				},
			}),
		);
		registries.push(new ModelRegistry(storage, modelsPath));
		if (mode === "runtime") storage.keys.setRuntime("perplexity", ["runtime", "search", "key"].join("-"));
	}

	function expire(): void {
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
		source.emit(source.token(2));
	}

	for (const api of ["Completions", "Responses"] as const) {
		for (const failure of ["transport resend", "401"] as const) {
			test(`${api} ${failure} through search sends output2 after the first request lasts 3 s`, async () => {
				if (api === "Responses") process.env.PI_PERPLEXITY_RESPONSES = "1";
				process.env.PERPLEXITY_API_KEY = ["env", "lower", "priority"].join("-");
				await configure();
				const sent: string[] = [];
				const bodies: Record<string, unknown>[] = [];
				const urls: string[] = [];
				const fetch: FetchImpl = async (input, init) => {
					sent.push(sentCredential(input, init));
					urls.push(String(input instanceof Request ? input.url : input));
					bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
					if (sent.length === 1) {
						expire();
						return failure === "401" ? unauthorizedResponse() : rateLimited();
					}
					return api === "Responses" ? responses() : okChatCompletionStream();
				};
				const result = await searchPerplexity({
					query: "transport site:example.com",
					authStorage: storage,
					fetch,
				});
				expect(sent).toEqual([source.token(1), source.token(2)]);
				expect(urls).toEqual(
					Array(2).fill(
						api === "Responses"
							? "https://api.perplexity.ai/v1/responses"
							: "https://api.perplexity.ai/chat/completions",
					),
				);
				for (const body of bodies) {
					expect(body.search_domain_filter).toEqual(["example.com"]);
					expect(body.web_search_options).toEqual({ search_type: "pro", search_context_size: "high" });
				}
				expect(result.answer).toBe("ok");
				expect(result.authMode).toBe("api_key");
				if (api === "Responses") {
					expect(result.sources.map(item => item.url)).toEqual(["https://example.com/perplexity"]);
				}
				expect(source.runs()).toBe(2);
			});
		}

		test(`${api} returns a second 401 without a third key-bearing request`, async () => {
			if (api === "Responses") process.env.PI_PERPLEXITY_RESPONSES = "1";
			await configure();
			const sent: string[] = [];
			const fetch: FetchImpl = async (input, init) => {
				sent.push(sentCredential(input, init));
				expire();
				return unauthorizedResponse();
			};
			await expect(
				searchPerplexity({ query: "rejected search", authStorage: storage, fetch }),
			).rejects.toMatchObject({ status: 401 });
			expect(sent).toEqual([source.token(1), source.token(2)]);
			expect(source.runs()).toBe(2);
		});

		for (const mode of ["unlimited", "runtime", "static", "env"] as const) {
			test(`${api} ${mode} precedence remains unchanged on a transport resend`, async () => {
				if (api === "Responses") process.env.PI_PERPLEXITY_RESPONSES = "1";
				const envKey = ["env", "search", "key"].join("-");
				process.env.PERPLEXITY_API_KEY = envKey;
				await configure(mode);
				const sent: string[] = [];
				const fetch: FetchImpl = async (input, init) => {
					sent.push(sentCredential(input, init));
					if (sent.length === 1) {
						expire();
						return rateLimited();
					}
					return api === "Responses" ? responses() : okChatCompletionStream();
				};
				const result = await searchPerplexity({ query: "search controls", authStorage: storage, fetch });
				const key =
					mode === "unlimited" ? source.token(1) : mode === "env" ? envKey : [mode, "search", "key"].join("-");
				expect(sent).toEqual([key, key]);
				expect(result.answer).toBe("ok");
				expect(source.runs()).toBe(mode === "unlimited" ? 1 : 0);
			});
		}
	}
});
