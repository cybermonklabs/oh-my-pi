import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, ModelSpec, Provider } from "@oh-my-pi/pi-catalog/types";
import { modelSpec } from "./helpers/tcatalog2";

/** The compat record a configured entry resolves to, cut to its first-event key; `{}` when the record has no such key. */
function resolvedCompat<TApi extends Api>(
	api: TApi,
	provider: Provider,
	overrides: Partial<ModelSpec<TApi>> = {},
): { streamFirstEventTimeoutMs?: number } {
	const compat = buildModel(modelSpec("local-model", api, provider, overrides)).compat;
	if (compat === undefined || !("streamFirstEventTimeoutMs" in compat)) return {};
	return { streamFirstEventTimeoutMs: compat.streamFirstEventTimeoutMs };
}

describe("stream-first-event-timeout-ms axis", () => {
	it("lands a provider rule's bound on an anthropic-messages model", () => {
		// providers/vllm.kdl disables the first-event deadline for the whole provider.
		expect(resolvedCompat("anthropic-messages", "vllm").streamFirstEventTimeoutMs).toBe(0);
	});

	it("keeps a models.yml first-event bound on an anthropic-messages entry", () => {
		const compat = { streamFirstEventTimeoutMs: 300_000, streamIdleTimeoutMs: 300_000 };
		expect(resolvedCompat("anthropic-messages", "anthropic", { compat }).streamFirstEventTimeoutMs).toBe(300_000);
	});

	// Controls: these hold with or without anthropic on the axis.
	it("leaves the bound unset on an anthropic-messages entry that sets none", () => {
		expect(resolvedCompat("anthropic-messages", "anthropic").streamFirstEventTimeoutMs).toBeUndefined();
	});

	it.each([
		["rule", "vllm", {}, 0],
		["models.yml", "custom", { streamFirstEventTimeoutMs: 90_000 }, 90_000],
	] as const)("resolves an openai-completions %s bound", (_case, provider, compat, expected) => {
		expect(resolvedCompat("openai-completions", provider, { compat }).streamFirstEventTimeoutMs).toBe(expected);
	});

	it("keeps a models.yml first-event bound on a bedrock-converse-stream entry", () => {
		const compat = { streamFirstEventTimeoutMs: 120_000 };
		expect(resolvedCompat("bedrock-converse-stream", "amazon-bedrock", { compat }).streamFirstEventTimeoutMs).toBe(
			120_000,
		);
	});

	it("carries the first-event key, unset, on a bedrock-converse-stream entry that sets none", () => {
		const resolved = resolvedCompat("bedrock-converse-stream", "amazon-bedrock");
		expect("streamFirstEventTimeoutMs" in resolved).toBe(true);
		expect(resolved.streamFirstEventTimeoutMs).toBeUndefined();
	});
});
