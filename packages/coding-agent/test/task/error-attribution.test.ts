import { describe, expect, it } from "bun:test";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import { attributeSubagentError } from "@oh-my-pi/pi-coding-agent/task/error-attribution";

describe("attributeSubagentError", () => {
	it("prefixes provider/model so misrouted subagent failures name their transport", () => {
		expect(
			attributeSubagentError("Connect error invalid_argument: Error", {
				provider: "cursor",
				model: "cursor/default",
			}),
		).toBe("[cursor/cursor/default] Connect error invalid_argument: Error");
	});

	it("uses the fallback text when the message is empty", () => {
		expect(attributeSubagentError(undefined, { provider: "anthropic", model: "claude-sonnet-4-5" })).toBe(
			"[anthropic/claude-sonnet-4-5] Subagent failed",
		);
		expect(attributeSubagentError("   ", undefined)).toBe("Subagent failed");
	});

	it("preserves the provider's original error text", () => {
		expect(attributeSubagentError("  first line\nsecond line  ", undefined)).toBe("  first line\nsecond line  ");
	});

	it("returns the bare message when no identity is known", () => {
		expect(attributeSubagentError("boom", undefined)).toBe("boom");
		expect(attributeSubagentError("boom", {})).toBe("boom");
	});

	it("skips the prefix when the message already names the provider", () => {
		expect(
			attributeSubagentError("Cursor stream ended before turnEnded", { provider: "cursor", model: "gpt-5" }),
		).toBe("Cursor stream ended before turnEnded");
	});

	it("attributes with a partial identity", () => {
		expect(attributeSubagentError("boom", { model: "gpt-5" })).toBe("[gpt-5] boom");
		expect(attributeSubagentError("boom", { provider: "openai" })).toBe("[openai] boom");
	});

	/**
	 * The wait the sentence states must be the wait the run took, by
	 * construction: the retry policy computes it as
	 * `extractProviderRetryHint(provider, errorMessage, headerRetryAfterMs)`
	 * (turn-recovery.ts:3994), whose own comment says a shorter reset phrase
	 * can never shadow a longer retry signal. Asserting against that call,
	 * rather than against a number this test chose, is what keeps the two from
	 * drifting: a composition that prefers either source alone fails here
	 * whichever one happens to be longer.
	 */
	describe("the stated wait equals the wait the retry policy computes", () => {
		const provider = "anthropic";
		const thirteenMinutes = "429 Rate limit exceeded; your quota will reset in 13 minutes.";
		const noWait = "429 Quota exceeded in pool frost-71";
		const cases: { name: string; errorMessage: string; errorRetryAfterMs?: number }[] = [
			{ name: "header only", errorMessage: noWait, errorRetryAfterMs: 3_000 },
			{ name: "body only", errorMessage: thirteenMinutes },
			{ name: "both, body longer", errorMessage: thirteenMinutes, errorRetryAfterMs: 3_000 },
			{ name: "both, header longer", errorMessage: thirteenMinutes, errorRetryAfterMs: 900_000 },
			{ name: "neither", errorMessage: noWait },
		];
		for (const { name, errorMessage, errorRetryAfterMs } of cases) {
			it(name, () => {
				const policyMs = extractProviderRetryHint(provider, errorMessage, errorRetryAfterMs);
				const sentence = attributeSubagentError(errorMessage, {
					provider,
					model: "claude-opus-5-5",
					errorStatus: 429,
					errorMessage,
					...(errorRetryAfterMs === undefined ? {} : { errorRetryAfterMs }),
				});
				const stated = /asked to retry after (\d+)ms\./.exec(sentence)?.[1];
				if (policyMs === undefined) {
					expect(sentence).toContain("It stated no wait.");
					expect(stated).toBeUndefined();
				} else {
					expect(stated).toBe(String(Math.round(policyMs)));
				}
			});
		}
	});

	/**
	 * The shown text is `errorDisplayMessage ?? errorMessage` and can carry
	 * omp's own request-dump path. Digits in that path are a local file name,
	 * never a wait the provider asked for.
	 */
	it("reads the error text, not the shown text, for the wait", () => {
		const errorMessage = "429 Quota exceeded in pool frost-71";
		const shown = `${errorMessage} (request dump: /tmp/omp-dump/retry-after-ms=99000/body.json)`;
		const sentence = attributeSubagentError(shown, {
			provider: "anthropic",
			model: "claude-opus-5-5",
			errorStatus: 429,
			errorMessage,
		});
		expect(extractProviderRetryHint("anthropic", errorMessage, undefined)).toBeUndefined();
		expect(sentence).toContain("It stated no wait.");
		expect(sentence).not.toContain("99000ms");
		expect(sentence).toContain(shown);
	});
});
