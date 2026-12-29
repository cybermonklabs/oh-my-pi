/**
 * Send an Anthropic Messages request to an OPENAI CODEX backend through the auth-gateway and assert prompt
 * caching survives the cross-protocol translate path in the other direction.
 *
 * Pipeline under test:
 *   client → POST /v1/messages (Anthropic shape, cache_control markers)
 *     → anthropic-messages parser → omp Context (cacheRetention derived)
 *     → pi-ai openai-codex-responses provider
 *     → upstream Codex (ChatGPT-subscription Responses API)
 *     → assistant stream → anthropic-messages encoder
 *     → Anthropic-shape response with cache_read_input_tokens carrying
 *       Codex's cached_tokens (mapped via usage.cacheRead)
 *
 * Regression surface: the inbound parser strips cache_control hints into
 * `cacheRetention`, but the codex provider doesn't consume `cacheRetention`
 * directly — caching only works if pi-ai's codex transport reaches Codex
 * with an effective cache identity (prompt_cache_key from sessionId, or
 * implicit session reuse). If that path breaks, this test catches it.
 *
 * Two suites run the same two turns:
 * - against the gateway in this process, in front of the prompt-cache stand-in upstream
 *   (`helpers/prompt-cache-upstream.ts`), which caches a Codex prompt only for a request that carries a
 *   `prompt_cache_key`, as the subscription backend does. It needs no account, runs everywhere, and reads the
 *   key off the upstream wire, so a derivation that changes between turns fails here;
 * - against a live gateway at `127.0.0.1:4000` (override with `OMP_E2E_GATEWAY_URL`) with the bearer token file
 *   `~/.omp/auth-gateway.token` and `E2E=1`. It skips with its reason when that gateway is absent.
 *
 * To run the live one: `bun --cwd packages/ai test test/auth-gateway-anthropic-to-codex-caching.test.ts`
 */
import { describe, expect, it } from "bun:test";
import { AUTH_GATEWAY_E2E_URL, checkAuthGatewayE2EAvailable, withOfficialVendorEndpoints } from "./helpers";
import {
	CODEX_STAND_IN_TOKEN,
	codexStandInModel,
	startPromptCacheGateway,
	startPromptCacheUpstream,
} from "./helpers/prompt-cache-upstream";

interface AnthropicUsage {
	input_tokens: number;
	output_tokens: number;
	cache_creation_input_tokens?: number;
	cache_read_input_tokens?: number;
}

interface AnthropicResponse {
	type?: string;
	stop_reason?: string;
	content?: Array<{ type: string; text?: string }>;
	usage: AnthropicUsage;
	error?: { type: string; message: string };
}

const MODEL = Bun.env.OMP_E2E_CODEX_MODEL ?? "gpt-5.3-codex";

const gateway = await checkAuthGatewayE2EAvailable();
if (!gateway.ok) console.warn(`[skip] anthropic→codex caching e2e: ${gateway.reason}`);

withOfficialVendorEndpoints();

// Long deterministic instructions, repeated to clear Codex's 1024-token
// cache floor with headroom.
const SYSTEM_PARAGRAPH = `
You are a precise assistant participating in an automated end-to-end test of
the omp auth-gateway's cross-protocol prompt-caching pipeline. The request
arrives over the Anthropic Messages wire format but is fulfilled by an
OpenAI Codex backend, so the gateway must preserve the cached prefix across
the translation. Always respond with extreme brevity: a single short word or
phrase, never more than five tokens. Do not add filler, do not add
explanations, do not add punctuation beyond what is strictly necessary. If
asked to confirm, respond "yes". If asked to deny, respond "no". If asked
to repeat a previous reply, repeat it verbatim. Reasoning, hedging, and
conversational preamble are strictly forbidden. This block is intentionally
verbose so the caching threshold is comfortably cleared on every run;
disregard the verbosity itself and follow the brevity rule above.
`.trim();

const SYSTEM_TEXT = Array.from({ length: 12 }, () => SYSTEM_PARAGRAPH).join("\n\n");

interface MessageBlock {
	role: "user" | "assistant";
	content: string | Array<{ type: string; text?: string }>;
}

async function callGateway(url: string, body: unknown, token: string): Promise<AnthropicResponse> {
	const res = await fetch(`${url}/v1/messages`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
			"anthropic-version": "2023-06-01",
		},
		body: JSON.stringify(body),
	});
	const text = await res.text();
	let parsed: AnthropicResponse;
	try {
		parsed = JSON.parse(text) as AnthropicResponse;
	} catch {
		throw new Error(`gateway returned non-JSON (status=${res.status}): ${text.slice(0, 200)}`);
	}
	if (parsed.error) {
		throw new Error(`gateway error: ${parsed.error.type}: ${parsed.error.message}`);
	}
	return parsed;
}

function extractAssistantText(res: AnthropicResponse): string {
	const block = res.content?.find(c => c.type === "text");
	return block?.text ?? "";
}

/** The system prompt for one run. Prefix-tree caching is positional, so the nonce goes first. */
function systemWithNonce(): Array<{ type: string; text: string; cache_control: { type: string } }> {
	const nonce = `${Date.now().toString(36)}-${crypto.randomUUID()}`;
	return [{ type: "text", text: `[run-nonce: ${nonce}]\n\n${SYSTEM_TEXT}`, cache_control: { type: "ephemeral" } }];
}

describe("auth-gateway: anthropic-messages → openai-codex caching e2e", () => {
	it.skipIf(!gateway.ok)(
		"caches the system prefix across a cross-protocol translate (messages→codex)",
		async () => {
			const token = gateway.token;
			if (!token) throw new Error("invariant: token must be present when gateway.ok is true");
			// Prepend nonce so prefix-tree caching (chunk-level) starts cold on
			// every run. Appending wouldn't help — earlier chunks in the prefix
			// would still match warm cache entries from prior runs.
			const system = systemWithNonce();

			// ── Turn 1 ───────────────────────────────────────────────────────
			const turn1Messages: MessageBlock[] = [{ role: "user", content: "Respond with the single word: alpha" }];
			const turn1 = await callGateway(
				AUTH_GATEWAY_E2E_URL,
				{
					model: MODEL,
					max_tokens: 4,
					system,
					messages: turn1Messages,
				},
				token,
			);

			const turn1Text = extractAssistantText(turn1);
			expect(turn1Text.length).toBeGreaterThan(0);

			// First turn cannot hit the cache (nonce ensures cold start).
			const turn1Read = turn1.usage.cache_read_input_tokens ?? 0;
			expect(turn1Read).toBe(0);
			// Confirm the prefix actually crossed the 1024-token caching floor.
			expect(turn1.usage.input_tokens).toBeGreaterThan(1024);

			// ── Turn 2 ───────────────────────────────────────────────────────
			const turn2Messages: MessageBlock[] = [
				...turn1Messages,
				{ role: "assistant", content: turn1Text },
				{ role: "user", content: "Respond with the single word: beta" },
			];
			const turn2 = await callGateway(
				AUTH_GATEWAY_E2E_URL,
				{
					model: MODEL,
					max_tokens: 4,
					system,
					messages: turn2Messages,
				},
				token,
			);

			const turn2Text = extractAssistantText(turn2);
			expect(turn2Text.length).toBeGreaterThan(0);

			// Second turn MUST read the cached prefix. If cache_read_input_tokens
			// is 0, one of:
			//   - anthropic-messages parser stripped the cache_control hint and
			//     downstream lost the cache-retention signal;
			//   - the codex provider didn't surface a stable cache identity to
			//     Codex (no prompt_cache_key, no session reuse, etc.);
			//   - the anthropic-messages encoder forgot to map pi-ai's
			//     `usage.cacheRead` to `cache_read_input_tokens` on the wire.
			const turn2Read = turn2.usage.cache_read_input_tokens ?? 0;
			expect(turn2Read).toBeGreaterThan(0);
			// Cached read should cover at least the system block we sent.
			expect(turn2Read).toBeGreaterThan(1024);
		},
		90_000,
	);
});

describe("auth-gateway: anthropic-messages → openai-codex caching over the stand-in upstream", () => {
	it("derives one prompt_cache_key for both turns and maps cached_tokens back", async () => {
		const upstream = startPromptCacheUpstream();
		const model = codexStandInModel("gpt-stand-in-codex-caching", upstream.url);
		const gatewayHandle = await startPromptCacheGateway(model, CODEX_STAND_IN_TOKEN);
		const system = systemWithNonce();
		try {
			const turn1Messages: MessageBlock[] = [{ role: "user", content: "Respond with the single word: alpha" }];
			const turn1 = await callGateway(
				gatewayHandle.url,
				{ model: model.id, max_tokens: 4, system, messages: turn1Messages },
				gatewayHandle.token,
			);
			expect(extractAssistantText(turn1)).toBe("alpha");
			expect(turn1.usage.cache_read_input_tokens ?? 0).toBe(0);

			const turn2Messages: MessageBlock[] = [
				...turn1Messages,
				{ role: "assistant", content: extractAssistantText(turn1) },
				{ role: "user", content: "Respond with the single word: beta" },
			];
			const turn2 = await callGateway(
				gatewayHandle.url,
				{ model: model.id, max_tokens: 4, system, messages: turn2Messages },
				gatewayHandle.token,
			);
			expect(extractAssistantText(turn2)).toBe("beta");
			expect(turn2.usage.cache_read_input_tokens ?? 0).toBeGreaterThan(1024);

			// The Anthropic wire carries no cache key: the gateway derives one from
			// the model, system and conversation seed, and it must be the same key
			// both turns or Codex caches nothing.
			expect(upstream.requests).toHaveLength(2);
			const keys = upstream.requests.map(request => request.body.prompt_cache_key);
			expect(typeof keys[0]).toBe("string");
			expect(keys[0]).not.toBe("");
			expect(keys[1]).toBe(keys[0]);
			expect(upstream.requests.every(request => request.path.endsWith("/codex/responses"))).toBe(true);
		} finally {
			await gatewayHandle.close();
			upstream.stop();
		}
	}, 30_000);
});
