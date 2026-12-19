import { describe, expect, test } from "bun:test";
import { isLikelyOpenAIResponsesId } from "@oh-my-pi/pi-catalog/compat/behavior";

describe("OpenAI /v1/models discovery", () => {
	// Search models answer Responses with 400 "not supported with the Responses API" (#22594): they
	// serve Chat Completions only. One id per exclusion substring.
	test("keeps Chat-Completions-only search models off the Responses heuristic", () => {
		const chatCompletionsOnly = ["gpt-5-search-api", "gpt-4o-mini-search-preview-2025-03-11"];
		const responses = ["gpt-6.1-sol"];

		expect([...chatCompletionsOnly, ...responses].filter(id => isLikelyOpenAIResponsesId(id))).toEqual(responses);
	});

	// The audio models also answer Responses with 400 "not supported with the Responses API": they
	// serve Chat Completions only. The bare alias and a dated snapshot both match the exclusion prefix.
	test("keeps Chat-Completions-only audio models off the Responses heuristic", () => {
		const chatCompletionsOnly = ["gpt-audio", "gpt-audio-mini-2025-12-15"];
		const responses = ["gpt-6.1-sol"];

		expect([...chatCompletionsOnly, ...responses].filter(id => isLikelyOpenAIResponsesId(id))).toEqual(responses);
	});
});
