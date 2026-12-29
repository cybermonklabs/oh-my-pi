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
