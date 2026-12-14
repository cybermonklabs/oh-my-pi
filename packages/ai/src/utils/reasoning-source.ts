/**
 * `thinkingSignature` markers that record where a thinking block's text
 * arrived instead of carrying a provider signature: an OpenAI-compatible
 * reasoning field, or Mistral typed content parts. The openai-completions
 * encoder reads them to echo reasoning back in the field it came from, so
 * they are replay state, not opaque provider material.
 */
import type { OpenAICompat } from "@oh-my-pi/pi-catalog/types";

/** Last-resort text on Responses hosts that reject empty reasoning items (#10690). */
export const SYNTHETIC_REASONING_REPLAY_PLACEHOLDER = "reasoning unavailable";

/** Dot and ellipsis fillers that some chat templates put in otherwise empty fields. */
export function isDotPlaceholder(text: string): boolean {
	return /^[.\s…]*$/u.test(text);
}

/** A wire filler alone must not claim the thinking channel or make a thinking panel visible. */
export function isReasoningPlaceholder(text: string): boolean {
	return isDotPlaceholder(text) || text.trim() === SYNTHETIC_REASONING_REPLAY_PLACEHOLDER;
}

/** `thinkingSignature` marking thinking decoded from Mistral typed content parts. */
export const MISTRAL_CONTENT_PARTS_SIGNATURE = "mistral-content-parts";

/** OpenAI-compatible delta fields that stream plain reasoning text. */
export type ReasoningField = NonNullable<OpenAICompat["reasoningContentField"]>;

export function isReasoningField(value: unknown): value is ReasoningField {
	return value === "reasoning_content" || value === "reasoning" || value === "reasoning_text";
}

/** Whether `signature` names the thinking text's source rather than signing it. */
export function isReasoningSourceSignature(signature: string): boolean {
	return isReasoningField(signature) || signature === MISTRAL_CONTENT_PARTS_SIGNATURE;
}
