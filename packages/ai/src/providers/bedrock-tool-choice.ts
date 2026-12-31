/**
 * How a Bedrock Converse request's tool choice goes on the wire. A module of its own, without the provider's
 * imports, so a caller that only needs the rule (the coding agent's cache warmer) does not load the provider.
 */
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { Model } from "../types";

/**
 * Whether a request with `reasoning`, its Bedrock `reasoning` option, sends `thinking: { type: "disabled" }` to
 * `model`: a reasoning model whose catalog entry turns thinking off that way, on a request without reasoning.
 */
export function bedrockSendsThinkingDisabled(
	model: Model<"bedrock-converse-stream">,
	reasoning: Effort | undefined,
): boolean {
	return model.reasoning && !reasoning && model.compat.disabledThinking === "disabled";
}

/**
 * Whether a request that forces a tool (`any`, or a named tool) sends that choice to `model`, with `reasoning` its
 * Bedrock `reasoning` option; otherwise the choice goes out as `auto` with the tools still offered. A model that
 * takes no forced tool use gets `auto`, and so does a prefix-bound line (Fable) unless the request turns its thinking
 * off: Bedrock rejects thinking with a forced choice, and that line thinks adaptively even when no thinking field is
 * sent. Elsewhere the forced choice goes out and the request drops its thinking.
 */
export function bedrockSendsForcedToolChoice(
	model: Model<"bedrock-converse-stream">,
	reasoning: Effort | undefined,
): boolean {
	return (
		model.compat.supportsForcedToolChoice &&
		(!model.thinking?.prefixBinding || bedrockSendsThinkingDisabled(model, reasoning))
	);
}
