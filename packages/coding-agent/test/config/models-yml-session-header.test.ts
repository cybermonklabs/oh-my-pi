import { describe, expect, test } from "bun:test";
import { completeSimple } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const SESSION_HEADER = "x-litellm-session-id";
const SESSION_ID = "019f0000-0000-7000-8000-00000000beef";

// The shape of a LiteLLM gateway route for Gemini over Chat Completions: provider-level compat
// plus a model-level compat block that mergeCompat has to keep alongside it.
function gatewayModelsYml(providerCompatLines: string[]): string {
	return [
		"providers:",
		"  google:",
		"    baseUrl: https://gateway.example/v1",
		"    apiKey: gateway-key",
		"    compat:",
		"      streamFirstEventTimeoutMs: 90000",
		...providerCompatLines.map(line => `      ${line}`),
		"    models:",
		"      - id: gemini-4-neon",
		"        name: Gemini 4 Neon",
		"        api: openai-completions",
		"        reasoning: true",
		"        input: [text]",
		"        contextWindow: 1048576",
		"        maxTokens: 65536",
		"        compat:",
		"          reasoningEffortMap: {xhigh: high, max: high}",
		"          streamIdleTimeoutMs: 300000",
		"",
	].join("\n");
}

function chatSse(): Response {
	const chunk = (delta: unknown, finishReason: string | null) =>
		JSON.stringify({
			id: "x",
			object: "chat.completion.chunk",
			created: 0,
			choices: [{ index: 0, delta, finish_reason: finishReason }],
		});
	return new Response(`data: ${chunk({ content: "ok" }, null)}\n\ndata: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

async function sessionHeaderSent(modelsYml: string): Promise<string | null> {
	await using temp = await TempDir.create();
	const modelsPath = temp.join("models.yml");
	await Bun.write(modelsPath, modelsYml);
	const authStorage = createInMemoryAuthStorage();
	try {
		const registry = new ModelRegistry(authStorage, modelsPath, { settings: Settings.isolated() });
		expect(registry.getError()).toBeUndefined();
		const model = registry.find("google", "gemini-4-neon");
		if (!model) throw new Error("google/gemini-4-neon from models.yml is missing from the registry");
		const sent: Headers[] = [];
		const fetchMock = async (_input: string | URL | Request, init?: RequestInit) => {
			sent.push(new Headers(init?.headers));
			return chatSse();
		};
		const response = await completeSimple(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{ apiKey: "gateway-key", sessionId: SESSION_ID, fetch: fetchMock as typeof fetch },
		);
		expect(response.stopReason).toBe("stop");
		expect(sent).toHaveLength(1);
		return sent[0].get(SESSION_HEADER);
	} finally {
		authStorage.close();
	}
}

describe("models.yml compat.sessionHeader on a Chat Completions gateway route", () => {
	// LiteLLM files a request under the session named by x-litellm-session-id; a Gemini call that
	// sent none landed in the spend log and the trace under a per-call fallback id instead of its
	// omp session.
	test("sends the omp session id under the configured header", async () => {
		expect(await sessionHeaderSent(gatewayModelsYml([`sessionHeader: ${SESSION_HEADER}`]))).toBe(SESSION_ID);
	});

	// A host that did not ask for it would receive the omp session id.
	test("sends no session header when the provider declares none", async () => {
		expect(await sessionHeaderSent(gatewayModelsYml([]))).toBeNull();
	});
});
