import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { postOpenAIStream } from "@oh-my-pi/pi-ai/utils/openai-http";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { generateCommitMessage } from "@oh-my-pi/pi-coding-agent/utils/commit-message-generator";

/**
 * A commit message is one operation: after OpenAI refuses the diff with `cyber_policy`, no other OpenAI candidate
 * gets it, and the loop goes on to a candidate of another family. An ordinary failure still walks to any candidate.
 * Mock-API models with real ids, so the real `completeSimple` runs through the model-call checkpoint.
 */
const MOCK_API_SOURCE = "test/commit-message-refusal";
const DIFF = "diff --git a/src/a.ts b/src/a.ts\n+export const a = 1;\n";
const REFUSAL: MockResponse = {
	stopReason: "error",
	errorMessage: "cyber_policy: This content was flagged for possible cybersecurity risk.",
};

beforeEach(() => registerMockApi(MOCK_API_SOURCE));
afterEach(() => unregisterCustomApis(MOCK_API_SOURCE));

function candidates(answer: (provider: string) => MockResponse) {
	const sent: string[] = [];
	const make = (provider: string, id: string) =>
		createMockModel({
			provider,
			id,
			handler: () => {
				sent.push(`${provider}/${id}`);
				return answer(provider);
			},
		});
	const models: Model<Api>[] = [
		make("openai", "gpt-5.5"),
		make("openai-codex", "gpt-5.6-sol"),
		make("anthropic", "claude-sonnet-4-5"),
	];
	const registry = {
		getAvailable: () => models,
		getApiKey: async () => "test-key",
		resolver: () => async () => "test-key",
	} as never;
	return { sent, registry };
}

describe("commit message generation after a cyber_policy refusal", () => {
	it("skips the other OpenAI candidate and writes the message on Claude, with one OpenAI send", async () => {
		const { sent, registry } = candidates(provider => (provider === "openai" ? REFUSAL : { content: ["Add a"] }));
		const settings = Settings.isolated({ modelRoles: { smol: "openai/gpt-5.5" } });

		expect(await generateCommitMessage(DIFF, registry, settings)).toBe("Add a");
		expect(sent).toEqual(["openai/gpt-5.5", "anthropic/claude-sonnet-4-5"]);
	});

	it("still tries the next OpenAI candidate after an ordinary failure (control)", async () => {
		const { sent, registry } = candidates(provider =>
			provider === "openai" ? { stopReason: "error", errorMessage: "400 Invalid request" } : { content: ["Add a"] },
		);
		const settings = Settings.isolated({ modelRoles: { smol: "openai/gpt-5.5" } });

		expect(await generateCommitMessage(DIFF, registry, settings)).toBe("Add a");
		expect(sent).toEqual(["openai/gpt-5.5", "openai-codex/gpt-5.6-sol"]);
	});

	// A failure whose refusal no reader could tell (its text says `outcome unknown, not resent`) ends the walk: the
	// diff may already be OpenAI's refusal, so no candidate of any family gets it.
	it("sends the diff to no other candidate after a failure whose outcome is unknown", async () => {
		// A server error under 32 codeless `error` wrappers.
		let error: object = { code: "server_error", message: "Upstream unavailable." };
		for (let level = 0; level < 32; level++) error = { error };
		const body = { error };
		// The text the OpenAI wire's error carries for a server error nested past the reader's depth bound.
		const failure = await postOpenAIStream({
			url: "https://gateway.local/v1/responses",
			model: createMockModel({ id: "gpt-5.5", handler: { content: [] } }),
			headers: {},
			body: {},
			signal: new AbortController().signal,
			maxAttempts: 3,
			fetch: (async () =>
				new Response(JSON.stringify(body), {
					status: 503,
					headers: { "content-type": "application/json", "retry-after-ms": "1" },
				})) as FetchImpl,
		}).catch((caught: unknown) => caught);
		const errorMessage = failure instanceof Error ? failure.message : String(failure);
		expect(errorMessage).toContain(AIError.OUTCOME_UNKNOWN_NOTE);
		const { sent, registry } = candidates(provider =>
			provider === "openai" ? { stopReason: "error", errorMessage } : { content: ["Add a"] },
		);
		const settings = Settings.isolated({ modelRoles: { smol: "openai/gpt-5.5" } });

		expect(await generateCommitMessage(DIFF, registry, settings)).toBeNull();
		expect(sent).toEqual(["openai/gpt-5.5"]);
	});
});
