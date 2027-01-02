import { describe, expect, it } from "bun:test";
import { completeSimple, runInModelCallScope, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

/**
 * A request with no session id of its own (a one-shot: hint compression, a job caption, an image question) is made
 * for a session. Its session headers name that owner, so a gateway records it under the session that asked, while
 * provider state keyed by the request's own id (cache keepalives, thread ids) stays apart from the session's.
 */

function model<TApi extends Api>(api: TApi, provider: string, baseUrl: string): Model<TApi> {
	return buildModel({
		provider,
		id: "proxy-model",
		name: "proxy-model",
		api,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 8192,
	});
}

const litellm = () => model("openai-completions", "litellm", "https://litellm.example/v1");
const proxyAnthropic = () => model("anthropic-messages", "proxy", "https://proxy.example");
const proxyOpenAI = () => model("openai-completions", "proxy", "https://proxy.example/v1");
const openai = () => model("openai-completions", "openai", "https://api.openai.com/v1");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const unauthorized = () =>
	new Response(JSON.stringify({ error: { type: "authentication_error", message: "Unauthorized" } }), {
		status: 401,
		headers: { "Content-Type": "application/json" },
	});

/** Sends one request and returns the headers it carried; the 401 ends it before any stream is read. */
async function sentHeaders(target: Model<Api>, options: Omit<SimpleStreamOptions, "fetch"> = {}): Promise<Headers> {
	const seen: Headers[] = [];
	const fetch: FetchImpl = async (input, init) => {
		seen.push(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)));
		return unauthorized();
	};
	await completeSimple(
		target,
		{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
		{ apiKey: "key", ...options, fetch },
	);
	expect(seen.length).toBeGreaterThan(0);
	return seen[0]!;
}

const owner = (id: string) => ({ ownerSessionId: () => id });

describe("session headers of a request made for another session", () => {
	it("names the model-call scope's session on a request with no session id of its own", async () => {
		await runInModelCallScope(owner("owner-1"), async () => {
			expect((await sentHeaders(litellm())).get("x-litellm-session-id")).toBe("owner-1");
			expect((await sentHeaders(proxyAnthropic())).get("x-claude-code-session-id")).toBe("owner-1");
			expect((await sentHeaders(proxyOpenAI())).get("x-session-id")).toBe("owner-1");
		});
	});

	it("keeps the request's own id for provider identity while routing under the owner", async () => {
		const headers = await runInModelCallScope(owner("owner-1"), () => sentHeaders(openai()));
		expect(headers.get("session-id")).toBe("owner-1");
		expect(headers.get("thread-id")).toMatch(UUID);
		expect(headers.get("x-client-request-id")).toBe(headers.get("thread-id"));
	});

	it("names an explicit owner over the scope's, and the innermost scope's over an outer one", async () => {
		await runInModelCallScope(owner("parent"), async () => {
			expect((await sentHeaders(litellm(), { ownerSessionId: "explicit" })).get("x-litellm-session-id")).toBe(
				"explicit",
			);
			const nested = await runInModelCallScope(owner("subagent"), () => sentHeaders(litellm()));
			expect(nested.get("x-litellm-session-id")).toBe("subagent");
		});
	});

	it("names the owner with prompt caching disabled: it attributes the request, it is no cache route", async () => {
		const headers = await sentHeaders(proxyAnthropic(), { ownerSessionId: "owner-1", cacheRetention: "none" });
		expect(headers.get("x-claude-code-session-id")).toBe("owner-1");
	});

	it("leaves a request that has its own session id, and one made outside every session, as they were", async () => {
		await runInModelCallScope(owner("owner-1"), async () => {
			expect((await sentHeaders(litellm(), { sessionId: "conversation" })).get("x-litellm-session-id")).toBe(
				"conversation",
			);
		});
		expect((await sentHeaders(litellm())).get("x-litellm-session-id")).toMatch(UUID);
	});

	it("names the owner over a request's own routing id, which keeps provider identity", async () => {
		// A step summary keeps caption traffic out of the conversation's provider state under an id of its own.
		const own = { sessionId: "owner-1-step-summary", ownerSessionId: "owner-1" };
		expect((await sentHeaders(litellm(), own)).get("x-litellm-session-id")).toBe("owner-1");
		expect((await sentHeaders(proxyAnthropic(), own)).get("x-claude-code-session-id")).toBe("owner-1");
		const headers = await sentHeaders(openai(), own);
		expect(headers.get("session-id")).toBe("owner-1");
		expect(headers.get("thread-id")).toBe("owner-1-step-summary");
	});

	it("routes a side request by the cache it reads while the host's session header names the owner", async () => {
		const side = { sessionId: "owner-1:side:1", parentSessionId: "cache-route", ownerSessionId: "owner-1" };
		expect((await sentHeaders(proxyOpenAI(), side)).get("x-session-id")).toBe("cache-route");
		expect((await sentHeaders(litellm(), side)).get("x-litellm-session-id")).toBe("owner-1");
	});
});
