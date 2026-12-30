import { preferredDialect } from "@oh-my-pi/pi-catalog/identity";
import { getDialectDefinition } from "./factory";

/**
 * Wrap a prior-turn reasoning string for demotion into native conversation
 * history — the cross-provider / cross-model case where the target cannot
 * replay it as a structured thinking block (verified end-to-end against Gemini
 * 3: a replayed unsigned `thought` part is schema-accepted but silently
 * discarded — neither recalled nor influencing generation).
 *
 * The Anthropic/Claude dialect is the primary exception: Anthropic's
 * `reasoning_extraction` classifier blocks requests that replay prior
 * reasoning inside `<thinking>` / `antml:thinking` tags — it reads the
 * wrapped chain-of-thought as an attempt to duplicate model outputs and
 * refuses (Fable) or leaks it as visible reasoning (Opus / Sonnet / Haiku /
 * Mythos). A Claude target therefore renders its own demoted reasoning as bare
 * prose: no tag, wrapper or trailing newline. `dropsForeignThinking` removes
 * every other model's thinking block before demotion, because the classifier
 * rejects that reasoning as bare prose too. Reasoning already embedded in
 * reply text still uses this renderer before the strip/relocate pass.
 *
 * Harmony and Gemma are the other exceptions: their `renderThinking` emits
 * chat-template control tokens (`<|channel|>analysis`, `<|channel>thought`)
 * that must not appear inside a structured native message, so they fall back
 * to a plain `<think>` block. Every other dialect's thinking form is
 * inline-safe XML tags or a markdown fence.
 *
 * The result does not append a delimiter; callers that flatten adjacent blocks
 * into a single string must insert their own separator.
 *
 * Distinct from {@link DialectDefinition.renderThinking}, which targets the
 * owned-dialect *text transport* where those control tokens are legal.
 */
export function renderDemotedThinking(modelId: string, text: string): string {
	if (!text) return "";
	text = text.toWellFormed();
	const dialect = preferredDialect(modelId);
	if (dialect === "anthropic") return text;
	if (dialect === "harmony" || dialect === "gemma") return `<think>\n${text}\n</think>`;
	return getDialectDefinition(dialect).renderThinking(text);
}
