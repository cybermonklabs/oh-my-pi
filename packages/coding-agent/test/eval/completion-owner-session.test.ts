import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { releaseCompletionHandles, runEvalCompletion } from "@oh-my-pi/pi-coding-agent/eval/completion-bridge";
import { runEvalWait } from "@oh-my-pi/pi-coding-agent/eval/handle-bridge";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

/**
 * `completion()` in eval reaches the gateway under the session that called it, even when its call starts inside
 * another session's model-call scope (the Python bridge serves every session from one server). Fake key, stubbed
 * fetch; the 401 ends each request before any stream is read.
 */

const PROXY: Model<Api> = buildModel({
	provider: "proxy",
	id: "proxy-model",
	name: "proxy-model",
	api: "anthropic-messages",
	baseUrl: "https://proxy.example",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 8192,
});

const unauthorized = () =>
	new Response(JSON.stringify({ error: { type: "authentication_error", message: "Unauthorized" } }), {
		status: 401,
		headers: { "Content-Type": "application/json" },
	});

function session(sessionId: string): ToolSession {
	const apiKey = async () => "test-key";
	const modelRegistry = {
		getAvailable: () => [PROXY],
		getAvailableForProviders: (providers: ReadonlySet<string>) => (providers.has(PROXY.provider) ? [PROXY] : []),
		find: (provider: string, id: string) => (provider === PROXY.provider && id === PROXY.id ? PROXY : undefined),
		getApiKey: apiKey,
		resolver: () => apiKey,
	} as unknown as ModelRegistry;
	return {
		cwd: process.cwd(),
		settings: Settings.isolated({ "task.isolation.enabled": false, modelRoles: { smol: "proxy/proxy-model" } }),
		modelRegistry,
		getActiveModelString: () => "proxy/proxy-model",
		getSessionId: () => sessionId,
	} as unknown as ToolSession;
}

/** Sends every `completeSimple` request through a fetch that records the session header and answers 401. */
function recordSessionHeaders(): Array<string | null> {
	const realCompleteSimple = ai.completeSimple;
	const seen: Array<string | null> = [];
	const fetch: FetchImpl = async (input, init) => {
		const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
		seen.push(headers.get("x-claude-code-session-id"));
		return unauthorized();
	};
	vi.spyOn(ai, "completeSimple").mockImplementation((model, context, options) =>
		realCompleteSimple(model, context, { ...options, fetch }),
	);
	return seen;
}

afterEach(() => {
	releaseCompletionHandles("Main");
	vi.restoreAllMocks();
});

describe("completion() in eval", () => {
	it("names the calling session to the gateway inside another session's model-call scope", async () => {
		const seen = recordSessionHeaders();
		const subagent = session("subagent");
		await ai.runInModelCallScope({ ownerSessionId: () => "parent" }, async () => {
			const { id } = await runEvalCompletion({ prompt: "q", model: "smol" }, { session: subagent });
			await runEvalWait({ items: [{ kind: "completion", id }] }, { session: subagent });
		});
		expect(seen.length).toBeGreaterThan(0);
		expect(new Set(seen)).toEqual(new Set(["subagent"]));
	});
});
