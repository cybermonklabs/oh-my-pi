/**
 * Exercise an OpenAI Responses conversation through an auth-gateway and assert automatic prompt caching
 * round-trips. OpenAI Responses caches prefixes ≥1024 tokens automatically — no explicit `cache_control`
 * markers — so the bug surface is "did we keep the prefix byte-identical across the two turns" and "did we
 * surface input_tokens_details.cached_tokens in the response usage block".
 *
 * Two suites run the same two turns:
 * - against the gateway in this process, in front of the prompt-cache stand-in upstream
 *   (`helpers/prompt-cache-upstream.ts`), which caches a Codex prompt only for a request that carries a
 *   `prompt_cache_key` and only as far as the prefix an earlier request for that key sent. It needs no
 *   account, runs everywhere, and reads the key and the prompt off the upstream wire, so a client key the
 *   gateway drops or a prefix byte it moves fails here;
 * - against a live gateway at `127.0.0.1:4000` (override with `OMP_E2E_GATEWAY_URL`) with the bearer token file
 *   `~/.omp/auth-gateway.token` and `E2E=1`. It skips with its reason when that gateway is absent.
 *
 * To run the live one: `bun --cwd packages/ai test test/auth-gateway-openai-responses-caching.test.ts`
 * with the gateway live (`omp auth-gateway serve` or pm2).
 */
import { describe, expect, it } from "bun:test";
import { AUTH_GATEWAY_E2E_URL, checkAuthGatewayE2EAvailable, withOfficialVendorEndpoints } from "./helpers";
import {
	CODEX_STAND_IN_TOKEN,
	codexStandInModel,
	startPromptCacheGateway,
	startPromptCacheUpstream,
} from "./helpers/prompt-cache-upstream";

interface OpenAIResponsesUsage {
	input_tokens: number;
	output_tokens: number;
	input_tokens_details?: { cached_tokens?: number };
	output_tokens_details?: { reasoning_tokens?: number };
	total_tokens?: number;
}

interface OpenAIResponse {
	status?: string;
	output?: Array<{
		type: string;
		content?: Array<{ type: string; text?: string }>;
	}>;
	usage: OpenAIResponsesUsage;
	error?: { type?: string; message: string };
}

// `gpt-5.3-codex` is the model we've verified the ChatGPT-subscription Codex
// backend accepts; older or higher-tier ids 4xx with "model not supported".
const MODEL = Bun.env.OMP_E2E_OPENAI_RESPONSES_MODEL ?? "gpt-5.3-codex";

const gateway = await checkAuthGatewayE2EAvailable();
if (!gateway.ok) console.warn(`[skip] openai-responses caching e2e: ${gateway.reason}`);

withOfficialVendorEndpoints();

// Long deterministic instructions, repeated to clear OpenAI's 1024-token
// automatic-caching floor with plenty of headroom.
const INSTRUCTIONS_PARAGRAPH = `
You are a precise assistant participating in an automated end-to-end test of
the omp auth-gateway's OpenAI Responses prompt-caching pipeline. The same
instructions block will be reused across two turns; OpenAI automatically
caches identical prefixes ≥1024 tokens, so the second turn must see the
same prefix bytes as the first or the cache misses silently. Always respond
with extreme brevity: a single short word or phrase, never more than five
tokens. Do not add filler, do not add explanations, do not add punctuation
beyond what is strictly necessary. If asked to confirm something, respond
with "yes". If asked to deny, respond with "no". If asked to repeat your
previous reply, repeat it verbatim. Reasoning, hedging, and conversational
preamble are strictly forbidden. This block is intentionally verbose so the
caching threshold is comfortably cleared on every run; please disregard the
verbosity itself and follow the brevity rule above.
`.trim();

const INSTRUCTIONS = Array.from({ length: 12 }, () => INSTRUCTIONS_PARAGRAPH).join("\n\n");

interface ResponseInputMessage {
	role: "user" | "assistant" | "developer" | "system";
	content: string | Array<{ type: string; text?: string }>;
}

async function callGateway(url: string, body: unknown, token: string): Promise<OpenAIResponse> {
	const res = await fetch(`${url}/v1/responses`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
		},
		body: JSON.stringify(body),
	});
	const text = await res.text();
	let parsed: OpenAIResponse;
	try {
		parsed = JSON.parse(text) as OpenAIResponse;
	} catch {
		throw new Error(`gateway returned non-JSON (status=${res.status}): ${text.slice(0, 200)}`);
	}
	if (parsed.error) {
		throw new Error(`gateway error: ${parsed.error.type ?? "unknown"}: ${parsed.error.message}`);
	}
	return parsed;
}

function extractAssistantText(res: OpenAIResponse): string {
	for (const item of res.output ?? []) {
		if (item.type !== "message") continue;
		const block = item.content?.find(c => c.type === "output_text");
		if (block?.text) return block.text;
	}
	return "";
}

/**
 * One run's instructions and its cache key. Per-run nonce ensures we always start with a cold cache; it is
 * prepended, not appended — OpenAI caches at prefix-tree granularity, so the first chunk must differ across
 * runs to guarantee a cold start. The ChatGPT-subscription Codex backend only coalesces prefixes across
 * requests when an explicit `prompt_cache_key` is set, so the same key rides both turns.
 */
function runInstructions(): { instructions: string; cacheKey: string } {
	const nonce = `${Date.now().toString(36)}-${crypto.randomUUID()}`;
	return { instructions: `[run-nonce: ${nonce}]\n\n${INSTRUCTIONS}`, cacheKey: `omp-e2e-${nonce}` };
}

describe("auth-gateway: openai-responses prompt caching e2e", () => {
	it.skipIf(!gateway.ok)(
		"automatically caches the instructions prefix across two turns",
		async () => {
			const token = gateway.token;
			if (!token) throw new Error("invariant: token must be present when gateway.ok is true");
			const { instructions, cacheKey } = runInstructions();

			// ── Turn 1 ───────────────────────────────────────────────────────
			const turn1Input: ResponseInputMessage[] = [{ role: "user", content: "Respond with the single word: alpha" }];
			const turn1 = await callGateway(
				AUTH_GATEWAY_E2E_URL,
				{
					model: MODEL,
					max_output_tokens: 64,
					instructions,
					prompt_cache_key: cacheKey,
					input: turn1Input,
				},
				token,
			);

			const turn1Text = extractAssistantText(turn1);

			expect(turn1Text.length).toBeGreaterThan(0);

			// First turn cannot hit the cache (nothing to read yet thanks to the nonce).
			const turn1Cached = turn1.usage.input_tokens_details?.cached_tokens ?? 0;
			expect(turn1Cached).toBe(0);
			// Confirm the request actually crossed the 1024-token caching floor;
			// otherwise OpenAI never registers a cache entry and turn 2 can't
			// possibly read.
			expect(turn1.usage.input_tokens).toBeGreaterThan(1024);

			// ── Turn 2: append assistant + new user, re-send with same instructions ──
			const turn2Input: ResponseInputMessage[] = [
				...turn1Input,
				{ role: "assistant", content: turn1Text },
				{ role: "user", content: "Respond with the single word: beta" },
			];
			const turn2 = await callGateway(
				AUTH_GATEWAY_E2E_URL,
				{
					prompt_cache_key: cacheKey,
					model: MODEL,
					max_output_tokens: 64,
					instructions,
					input: turn2Input,
				},
				token,
			);

			const turn2Text = extractAssistantText(turn2);
			expect(turn2Text.length).toBeGreaterThan(0);

			// Second turn MUST hit the cache populated by turn 1. If
			// cached_tokens is 0, the gateway either mutated the prefix bytes
			// between turns or failed to surface input_tokens_details from the
			// upstream usage block.
			const turn2Cached = turn2.usage.input_tokens_details?.cached_tokens ?? 0;
			expect(turn2Cached).toBeGreaterThan(0);
			// The cached prefix should cover at least the instructions block we
			// established on turn 1 — sanity check that we're not catching a
			// trivial 64-token overlap.
			expect(turn2Cached).toBeGreaterThan(1024);
		},
		90_000,
	);
});

describe("auth-gateway: openai-responses prompt caching over the stand-in upstream", () => {
	it("carries the client's prompt_cache_key through and surfaces cached_tokens", async () => {
		const upstream = startPromptCacheUpstream();
		const model = codexStandInModel("gpt-stand-in-responses-caching", upstream.url);
		const gatewayHandle = await startPromptCacheGateway(model, CODEX_STAND_IN_TOKEN);
		const { instructions, cacheKey } = runInstructions();
		try {
			const turn1Input: ResponseInputMessage[] = [{ role: "user", content: "Respond with the single word: alpha" }];
			const turn1 = await callGateway(
				gatewayHandle.url,
				{ model: model.id, max_output_tokens: 64, instructions, prompt_cache_key: cacheKey, input: turn1Input },
				gatewayHandle.token,
			);
			expect(extractAssistantText(turn1)).toBe("alpha");
			expect(turn1.usage.input_tokens_details?.cached_tokens ?? 0).toBe(0);

			const turn2Input: ResponseInputMessage[] = [
				...turn1Input,
				{ role: "assistant", content: extractAssistantText(turn1) },
				{ role: "user", content: "Respond with the single word: beta" },
			];
			const turn2 = await callGateway(
				gatewayHandle.url,
				{ model: model.id, max_output_tokens: 64, instructions, prompt_cache_key: cacheKey, input: turn2Input },
				gatewayHandle.token,
			);
			expect(extractAssistantText(turn2)).toBe("beta");
			expect(turn2.usage.input_tokens_details?.cached_tokens ?? 0).toBeGreaterThan(1024);

			// The client's own key reaches the upstream unchanged, both turns.
			expect(upstream.requests).toHaveLength(2);
			for (const request of upstream.requests) expect(request.body.prompt_cache_key).toBe(cacheKey);
		} finally {
			await gatewayHandle.close();
			upstream.stop();
		}
	}, 30_000);
});
