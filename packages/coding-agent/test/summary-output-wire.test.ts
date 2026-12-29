import { expect, test } from "bun:test";
import { generateSummary } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";

test("a compaction summary goes out with the output limit it asked for", async () => {
	// If this regresses, the session's stream function raises the limit of a summary whose window is nearly full back to
	// 1,024 tokens, and a provider that counts prompt and output together refuses the request. A model without thinking:
	// with it, and for most providers, the request is cut to the model's own limit later and hides the raise.
	const model: Model = {
		...getBundledModel("google", "gemini-2.5-flash"),
		reasoning: false,
		thinking: undefined,
		contextWindow: 40_000,
		maxTokens: 32_000,
	};
	const streamFn = createSettingsAwareStreamFn(Settings.isolated());
	const asked: (number | undefined)[] = [];
	const sent: unknown[] = [];
	await generateSummary(
		[{ role: "user", content: "Preserve this new fact.", timestamp: 1 }],
		model,
		16_384,
		"key",
		undefined,
		undefined,
		" work".repeat(39_000),
		{
			oneshotRetry: false,
			completeImpl: async (requestModel, context, options) => {
				asked.push(options?.maxTokens);
				return (await streamFn(requestModel, context, options)).result();
			},
			fetch: async (_input, init) => {
				sent.push(JSON.parse(String(init?.body)).generationConfig.maxOutputTokens);
				return Response.json({ error: { message: "captured" } }, { status: 400 });
			},
		},
	).catch(() => undefined);

	expect(asked).toHaveLength(1);
	expect(asked[0]).toBeLessThan(1_024);
	expect(sent).toEqual(asked);
});

test("a compaction summary keeps the thinking its window has room for", async () => {
	// If this regresses, the summary's model limit is cut below the room its window leaves, and a provider that adds
	// thinking on top of the limit turns thinking off, so the summary has less room or is cut short.
	// Claude Sonnet 4: a budget-thinking model whose host refuses a request past the window, so the session fits it.
	const model: Model = {
		...getBundledModel("anthropic", "claude-sonnet-4-5"),
		id: "claude-sonnet-4-20250514",
		contextWindow: 40_000,
		maxTokens: 32_000,
	};
	const streamFn = createSettingsAwareStreamFn(Settings.isolated());
	const sent: { max_tokens: number; thinking?: { type: string; budget_tokens?: number } }[] = [];
	await generateSummary(
		[{ role: "user", content: "Preserve this new fact.", timestamp: 1 }],
		model,
		16_384,
		"key",
		undefined,
		" work".repeat(33_000),
		undefined,
		{
			oneshotRetry: false,
			completeImpl: async (requestModel, context, options) =>
				(await streamFn(requestModel, context, options)).result(),
			fetch: async (_input, init) => {
				const bytes = new Uint8Array(await new Response(init?.body).arrayBuffer());
				const gzip = new Headers(init?.headers).get("content-encoding") === "gzip";
				sent.push(JSON.parse(new TextDecoder().decode(gzip ? Bun.gunzipSync(bytes) : bytes)));
				const error = { type: "error", error: { type: "invalid_request_error", message: "captured" } };
				return new Response(JSON.stringify(error), { status: 400 });
			},
		},
	).catch(() => undefined);

	expect(sent).toHaveLength(1);
	expect(sent[0].thinking?.type).toBe("enabled");
	expect(sent[0].thinking?.budget_tokens).toBeGreaterThanOrEqual(1_024);
	// The prompt is over 33,000 tokens of the 40,000-token window, so the limit holds what remains.
	expect(sent[0].max_tokens).toBeGreaterThan(5_000);
	expect(sent[0].max_tokens).toBeLessThan(7_000);
});
