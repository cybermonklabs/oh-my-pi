import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionSender } from "@oh-my-pi/pi-coding-agent/session/provider-send";
import { type SessionRequestTicket, StaleRequestError } from "@oh-my-pi/pi-coding-agent/session/session-request-census";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { handleTwitter, readX } from "@oh-my-pi/pi-coding-agent/web/scrapers/twitter";
import { searchAnthropic } from "@oh-my-pi/pi-coding-agent/web/search/providers/anthropic";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { searchXAI } from "@oh-my-pi/pi-coding-agent/web/search/providers/xai";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { withOfficialVendorEndpoints } from "../helpers/anthropic-endpoint";
import { asGlobalFetch } from "../helpers/fetch-mock";

// These requests are built by hand and go out through the send point's `ticketedFetch`: a ticket its sender refuses
// must fail the call with the refusal before the fetch is called, and the request's own no-conversation ticket must
// let it go out once.

withOfficialVendorEndpoints();

const authStorages: AuthStorage[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	for (const authStorage of authStorages.splice(0)) authStorage.close();
});

/** A request-builder ticket whose session refuses it at the send, as after a transition committed. */
function refusedTicket(): SessionRequestTicket {
	const sender = new SessionSender(() => {
		throw new StaleRequestError("The conversation moved after this request was built (test refusal).", "ephemeral");
	});
	return sender.issue("ephemeral", { staleMarks: 0, generation: 0, leafId: null, branchVersion: 0 });
}

/** A fetch that answers every call with `body` as JSON and counts the calls. */
function recordingFetch(body: Record<string, unknown>): { fetch: FetchImpl; calls: string[] } {
	const calls: string[] = [];
	const fetch: FetchImpl = async input => {
		calls.push(input instanceof Request ? input.url : String(input));
		return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
	};
	return { fetch, calls };
}

function anthropicParams(fetch: FetchImpl): SearchParams {
	const authStorage = createInMemoryAuthStorage();
	authStorages.push(authStorage);
	authStorage.keys.setRuntime("anthropic", "test-anthropic-key");
	const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
	const model = buildModel({
		id: "claude-haiku-4-5",
		name: "Ticketed Anthropic Search",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://anthropic-ticketed.example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 16_384,
	});
	return { query: "ticketed search", systemPrompt: "Use web search.", authStorage, modelRegistry, model, fetch };
}

function xaiParams(fetch: FetchImpl): SearchParams {
	const authStorage = createInMemoryAuthStorage();
	authStorages.push(authStorage);
	authStorage.keys.setRuntime("xai", "test-xai-key");
	const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
	const model = buildModel({
		id: "grok-ticketed-grounding",
		name: "Ticketed xAI Search",
		api: "openai-responses",
		provider: "xai",
		baseUrl: "https://xai-ticketed.example.test/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 16_384,
	});
	return { query: "ticketed search", systemPrompt: "Use web search.", authStorage, modelRegistry, model, fetch };
}

async function xaiRegistry(): Promise<ModelRegistry> {
	const settings = await Settings.init({ inMemory: true });
	cfgRetryFallbackChains.set(settings, { web: [] });
	const authStorage = createInMemoryAuthStorage();
	authStorages.push(authStorage);
	authStorage.keys.setRuntime("xai", "test-xai-key");
	return new ModelRegistry(authStorage, undefined, { settings });
}

const ANTHROPIC_REPLY = {
	id: "msg_ticketed",
	model: "claude-haiku-4-5",
	content: [],
	usage: { input_tokens: 1, output_tokens: 2 },
};

const XAI_REPLY = { id: "resp-ticketed", model: "grok-ticketed-grounding", output_text: "Ticketed answer." };

describe("anthropic web search through the send point", () => {
	it("sends nothing when its ticket is refused", async () => {
		const recorder = recordingFetch(ANTHROPIC_REPLY);

		const search = searchAnthropic(anthropicParams(recorder.fetch), refusedTicket());

		await expect(search).rejects.toBeInstanceOf(StaleRequestError);
		expect(recorder.calls).toEqual([]);
	});

	it("sends once with its no-conversation ticket", async () => {
		const recorder = recordingFetch(ANTHROPIC_REPLY);

		await searchAnthropic(anthropicParams(recorder.fetch));

		expect(recorder.calls).toHaveLength(1);
		expect(recorder.calls[0]).toStartWith("https://anthropic-ticketed.example.test/v1/messages");
	});
});

describe("xAI web search through the send point", () => {
	it("sends nothing when its ticket is refused", async () => {
		const recorder = recordingFetch(XAI_REPLY);

		const search = searchXAI(xaiParams(recorder.fetch), refusedTicket());

		await expect(search).rejects.toBeInstanceOf(StaleRequestError);
		expect(recorder.calls).toEqual([]);
	});

	it("sends once with its no-conversation ticket", async () => {
		const recorder = recordingFetch(XAI_REPLY);

		const response = await searchXAI(xaiParams(recorder.fetch));

		expect(recorder.calls).toHaveLength(1);
		expect(response.answer).toBe("Ticketed answer.");
	});
});

describe("X reader through the send point", () => {
	it("sends nothing when its ticket is refused", async () => {
		const modelRegistry = await xaiRegistry();
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(asGlobalFetch(async () => Response.json({ output_text: "## Post\nhello" })));

		const read = readX("https://x.com/jack/status/20", 10, undefined, modelRegistry, refusedTicket());

		await expect(read).rejects.toBeInstanceOf(StaleRequestError);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("sends once with its no-conversation ticket", async () => {
		const modelRegistry = await xaiRegistry();
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(asGlobalFetch(async () => Response.json({ output_text: "## Post\nhello" })));

		const result = await handleTwitter("https://x.com/jack/status/20", 10, undefined, null, modelRegistry);

		expect(result?.method).toBe("x-search");
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});
});
